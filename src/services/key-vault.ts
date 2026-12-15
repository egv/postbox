import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type Database from 'better-sqlite3';
import { systemClock, type Clock } from '../domain/clock';
import {
  VAULT_API_KEY_PROVIDERS,
  VAULT_API_KEY_STATUSES,
  VAULT_UPSTREAM_PRESETS,
  isAcceptableUpstreamUrl,
  isVaultApiKeyProvider,
  normalizeUpstreamBaseUrl,
  type LlmProviderPoolHealth,
  type VaultApiKeyCreateInput,
  type VaultApiKeyPatch,
  type VaultApiKeyProvider,
  type VaultApiKeyRecord,
  type VaultApiKeyStatus,
  type VaultKeyErrorCode,
  type VaultSelectedKey,
  type VaultUpstreamOverrides,
  type VaultUpstreamPreset,
} from '../domain/credential-plane';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import { logger } from '../obs/logger';

/**
 * Central encrypted API key vault (spec 055 FR-001, FR-002).
 *
 * Every stored key is sealed with AES-256-GCM under the owner-only 32-byte
 * `vault.key` master key: a fresh 12-byte random IV, a 16-byte auth tag, and
 * AAD bound to `(keyId, provider, ownerGithubUserId)` so a row whose identity
 * columns were altered can never be decrypted. Only `iv`, `auth_tag`,
 * `ciphertext` and a non-reversible last-4 `fingerprint` reach SQLite.
 *
 * Secret hygiene (048 alignment): plaintext keys are decrypted solely inside
 * `selectHealthyKey` for one in-process upstream dispatch; nothing here logs,
 * returns, or persists plaintext, and every error message is static text.
 */

// ---------------------------------------------------------------------------
// Master key file
// ---------------------------------------------------------------------------

/** AES-256 master key length in bytes. */
const MASTER_KEY_BYTES = 32;
/**
 * Upper bound for the on-disk key file: raw 32 bytes, 64 hex chars, or 44
 * base64 chars, each optionally followed by a single newline.
 */
const MASTER_KEY_MAX_BYTES = 128;
/** Bounded probe so a black-holed upstream cannot stall key onboarding. */
const PROBE_TIMEOUT_MS = 10_000;
/** Sliding window for the optional requests-per-minute cap. */
const RPM_WINDOW_MS = 60_000;
const MAX_API_KEY_LENGTH = 4096;
const MAX_LABEL_LENGTH = 128;
const MAX_ID_LENGTH = 128;
/** Anthropic Messages API version header required by every Messages request. */
const ANTHROPIC_VERSION = '2023-06-01';

const forbidden = (message: string) => new PostboxError('FORBIDDEN', message);
const badRequest = (message: string) => new PostboxError('BAD_REQUEST', message);
const notFound = () => new PostboxError('NOT_FOUND', 'vault key not found');
const exhausted = (provider: string) =>
  new PostboxError('RATE_LIMITED', `no healthy key available for ${provider}`);

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sameEntry(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Decode the master key file body: exactly 32 raw bytes, 64 hex characters, or
 * canonical base64/base64url. Non-canonical encodings (odd padding bits) are
 * rejected by re-encoding and comparing.
 */
export function decodeVaultMasterKey(bytes: Buffer): Buffer {
  if (bytes.length === MASTER_KEY_BYTES) return Buffer.from(bytes);
  const text = bytes.toString('utf8');
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (trimmed.length === 64 && /^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  if (trimmed.length >= 43 && trimmed.length <= 44 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (
      decoded.length === MASTER_KEY_BYTES &&
      (decoded.toString('base64') === trimmed || decoded.toString('base64url') === trimmed)
    )
      return decoded;
  }
  throw forbidden('vault.key must hold exactly 32 bytes in raw, hex, or base64 form');
}

/**
 * Read the master key without following symlinks: `lstat` must report a regular
 * file at a canonical path, the file is opened with `O_NOFOLLOW`, the opened
 * descriptor must be the same inode, and it must be owner-only with a single
 * hard link. A missing file surfaces as `ENOENT` for the caller.
 */
function readVaultMasterKeyFile(path: string): Buffer {
  const entry = lstatSync(path);
  if (!entry.isFile() || realpathSync(path) !== path)
    throw forbidden('vault.key must be a regular file without symlinks');
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    if (isErrno(err) && (err.code === 'ELOOP' || err.code === 'EMLINK'))
      throw forbidden('vault.key must not be a symlink');
    throw err;
  }
  try {
    const opened = fstatSync(fd);
    if (!sameEntry(entry, opened) || realpathSync(path) !== path)
      throw forbidden('vault.key changed while opening');
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MASTER_KEY_MAX_BYTES)
      throw forbidden('vault.key must be a single-link regular file of at most 128 bytes');
    if ((opened.mode & 0o077) !== 0 || (process.getuid && opened.uid !== process.getuid()))
      throw forbidden('vault.key must be readable by its owner only');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Create `vault.key` atomically with `0600`; never overwrites an existing entry. */
function generateVaultMasterKeyFile(path: string): Buffer {
  const key = randomBytes(MASTER_KEY_BYTES);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirEntry = lstatSync(dir);
  if (!dirEntry.isDirectory() || realpathSync(dir) !== dir)
    throw forbidden('vault.key directory must be a real directory without symlinks');
  let fd: number;
  try {
    // O_EXCL guarantees a planted symlink or stale file is never overwritten.
    fd = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (err) {
    if (isErrno(err) && (err.code === 'ELOOP' || err.code === 'EMLINK' || err.code === 'EEXIST'))
      throw forbidden('vault.key must not be a symlink or already exist');
    throw err;
  }
  try {
    // The open() mode is masked by the umask; force owner-only explicitly.
    fchmodSync(fd, 0o600);
    writeFileSync(fd, key);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return readVaultMasterKeyFile(path);
}

/** Load (or atomically create) the master key; every failure surfaces as a typed error. */
function loadVaultMasterKey(path: string, initialize: boolean): Buffer {
  try {
    return decodeVaultMasterKey(readVaultMasterKeyFile(path));
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    if (isErrno(err) && err.code === 'ENOENT' && initialize) {
      try {
        return decodeVaultMasterKey(generateVaultMasterKeyFile(path));
      } catch (genErr) {
        if (genErr instanceof PostboxError) throw genErr;
      }
    }
    throw new PostboxError(
      'EXTERNAL_UNAVAILABLE',
      'vault.key is not provisioned or cannot be read',
    );
  }
}

// ---------------------------------------------------------------------------
// Sealing primitives (exported for direct unit coverage of the AAD binding)
// ---------------------------------------------------------------------------

export interface SealedVaultApiKey {
  readonly iv: Buffer;
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
}

const AAD_PREFIX = 'postbox.vault.v1';

/** Canonical AAD: NUL-separated so no field can bleed into the next one. */
export function vaultKeyAad(
  keyId: string,
  provider: VaultApiKeyProvider,
  ownerGithubUserId: string,
): Buffer {
  return Buffer.from([AAD_PREFIX, keyId, provider, ownerGithubUserId].join('\u0000'), 'utf8');
}

export function sealVaultApiKey(
  masterKey: Buffer,
  aad: Buffer,
  plaintext: string,
): SealedVaultApiKey {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const secret = Buffer.from(plaintext, 'utf8');
  try {
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    return { iv, authTag: cipher.getAuthTag(), ciphertext };
  } finally {
    secret.fill(0);
  }
}

/** Throws when the IV, tag, ciphertext, or AAD do not match the master key. */
export function openVaultApiKey(masterKey: Buffer, aad: Buffer, sealed: SealedVaultApiKey): string {
  const decipher = createDecipheriv('aes-256-gcm', masterKey, sealed.iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.authTag);
  const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
  try {
    return plaintext.toString('utf8');
  } finally {
    plaintext.fill(0);
  }
}

/** Decode the stored hex columns; any shape other than 12/16 bytes is malformed. */
function sealedOf(row: KeyRow): SealedVaultApiKey {
  const iv = Buffer.from(row.iv ?? '', 'hex');
  const authTag = Buffer.from(row.auth_tag ?? '', 'hex');
  const ciphertext = Buffer.from(row.ciphertext ?? '', 'hex');
  if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length === 0)
    throw new Error('malformed sealed key');
  return { iv, authTag, ciphertext };
}

function fingerprintOf(apiKey: string): string {
  // Never reveal four characters of a key short enough to be mostly exposed.
  return apiKey.length >= 8 ? `...${apiKey.slice(-4)}` : '****';
}

// ---------------------------------------------------------------------------
// Upstream presets (FR-002)
// ---------------------------------------------------------------------------

type ResolvedPresets = Readonly<Record<VaultApiKeyProvider, VaultUpstreamPreset>>;

/**
 * Private, non-loopback address that an upstream must never point at, even
 * over HTTPS: RFC1918 and CGNAT IPv4, "this" network, multicast/reserved, and
 * IPv6 unique-local, link-local, and multicast. Loopback is deliberately exempt
 * because the scheme rule (plain HTTP only to loopback, only in tests) governs it.
 */
function isNonLoopbackPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127) return false;
    if (a === 0 || a === 10 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (!host.includes(':') || host === '::1') return false;
  return (
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    /^ff[0-9a-f]{2}:/.test(host)
  );
}

/**
 * Merge operator base URL overrides over the built-in presets. Every override
 * must pass the SSRF policy (HTTPS only; plain HTTP only to loopback and only
 * when the service is configured for it; no credentials, query, or fragment)
 * and must not address a private non-loopback host under any scheme.
 */
function resolvePresets(
  overrides: VaultUpstreamOverrides | undefined,
  allowLoopback: boolean,
): ResolvedPresets {
  const presets = {} as Record<VaultApiKeyProvider, VaultUpstreamPreset>;
  for (const provider of VAULT_API_KEY_PROVIDERS) {
    const override = overrides?.[provider];
    if (override === undefined) {
      presets[provider] = VAULT_UPSTREAM_PRESETS[provider];
      continue;
    }
    if (
      typeof override !== 'string' ||
      !isAcceptableUpstreamUrl(override, { allowLoopback }) ||
      isNonLoopbackPrivateHost(new URL(override).hostname)
    )
      throw badRequest(`invalid upstream override for ${provider}`);
    presets[provider] = {
      ...VAULT_UPSTREAM_PRESETS[provider],
      baseUrl: normalizeUpstreamBaseUrl(new URL(override).toString()),
    };
  }
  return presets;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const PRINTABLE = /^[^\u0000-\u001f\u007f]*$/;

/**
 * Normalize the gateway's HTTP status strings (`'429'`, `'401'`, `'503'`) and
 * domain codes into the persisted `last_error_code` vocabulary. Unknown codes
 * are treated as an upstream fault rather than a bad key.
 */
function normalizeErrorCode(code: string): VaultKeyErrorCode {
  switch (code) {
    case 'rate_limited':
    case '429':
      return 'rate_limited';
    case 'invalid_key':
    case '401':
    case '403':
      return 'invalid_key';
    case 'budget_exhausted':
      return 'budget_exhausted';
    case 'disabled':
      return 'disabled';
    default:
      return 'upstream_error';
  }
}

function requireProvider(value: unknown): VaultApiKeyProvider {
  if (!isVaultApiKeyProvider(value)) throw badRequest('invalid vault provider');
  return value;
}

function requirePrintable(value: unknown, field: string, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > max ||
    !PRINTABLE.test(value)
  )
    throw badRequest(`invalid ${field}`);
  return value;
}

function requireApiKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_API_KEY_LENGTH)
    throw badRequest('invalid api key');
  // Keys travel in HTTP headers: any whitespace or control byte is a rejection.
  if (!/^\S+$/.test(value) || !PRINTABLE.test(value)) throw badRequest('invalid api key');
  return value;
}

function requireBudget(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw badRequest('invalid daily budget');
  return value;
}

function requireRpmCap(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw badRequest('invalid rpm cap');
  return value;
}

function requireLabel(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_LABEL_LENGTH || !PRINTABLE.test(value))
    throw badRequest('invalid label');
  return value;
}

function requireCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw badRequest(`invalid ${field}`);
  return value;
}

function requireCost(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw badRequest('invalid cost');
  return value;
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

interface KeyRow {
  key_id: string;
  provider: VaultApiKeyProvider;
  label: string;
  owner_github_user_id: string;
  owner_github_login: string;
  fingerprint: string;
  status: VaultApiKeyStatus;
  daily_budget_usd: number | null;
  rpm_cap: number | null;
  spent_today_usd: number;
  spent_day_utc: string;
  cooldown_until: string | null;
  last_error_code: VaultKeyErrorCode | null;
  iv?: string;
  auth_tag?: string;
  ciphertext?: string;
  created_at: string;
  updated_at: string;
}

/** Metadata columns only: the secret columns are selected exclusively by `selectHealthyKey`. */
const METADATA_COLUMNS = `key_id, provider, label, owner_github_user_id, owner_github_login,
  fingerprint, status, daily_budget_usd, rpm_cap, spent_today_usd, spent_day_utc,
  cooldown_until, last_error_code, created_at, updated_at`;

interface SettledRow {
  status: VaultApiKeyStatus;
  spentTodayUsd: number;
  spentDayUtc: string;
  cooldownUntil: string | null;
  lastErrorCode: VaultKeyErrorCode | null;
  changed: boolean;
}

/**
 * Compute the effective state of a row at `now`: reset spend on UTC day
 * rollover, apply the budget cap, and expire elapsed cooldowns. `disabled` and
 * `invalid` rows only have their spend reset; they never auto-recover.
 */
function settleRow(row: KeyRow, now: Date): SettledRow {
  const nowMs = now.getTime();
  let { status } = row;
  let spentTodayUsd = row.spent_today_usd;
  let spentDayUtc = row.spent_day_utc;
  let cooldownUntil = row.cooldown_until;
  let lastErrorCode = row.last_error_code;
  if (spentDayUtc !== utcDay(now)) {
    spentTodayUsd = 0;
    spentDayUtc = utcDay(now);
  }
  const budgetReached = row.daily_budget_usd !== null && spentTodayUsd >= row.daily_budget_usd;
  const cooling = cooldownUntil !== null && Date.parse(cooldownUntil) > nowMs;
  if ((status === 'active' || status === 'cooldown') && budgetReached) {
    status = 'budget_exhausted';
    lastErrorCode = 'budget_exhausted';
  } else if (status === 'budget_exhausted' && !budgetReached) {
    status = cooling ? 'cooldown' : 'active';
    cooldownUntil = cooling ? cooldownUntil : null;
    lastErrorCode = cooling ? 'rate_limited' : null;
  }
  if (status === 'cooldown' && !cooling) {
    status = 'active';
    cooldownUntil = null;
    lastErrorCode = null;
  }
  const changed =
    status !== row.status ||
    spentTodayUsd !== row.spent_today_usd ||
    spentDayUtc !== row.spent_day_utc ||
    cooldownUntil !== row.cooldown_until ||
    lastErrorCode !== row.last_error_code;
  return { status, spentTodayUsd, spentDayUtc, cooldownUntil, lastErrorCode, changed };
}

/**
 * State an explicitly enabled key resumes into: a reached budget cap wins,
 * then a still-pending cooldown (reported as `rate_limited`, the canonical
 * reason a cooldown exists), otherwise a clean `active`.
 */
function enabledState(
  row: KeyRow,
  settled: SettledRow,
  now: Date,
): Pick<KeyRow, 'status' | 'cooldown_until' | 'last_error_code'> {
  const cooling = row.cooldown_until !== null && Date.parse(row.cooldown_until) > now.getTime();
  const cooldown_until = cooling ? row.cooldown_until : null;
  if (row.daily_budget_usd !== null && settled.spentTodayUsd >= row.daily_budget_usd)
    return { status: 'budget_exhausted', cooldown_until, last_error_code: 'budget_exhausted' };
  if (cooling) return { status: 'cooldown', cooldown_until, last_error_code: 'rate_limited' };
  return { status: 'active', cooldown_until: null, last_error_code: null };
}

function toRecord(row: KeyRow): VaultApiKeyRecord {
  return {
    keyId: row.key_id,
    provider: row.provider,
    label: row.label,
    ownerGithubUserId: row.owner_github_user_id,
    ownerGithubLogin: row.owner_github_login,
    fingerprint: row.fingerprint,
    status: row.status,
    dailyBudgetUsd: row.daily_budget_usd,
    rpmCap: row.rpm_cap,
    spentTodayUsd: row.spent_today_usd,
    spentDayUtc: row.spent_day_utc,
    cooldownUntil: row.cooldown_until,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Public option & result types
// ---------------------------------------------------------------------------

export interface KeyVaultOptions {
  /** Absolute path of the 32-byte AES-256 master key (`vault.key`). */
  vaultKeyPath: string;
  /**
   * The SQLite connection shared with `SqliteStore` that has the spec 055
   * `vault_api_keys` / `vault_key_usage` tables applied.
   */
  database: Database.Database;
  /** Operator overrides of upstream base URLs (`coordinator.json`). */
  upstreamOverrides?: VaultUpstreamOverrides;
  /** Permit plain-HTTP loopback upstreams. Tests only. */
  allowLoopbackHttp?: boolean;
  /** Create `vault.key` with `0600` when absent; otherwise a missing key is an error. */
  initializeKeyFile?: boolean;
  clock?: Clock;
  /** Injectable fetch for the connectivity probe. */
  fetch?: typeof globalThis.fetch;
}

export interface VaultKeyFilter {
  provider?: VaultApiKeyProvider;
  ownerGithubUserId?: string;
  status?: VaultApiKeyStatus;
}

export interface VaultUsageInput {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  costUsd: number;
  runId?: string | null;
  /** Lets an in-flight request finish its ledger entry after the key was revoked. */
  provider?: VaultApiKeyProvider;
}

export interface VaultRetryAfter {
  /** Whole seconds until the earliest reset (always at least 1). */
  retryAfterSeconds: number;
  resetsAt: string;
}

export type VaultProbeResult =
  | { ok: true; status: number }
  | { ok: false; reason: 'rejected'; status: number }
  | { ok: false; reason: 'misconfigured'; status: number }
  | { ok: false; reason: 'unavailable'; status: number }
  | { ok: false; reason: 'unreachable'; status: null };

interface TamperedKey {
  keyId: string;
  provider: VaultApiKeyProvider;
}

interface SelectionOutcome {
  selected: VaultSelectedKey | null;
  tampered: TamperedKey[];
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class KeyVaultService {
  private readonly db: Database.Database;
  private readonly clock: Clock;
  private readonly masterKey: Buffer;
  private readonly presets: ResolvedPresets;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly byId: Database.Statement<[string], KeyRow>;
  private readonly byProvider: Database.Statement<[string], KeyRow>;
  private readonly applySettled: Database.Statement<
    [VaultApiKeyStatus, number, string, string | null, VaultKeyErrorCode | null, string, string],
    void
  >;
  /** In-process round-robin cursor per provider over the key_id-sorted healthy set. */
  private readonly cursor = new Map<VaultApiKeyProvider, number>();
  /** Sliding 60-second window of dispatch timestamps per key, enforcing `rpmCap`. */
  private readonly dispatches = new Map<string, number[]>();

  constructor(options: KeyVaultOptions) {
    if (!isAbsolute(options.vaultKeyPath)) throw badRequest('vault.key path must be absolute');
    this.clock = options.clock ?? systemClock;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.presets = resolvePresets(options.upstreamOverrides, options.allowLoopbackHttp === true);
    this.db = options.database;
    const table = this.db
      .prepare<[], { name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_api_keys'`,
      )
      .get();
    if (!table)
      throw new PostboxError(
        'INTERNAL',
        'vault schema is not initialized; apply SCHEMA_SQL before constructing KeyVaultService',
      );
    this.masterKey = loadVaultMasterKey(options.vaultKeyPath, options.initializeKeyFile === true);
    this.byId = this.db.prepare(`SELECT ${METADATA_COLUMNS} FROM vault_api_keys WHERE key_id = ?`);
    this.byProvider = this.db.prepare(
      `SELECT ${METADATA_COLUMNS} FROM vault_api_keys WHERE provider = ? ORDER BY key_id`,
    );
    this.applySettled = this.db.prepare(
      `UPDATE vault_api_keys
       SET status = ?, spent_today_usd = ?, spent_day_utc = ?, cooldown_until = ?,
           last_error_code = ?, updated_at = ?
       WHERE key_id = ?`,
    );
  }

  // ----- Upstream presets -------------------------------------------------

  getUpstreamPreset(provider: VaultApiKeyProvider): VaultUpstreamPreset {
    return this.presets[requireProvider(provider)];
  }

  /** Join a request suffix (e.g. `/v1/messages`) onto the hardened upstream base URL. */
  resolveUpstreamUrl(provider: VaultApiKeyProvider, suffix: string): string {
    const base = this.getUpstreamPreset(provider).baseUrl;
    return suffix.startsWith('/') ? `${base}${suffix}` : `${base}/${suffix}`;
  }

  /** Fresh per-call auth headers for one upstream dispatch; never cached or logged. */
  upstreamAuthHeaders(provider: VaultApiKeyProvider, apiKey: string): Record<string, string> {
    const preset = this.getUpstreamPreset(provider);
    if (preset.authStyle === 'x-api-key')
      return { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION };
    return { authorization: `Bearer ${apiKey}` };
  }

  /**
   * Optional connectivity probe used by `add`. Sends a minimal, well-formed
   * request (`content-type: application/json` + `anthropic-version` for the
   * Messages API) with `redirect: 'error'` so an upstream that bounces elsewhere
   * is never followed. A 401/403 rejects the key; a 2xx or 429 proves the
   * credential authenticated; any other 4xx is a protocol/configuration fault
   * and a 5xx an availability fault — neither validates the credential.
   */
  async probeUpstream(provider: VaultApiKeyProvider, apiKey: string): Promise<VaultProbeResult> {
    const preset = this.getUpstreamPreset(provider);
    const messages = preset.protocol === 'anthropic-messages';
    const headers: Record<string, string> = { ...this.upstreamAuthHeaders(provider, apiKey) };
    const init: RequestInit = { method: 'GET', headers, redirect: 'error' };
    if (messages) {
      headers['content-type'] = 'application/json';
      headers['anthropic-version'] = ANTHROPIC_VERSION;
      init.method = 'POST';
      init.body = JSON.stringify({
        model: preset.defaultModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      });
    }
    const url = this.resolveUpstreamUrl(provider, messages ? '/v1/messages' : '/models');
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, reason: 'unreachable', status: null };
    }
    if (response.body) await response.body.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      return { ok: false, reason: 'rejected', status: response.status };
    if (response.status >= 500)
      return { ok: false, reason: 'unavailable', status: response.status };
    if (response.status >= 400 && response.status !== 429)
      return { ok: false, reason: 'misconfigured', status: response.status };
    return { ok: true, status: response.status };
  }

  // ----- Key lifecycle ----------------------------------------------------

  /**
   * Encrypt and store a key. With `probe: true` the upstream is contacted first
   * and a rejected (401/403) or unreachable upstream prevents the write; the
   * secret is never included in the thrown error.
   */
  async add(
    input: VaultApiKeyCreateInput,
    options: { probe?: boolean } = {},
  ): Promise<VaultApiKeyRecord> {
    const provider = requireProvider(input.provider);
    const apiKey = requireApiKey(input.apiKey);
    const label = input.label === undefined ? '' : requireLabel(input.label);
    const dailyBudgetUsd = requireBudget(input.dailyBudgetUsd);
    const rpmCap = requireRpmCap(input.rpmCap);
    const ownerGithubUserId = requirePrintable(input.ownerGithubUserId, 'owner id', MAX_ID_LENGTH);
    const ownerGithubLogin = requirePrintable(input.ownerGithubLogin, 'owner login', MAX_ID_LENGTH);
    if (options.probe) {
      const probe = await this.probeUpstream(provider, apiKey);
      if (!probe.ok) {
        if (probe.reason === 'rejected') throw badRequest('upstream rejected the credential');
        if (probe.reason === 'unreachable')
          throw new PostboxError('EXTERNAL_UNAVAILABLE', 'upstream unreachable');
        // The status code is safe to surface; the key never is.
        const detail = probe.reason === 'misconfigured' ? 'did not accept' : 'is unavailable';
        throw new PostboxError(
          'EXTERNAL_UNAVAILABLE',
          `upstream ${detail} the probe request (HTTP ${probe.status})`,
        );
      }
    }
    const keyId = newId();
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const sealed = sealVaultApiKey(
      this.masterKey,
      vaultKeyAad(keyId, provider, ownerGithubUserId),
      apiKey,
    );
    this.db
      .prepare(
        `INSERT INTO vault_api_keys (${METADATA_COLUMNS}, iv, auth_tag, ciphertext)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        keyId,
        provider,
        label,
        ownerGithubUserId,
        ownerGithubLogin,
        fingerprintOf(apiKey),
        'active',
        dailyBudgetUsd,
        rpmCap,
        0,
        utcDay(now),
        null,
        null,
        nowIso,
        nowIso,
        sealed.iv.toString('hex'),
        sealed.authTag.toString('hex'),
        sealed.ciphertext.toString('hex'),
      );
    return this.getMetadata(keyId);
  }

  /** Metadata-only listing; secret columns are never selected. */
  list(filter: VaultKeyFilter = {}): VaultApiKeyRecord[] {
    if (filter.provider !== undefined) requireProvider(filter.provider);
    if (
      filter.status !== undefined &&
      !(VAULT_API_KEY_STATUSES as readonly string[]).includes(filter.status)
    )
      throw badRequest('invalid vault key status');
    const now = this.clock.now();
    return this.db.transaction((): VaultApiKeyRecord[] => {
      for (const provider of VAULT_API_KEY_PROVIDERS) this.settleProvider(provider, now);
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter.provider !== undefined) {
        clauses.push('provider = ?');
        params.push(filter.provider);
      }
      if (filter.ownerGithubUserId !== undefined) {
        clauses.push('owner_github_user_id = ?');
        params.push(filter.ownerGithubUserId);
      }
      if (filter.status !== undefined) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
      return this.db
        .prepare<string[], KeyRow>(
          `SELECT ${METADATA_COLUMNS} FROM vault_api_keys${where} ORDER BY created_at, key_id`,
        )
        .all(...params)
        .map((row) => toRecord(row));
    })();
  }

  /** Metadata-only single lookup; throws `NOT_FOUND` for an unknown or revoked key. */
  getMetadata(keyId: string): VaultApiKeyRecord {
    return this.db.transaction((): VaultApiKeyRecord => {
      const row = this.byId.get(keyId);
      if (!row) throw notFound();
      return toRecord(this.settle(row));
    })();
  }

  /**
   * Operator / owner switch. `disabled` always wins, yet a future cooldown is
   * preserved so re-enabling can never dispatch before the recorded reset: an
   * enabled key resumes into its effective state (budget cap, else pending
   * cooldown, else active). Forcing `active` on a cooling or capped key that is
   * not disabled is a `CONFLICT`.
   */
  setStatus(keyId: string, status: 'active' | 'disabled'): VaultApiKeyRecord {
    return this.db.transaction((): VaultApiKeyRecord => {
      const row = this.byId.get(keyId);
      if (!row) throw notFound();
      const now = this.clock.now();
      const settled = settleRow(row, now);
      if (
        status === 'active' &&
        (settled.status === 'cooldown' || settled.status === 'budget_exhausted')
      )
        throw new PostboxError(
          'CONFLICT',
          'key is cooling down or budget-capped; it resets automatically',
        );
      const nowIso = now.toISOString();
      const cooling = row.cooldown_until !== null && Date.parse(row.cooldown_until) > now.getTime();
      const next: KeyRow =
        status === 'disabled'
          ? {
              ...row,
              status: 'disabled',
              cooldown_until: cooling ? row.cooldown_until : null,
              last_error_code: 'disabled',
            }
          : { ...row, ...enabledState(row, settled, now) };
      next.spent_today_usd = settled.spentTodayUsd;
      next.spent_day_utc = settled.spentDayUtc;
      next.updated_at = nowIso;
      this.applySettled.run(
        next.status,
        next.spent_today_usd,
        next.spent_day_utc,
        next.cooldown_until,
        next.last_error_code,
        nowIso,
        row.key_id,
      );
      return toRecord(next);
    })();
  }

  /** Update label / budget / rpm cap; `patch.status` follows `setStatus` rules. */
  updateMetadata(keyId: string, patch: VaultApiKeyPatch): VaultApiKeyRecord {
    const label = patch.label === undefined ? undefined : requireLabel(patch.label);
    const dailyBudgetUsd =
      patch.dailyBudgetUsd === undefined ? undefined : requireBudget(patch.dailyBudgetUsd);
    const rpmCap = patch.rpmCap === undefined ? undefined : requireRpmCap(patch.rpmCap);
    if (patch.status !== undefined) this.setStatus(keyId, patch.status);
    if (label === undefined && dailyBudgetUsd === undefined && rpmCap === undefined)
      return this.getMetadata(keyId);
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (label !== undefined) {
      sets.push('label = ?');
      params.push(label);
    }
    if (dailyBudgetUsd !== undefined) {
      sets.push('daily_budget_usd = ?');
      params.push(dailyBudgetUsd);
    }
    if (rpmCap !== undefined) {
      sets.push('rpm_cap = ?');
      params.push(rpmCap);
    }
    sets.push('updated_at = ?');
    params.push(this.clock.now().toISOString(), keyId);
    const result = this.db
      .prepare(`UPDATE vault_api_keys SET ${sets.join(', ')} WHERE key_id = ?`)
      .run(...params);
    if (result.changes === 0) throw notFound();
    return this.getMetadata(keyId);
  }

  /** Hard-delete the ciphertext row immediately; the usage ledger is retained. */
  revoke(keyId: string): void {
    const result = this.db.prepare(`DELETE FROM vault_api_keys WHERE key_id = ?`).run(keyId);
    this.dispatches.delete(keyId);
    if (result.changes === 0) throw notFound();
  }

  // ----- Rotation ---------------------------------------------------------

  /**
   * Decrypt and return the next healthy key for one upstream dispatch. Skips
   * `disabled`, `invalid`, cooling, and budget-capped keys, rotates fairly
   * (round-robin over the key_id-sorted pool), and never returns a key in
   * `excludeKeyIds`. Throws `RATE_LIMITED` when the pool has no healthy key;
   * call `getEarliestRetryAfter` for the `Retry-After` value in that case.
   */
  selectHealthyKey(
    provider: VaultApiKeyProvider,
    excludeKeyIds: readonly string[] = [],
  ): VaultSelectedKey {
    const target = requireProvider(provider);
    // Retiring a tampered row must survive the RATE_LIMITED throw below, so the
    // transaction only reports it and the write happens after commit.
    const outcome = this.db
      .transaction((): SelectionOutcome => {
        const now = this.clock.now();
        this.settleProvider(target, now);
        const excluded = new Set(excludeKeyIds);
        const candidates = this.db
          .prepare<[string], KeyRow>(
            `SELECT ${METADATA_COLUMNS}, iv, auth_tag, ciphertext FROM vault_api_keys
           WHERE provider = ? AND status = 'active' ORDER BY key_id`,
          )
          .all(target)
          .filter((row) => !excluded.has(row.key_id));
        const tampered: TamperedKey[] = [];
        if (candidates.length === 0) return { selected: null, tampered };
        const start = (this.cursor.get(target) ?? 0) % candidates.length;
        for (let offset = 0; offset < candidates.length; offset++) {
          const row = candidates[(start + offset) % candidates.length];
          if (!row || !this.reserveRpm(row, now)) continue;
          let apiKey: string;
          try {
            apiKey = openVaultApiKey(
              this.masterKey,
              vaultKeyAad(row.key_id, row.provider, row.owner_github_user_id),
              sealedOf(row),
            );
          } catch {
            // Tampered or corrupted row: retire it and keep rotating. Nothing
            // secret exists at this point, so only the opaque key id is reported.
            tampered.push({ keyId: row.key_id, provider: row.provider });
            continue;
          }
          this.cursor.set(target, start + offset + 1);
          return { selected: { record: toRecord(row), apiKey }, tampered };
        }
        return { selected: null, tampered };
      })
      .immediate();
    if (outcome.tampered.length > 0) this.retireTampered(outcome.tampered);
    if (!outcome.selected) throw exhausted(target);
    return outcome.selected;
  }

  /** Mark rows that failed authentication `invalid` so they never rotate again. */
  private retireTampered(keys: TamperedKey[]): void {
    const nowIso = this.clock.now().toISOString();
    const retire = this.db.prepare(
      `UPDATE vault_api_keys
       SET status = 'invalid', last_error_code = 'invalid_key', cooldown_until = NULL, updated_at = ?
       WHERE key_id = ?`,
    );
    this.db.transaction(() => {
      for (const { keyId, provider } of keys) {
        retire.run(nowIso, keyId);
        logger.warn({ keyId, provider }, 'vault key failed authenticity check');
      }
    })();
  }

  /** True when the key's 60-second dispatch window still has room; records the dispatch when so. */
  private reserveRpm(row: KeyRow, now: Date): boolean {
    if (row.rpm_cap === null) return true;
    if (this.rpmReleaseAt(row, now.getTime()) !== null) return false;
    const nowMs = now.getTime();
    const recent = (this.dispatches.get(row.key_id) ?? []).filter(
      (at) => at > nowMs - RPM_WINDOW_MS,
    );
    recent.push(nowMs);
    this.dispatches.set(row.key_id, recent);
    return true;
  }

  /**
   * Timestamp at which the key's RPM window has room again, or null when it
   * has room now (or is uncapped). Prunes expired dispatches as a side effect.
   */
  private rpmReleaseAt(row: KeyRow, nowMs: number): number | null {
    if (row.rpm_cap === null) return null;
    const recent = (this.dispatches.get(row.key_id) ?? []).filter(
      (at) => at > nowMs - RPM_WINDOW_MS,
    );
    this.dispatches.set(row.key_id, recent);
    if (recent.length < row.rpm_cap) return null;
    // Enough entries must age out that the window holds fewer than the cap.
    const blocking = recent.slice().sort((a, b) => a - b)[recent.length - row.rpm_cap];
    return (blocking ?? nowMs) + RPM_WINDOW_MS;
  }

  /**
   * Earliest moment the pool may have a usable key. Every eligible key is
   * usable at the latest of its active cooldown, daily budget reset, and RPM
   * window release; the pool recovers when the earliest of those passes. A
   * pool with only disabled or invalid keys (or none at all) resets at the next
   * UTC day boundary. `retryAfterSeconds` is at least 1.
   */
  getEarliestRetryAfter(provider: VaultApiKeyProvider): VaultRetryAfter {
    const target = requireProvider(provider);
    const now = this.clock.now();
    const nowMs = now.getTime();
    const midnight = nextUtcMidnight(now).getTime();
    this.db.transaction(() => this.settleProvider(target, now))();
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of this.byProvider.all(target)) {
      if (row.status === 'disabled' || row.status === 'invalid') continue;
      let usableAt = nowMs;
      if (row.cooldown_until !== null) {
        const until = Date.parse(row.cooldown_until);
        if (Number.isFinite(until) && until > usableAt) usableAt = until;
      }
      if (row.status === 'budget_exhausted' && midnight > usableAt) usableAt = midnight;
      const rpmRelease = this.rpmReleaseAt(row, nowMs);
      if (rpmRelease !== null && rpmRelease > usableAt) usableAt = rpmRelease;
      if (usableAt < earliest) earliest = usableAt;
    }
    if (!Number.isFinite(earliest)) earliest = midnight;
    const resetsAtMs = Math.max(earliest, nowMs);
    return {
      retryAfterSeconds: Math.max(1, Math.ceil((resetsAtMs - nowMs) / 1000)),
      resetsAt: new Date(resetsAtMs).toISOString(),
    };
  }

  /** Aggregate, secret-free health for one or every provider. */
  getPoolHealth(provider?: VaultApiKeyProvider): LlmProviderPoolHealth[] {
    const targets =
      provider === undefined ? [...VAULT_API_KEY_PROVIDERS] : [requireProvider(provider)];
    const now = this.clock.now();
    const nowMs = now.getTime();
    this.db.transaction(() => {
      for (const target of targets) this.settleProvider(target, now);
    })();
    const rows = this.db
      .prepare<string[], KeyRow>(
        `SELECT ${METADATA_COLUMNS} FROM vault_api_keys
         WHERE provider IN (${targets.map(() => '?').join(', ')})`,
      )
      .all(...targets);
    return targets.map((target) => {
      const owned = rows.filter((row) => row.provider === target);
      const count = (status: VaultApiKeyStatus): number =>
        owned.filter((row) => row.status === status).length;
      const cooling = owned
        .filter((row) => row.status === 'cooldown' && row.cooldown_until !== null)
        .map((row) => Date.parse(row.cooldown_until as string))
        .filter((until) => Number.isFinite(until) && until > nowMs)
        .sort((a, b) => a - b);
      return {
        provider: target,
        active: count('active'),
        cooldown: count('cooldown'),
        budgetExhausted: count('budget_exhausted'),
        disabled: count('disabled'),
        invalid: count('invalid'),
        earliestCooldownUntil:
          cooling.length > 0 ? new Date(cooling[0] as number).toISOString() : null,
        spentTodayUsd: owned.reduce((sum, row) => sum + row.spent_today_usd, 0),
      };
    });
  }

  // ----- State transitions ------------------------------------------------

  /**
   * Put a key into cooldown until `untilIso`. `disabled`, `invalid`, and
   * budget-capped keys keep their stronger state. A timestamp already in the
   * past is ignored.
   */
  recordCooldown(keyId: string, untilIso: string, errorCode = 'rate_limited'): void {
    const untilMs = Date.parse(untilIso);
    if (!Number.isFinite(untilMs)) throw badRequest('invalid cooldown timestamp');
    if (untilMs <= this.clock.now().getTime()) return;
    const result = this.db
      .prepare(
        `UPDATE vault_api_keys
         SET cooldown_until = ?,
             status = CASE WHEN status IN ('active', 'cooldown') THEN 'cooldown' ELSE status END,
             last_error_code = CASE WHEN status IN ('active', 'cooldown') THEN ? ELSE last_error_code END,
             updated_at = ?
         WHERE key_id = ?`,
      )
      .run(untilIso, normalizeErrorCode(errorCode), this.clock.now().toISOString(), keyId);
    if (result.changes === 0) throw notFound();
  }

  /** Retire a key the upstream rejected (401/403); a disabled key stays disabled. */
  markInvalid(keyId: string, errorCode = 'invalid_key'): void {
    const result = this.db
      .prepare(
        `UPDATE vault_api_keys
         SET status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'invalid' END,
             cooldown_until = CASE WHEN status = 'disabled' THEN cooldown_until ELSE NULL END,
             last_error_code = CASE WHEN status = 'disabled' THEN last_error_code ELSE ? END,
             updated_at = ?
         WHERE key_id = ?`,
      )
      .run(normalizeErrorCode(errorCode), this.clock.now().toISOString(), keyId);
    if (result.changes === 0) throw notFound();
  }

  /** Append a ledger row, charge today's spend, and flip to `budget_exhausted` at the cap. */
  recordUsage(keyId: string, usage: VaultUsageInput): void {
    const inputTokens = requireCount(usage.inputTokens, 'input tokens');
    const outputTokens = requireCount(usage.outputTokens, 'output tokens');
    const cachedTokens = requireCount(usage.cachedTokens ?? 0, 'cached tokens');
    const costUsd = requireCost(usage.costUsd);
    const runId =
      usage.runId === undefined || usage.runId === null
        ? null
        : requirePrintable(usage.runId, 'run id', MAX_ID_LENGTH);
    this.db
      .transaction(() => {
        const now = this.clock.now();
        const row = this.byId.get(keyId);
        // A revoked key with no provider hint has nothing left to bill.
        const provider = usage.provider ?? row?.provider;
        if (provider === undefined) return;
        this.db
          .prepare(
            `INSERT INTO vault_key_usage
             (usage_id, key_id, provider, run_id, tokens_in, tokens_out, cached_tokens, cost_usd, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newId(),
            keyId,
            requireProvider(provider),
            runId,
            inputTokens,
            outputTokens,
            cachedTokens,
            costUsd,
            now.toISOString(),
          );
        if (!row) return;
        const settled = settleRow(row, now);
        const spentTodayUsd = settled.spentTodayUsd + costUsd;
        const capped =
          (settled.status === 'active' || settled.status === 'cooldown') &&
          row.daily_budget_usd !== null &&
          spentTodayUsd >= row.daily_budget_usd;
        this.applySettled.run(
          capped ? 'budget_exhausted' : settled.status,
          spentTodayUsd,
          settled.spentDayUtc,
          settled.cooldownUntil,
          capped ? 'budget_exhausted' : settled.lastErrorCode,
          now.toISOString(),
          row.key_id,
        );
      })
      .immediate();
  }

  // ----- Internal helpers -------------------------------------------------

  /** Persist every lazy transition (day rollover, budget cap, cooldown expiry) for a provider. */
  private settleProvider(provider: VaultApiKeyProvider, now: Date): void {
    for (const row of this.byProvider.all(provider)) this.settle(row, now);
  }

  /** Apply `settleRow` to one loaded row, persisting it only when something changed. */
  private settle(row: KeyRow, now: Date = this.clock.now()): KeyRow {
    const settled = settleRow(row, now);
    if (!settled.changed) return row;
    const nowIso = now.toISOString();
    this.applySettled.run(
      settled.status,
      settled.spentTodayUsd,
      settled.spentDayUtc,
      settled.cooldownUntil,
      settled.lastErrorCode,
      nowIso,
      row.key_id,
    );
    row.status = settled.status;
    row.spent_today_usd = settled.spentTodayUsd;
    row.spent_day_utc = settled.spentDayUtc;
    row.cooldown_until = settled.cooldownUntil;
    row.last_error_code = settled.lastErrorCode;
    row.updated_at = nowIso;
    return row;
  }
}
