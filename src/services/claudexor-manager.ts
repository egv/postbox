import {
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type Database from 'better-sqlite3';
import { systemClock, type Clock } from '../domain/clock';
import {
  LOOPBACK_HOSTS,
  OAUTH_LOGIN_JOB_TTL_MS,
  isClaudexorHarness,
  loopbackBaseUrl,
  redact,
  redactSnippet,
  type ClaudexorHarness,
  type ClaudexorRuntimePin,
  type ManagedOAuthAccountRecord,
  type ManagedOAuthQuotaState,
  type OAuthHarnessPoolHealth,
  type OAuthLoginJob,
  type OAuthLoginJobStatus,
} from '../domain/credential-plane';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import { claudexorPinSchema } from '../contracts/credential-plane';
import { conforms } from '../contracts/validation';

/**
 * ClaudexorManager (spec 055 FR-005): owns the pinned, SHA-256-verified embedded
 * Claudexor runtime, the `claudexord` daemon lifecycle under a private
 * `CLAUDEXOR_CONFIG_DIR`, quota / account-pool inspection, and the Portal-driven
 * OAuth profile onboarding jobs.
 *
 * Secret hygiene (048 alignment): arbitrary CLI/daemon output is never forwarded
 * to a public error or a log line. Login jobs surface only allowlisted display
 * fields (auth URL, display code, "expects paste"), failures carry fixed error
 * codes, and diagnostics are not retained once a job finishes.
 */

const windows = process.platform === 'win32';
const DEFAULT_PORT = 47_321;
export const CLAUDEXOR_PROTOCOL_MAJOR = 3;
const MAX_RUNTIME_BYTES = 512 * 1024 * 1024;
const MAX_TOKEN_FILE_BYTES = 8192;
const MAX_CONTROL_API_BYTES = 16_384;
const MAX_OUTPUT_TAIL = 4096;
const MAX_AUTH_URL = 2048;
const MAX_RETAINED_JOBS = 256;
const MAX_LOGIN_SURFACE_MS = 5_000;
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOST_ID = /^[\w][\w.-]{0,127}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const BUNDLE_NAME = 'claudexord.bundle.cjs';
const SIDECAR_NAME = 'claudexor-runtime.pin.json';
const TERMINAL: ReadonlySet<OAuthLoginJobStatus> = new Set(['completed', 'failed', 'cancelled']);
/** Allowlisted display code: `code: ABCD-1234`, `code ABCD`, `"user_code": "ABCD"`, `"code": "ABCD"`. */
const USER_CODE =
  /\b(?:user_)?code\b["']?\s*(?::|\s)\s*["']?([A-Z0-9]{4,}(?:-[A-Z0-9]{2,}){0,3})\b/;
const URL_IN_LINE = /https?:\/\/[^\s'"<>\\]+/g;
/** Bounded `profiles remove` after an abandoned login so the profile lock always frees. */
const ROLLBACK_TIMEOUT_MS = 15_000;

export interface LoginDisplay {
  /** Safe authorization/device URL to open in the browser; never a callback or credential-bearing URL. */
  authUrl: string | null;
  /** One-time device-flow display code. */
  userCode: string | null;
}

/** Keys that must never appear in a displayable URL's query or fragment: credentials, codes, callback errors. */
const DENIED_KEY =
  /^(?:code|error|(?:access|refresh|id)_token|device_code|client_secret|secret|api[_-]?key|key|password|passwd|assertion|session(?:_state)?)$/i;
/** `state` is the CSRF parameter of an OAuth authorization request; only legitimate outbound, never on a callback. */
const STATE_KEY = /^state$/i;
/** Parameters that prove a URL is an outbound authorization request rather than a callback. */
const OUTBOUND_AUTH_KEY = /^(?:response_type|client_id)$/i;
const CALLBACK_PATH = /\/(?:callback|redirect|return)\b/i;

/** True when any denied key is present; `state` counts as denied unless explicitly allowed. */
function hasDeniedKey(params: URLSearchParams, allowState: boolean): boolean {
  for (const key of params.keys()) {
    if (DENIED_KEY.test(key)) return true;
    if (!allowState && STATE_KEY.test(key)) return true;
  }
  return false;
}

/** Loopback, link-local, RFC1918, or unique-local hosts: where an OAuth callback lands, never a vendor. */
function isCallbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (LOOPBACK_HOSTS.has(hostname) || host.endsWith('.localhost') || host === 'localhost')
    return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  return host.includes(':') && /^(?:f[cd]|fe[89ab])/.test(host);
}

/**
 * Accept only a safe authorization/device URL: HTTPS to a public vendor host,
 * no embedded credentials, no callback-style path, and no query or fragment
 * carrying an OAuth code, error, or token. Anything else is a callback or a
 * credential-bearing URL and must never reach the Portal.
 *
 * `state` is the one nuance: it is a required parameter of every outbound
 * OAuth authorization request (PKCE included), so it is preserved verbatim in
 * the query ONLY when the URL also carries `response_type` and/or `client_id`,
 * which a callback never does. A `state` without them, in a fragment, beside a
 * `code`, or on a callback path is still rejected.
 */
export function safeAuthUrl(value: string): string | null {
  if (value.length === 0 || value.length > MAX_AUTH_URL) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (isCallbackHost(url.hostname) || CALLBACK_PATH.test(url.pathname)) return null;
  // A fragment never belongs on an outbound authorization URL; reject any denied key there, state included.
  if (url.hash.length > 1 && hasDeniedKey(new URLSearchParams(url.hash.slice(1)), false))
    return null;
  const search = url.searchParams;
  let outboundAuthorization = false;
  for (const key of search.keys())
    if (OUTBOUND_AUTH_KEY.test(key)) {
      outboundAuthorization = true;
      break;
    }
  if (hasDeniedKey(search, outboundAuthorization)) return null;
  return url.toString();
}

/** Derive only allowlisted display fields from one line of untrusted CLI output. */
export function parseLoginLine(line: string): LoginDisplay {
  let authUrl: string | null = null;
  let userCode: string | null = null;
  // The first *safe* URL wins: a callback printed before the authorization URL is skipped.
  for (const match of line.matchAll(URL_IN_LINE)) {
    authUrl = safeAuthUrl(match[0].replace(/[)\]},;."']+$/, ''));
    if (authUrl) break;
  }
  const code = USER_CODE.exec(line);
  if (code?.[1]) userCode = code[1].toUpperCase();
  return { authUrl, userCode };
}

/** Fixed, secret-free failure reasons for a login job (never derived from CLI output). */
type LoginJobError =
  'claudexor_unavailable' | 'profiles_add_failed' | 'profile_unmanaged' | 'login_failed';

class LoginFailure extends Error {
  constructor(readonly code: LoginJobError) {
    super(code);
  }
}

// ---------------------------------------------------------------------------
// Secret redaction (048 alignment): see the re-export of `redact` /
// `redactSnippet` below, which live in the import-free domain module.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Filesystem hygiene: lstat + O_NOFOLLOW + canonical containment
// ---------------------------------------------------------------------------

function runtimeFailure(message: string): PostboxError {
  return new PostboxError('EXTERNAL_UNAVAILABLE', `claudexor runtime ${message}`);
}

/**
 * Open a regular file without following symlinks, verifying it is canonical and
 * unchanged between `lstat` and `open` (the TOCTOU-safe idiom the repo uses for
 * private provisioning files).
 */
function openPrivateFile(path: string, maxBytes: number): { fd: number; size: number } {
  if (!isAbsolute(path)) throw runtimeFailure('path must be absolute');
  let entry;
  try {
    entry = lstatSync(path);
  } catch {
    throw runtimeFailure('file is missing');
  }
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxBytes)
    throw runtimeFailure('file is not a private regular file');
  if (realpathSync(path) !== path) throw runtimeFailure('path is not canonical');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size !== entry.size)
      throw runtimeFailure('file changed while opening');
    return { fd, size: opened.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readPrivateBytes(path: string, maxBytes: number): Buffer {
  const { fd, size } = openPrivateFile(path, maxBytes);
  try {
    const bytes = Buffer.alloc(size + 1);
    let read = 0;
    while (read < bytes.length) {
      const chunk = readSync(fd, bytes, read, bytes.length - read, null);
      if (chunk === 0) break;
      read += chunk;
    }
    if (read !== size) throw runtimeFailure('file changed while reading');
    return bytes.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Read a symlink-free regular file up to `maxBytes`; returns null on any filesystem mismatch. */
function tryReadRegularText(path: string, maxBytes: number): string | null {
  if (!isAbsolute(path)) return null;
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size === 0 || entry.size > maxBytes) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== entry.ino || opened.size > maxBytes) return null;
    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < opened.size) {
      const chunk = readSync(fd, bytes, read, opened.size - read, null);
      if (chunk === 0) break;
      read += chunk;
    }
    return bytes.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function parseBearerTokenText(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return /^\S{1,4096}$/.test(trimmed) ? trimmed : null;
}

function readTokenFromConfigDir(configDir: string, matchPort?: number): string | null {
  if (!isAbsolute(configDir)) return null;
  const controlApiRaw = tryReadRegularText(
    join(configDir, 'daemon', 'control-api.json'),
    MAX_CONTROL_API_BYTES,
  );
  if (controlApiRaw) {
    try {
      const meta = record(JSON.parse(controlApiRaw));
      if (matchPort !== undefined && typeof meta?.port === 'number' && meta.port !== matchPort)
        return null;
      if (typeof meta?.tokenPath === 'string' && isAbsolute(meta.tokenPath)) {
        const fromMeta = parseBearerTokenText(
          tryReadRegularText(meta.tokenPath, MAX_TOKEN_FILE_BYTES),
        );
        if (fromMeta) return fromMeta;
      }
    } catch {
      if (matchPort !== undefined) return null;
    }
  } else if (matchPort !== undefined && matchPort !== DEFAULT_PORT) {
    return null;
  }
  return parseBearerTokenText(
    tryReadRegularText(join(configDir, 'daemon', 'token'), MAX_TOKEN_FILE_BYTES),
  );
}

export interface ClaudexorTokenLookup {
  tokenFile?: string;
  configDir?: string;
  baseUrl?: string | null;
  /** Allow implicit `<homedir>/.claudexor/daemon/control-api.json` discovery when port matches. */
  allowDefaultHome?: boolean;
}

/**
 * Resolve the local `claudexord` control-API bearer token without ever logging
 * or exposing its value. Explicit `tokenFile` wins, then explicit `configDir`,
 * then `<homedir>/.claudexor/daemon/control-api.json` when `allowDefaultHome`
 * is enabled and the daemon port matches `baseUrl`.
 */
export function resolveClaudexorBearerToken(options: ClaudexorTokenLookup): string | null {
  if (options.tokenFile) {
    return parseBearerTokenText(tryReadRegularText(options.tokenFile, MAX_TOKEN_FILE_BYTES));
  }
  if (options.configDir) {
    return readTokenFromConfigDir(options.configDir);
  }
  if (options.allowDefaultHome && options.baseUrl) {
    try {
      const url = new URL(options.baseUrl);
      const port = url.port ? Number(url.port) : DEFAULT_PORT;
      const home = homedir();
      if (isAbsolute(home) && Number.isInteger(port) && port > 0) {
        return readTokenFromConfigDir(join(home, '.claudexor'), port);
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** SHA-256 of a private regular file, streamed through a verified descriptor. */
export function sha256File(path: string, maxBytes = MAX_RUNTIME_BYTES): string {
  const { fd, size } = openPrivateFile(path, maxBytes);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (position < size) {
      const chunk = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (chunk === 0) break;
      hash.update(buffer.subarray(0, chunk));
      position += chunk;
    }
    if (position !== size) throw runtimeFailure('file changed while hashing');
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** Create (if needed) and harden a directory to 0700; refuse symlinks and non-canonical paths. */
export function ensurePrivateDir(path: string): string {
  if (!isAbsolute(path)) throw runtimeFailure('directory must be absolute');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const entry = lstatSync(path);
  if (!entry.isDirectory() || realpathSync(path) !== path)
    throw runtimeFailure('directory is not a canonical private directory');
  if ((entry.mode & 0o077) !== 0) chmodSync(path, 0o700);
  return path;
}

/** Canonical containment: `child` must sit strictly inside `parent`. */
export function isContained(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function assertDigest(actual: string, expected: string): void {
  if (!/^[a-f0-9]{64}$/.test(expected) || actual !== expected)
    throw runtimeFailure('verification failed: SHA-256 mismatch');
}

function canonicalFile(path: string): string {
  if (!isAbsolute(path)) throw runtimeFailure('path must be absolute');
  const entry = lstatSync(path);
  if (!entry.isFile()) throw runtimeFailure('bundle is not a regular file');
  if (realpathSync(path) !== path) throw runtimeFailure('bundle path is not canonical');
  return path;
}

// ---------------------------------------------------------------------------
// Loopback daemon URL + scrubbed environment
// ---------------------------------------------------------------------------

// `loopbackBaseUrl`, `redact` and `redactSnippet` live in the import-free domain
// module so the runner client bundle can use them without server logging; they
// are re-exported here for the service's existing callers.
export { loopbackBaseUrl, redact, redactSnippet } from '../domain/credential-plane';

/** Allowlisted environment only: no provider keys, OAuth tokens, or GitHub credentials leak in. */
export function scrubbedEnv(
  configDir: string | null,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '' };
  for (const key of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  if (configDir !== null) env.CLAUDEXOR_CONFIG_DIR = configDir;
  if (extra) Object.assign(env, extra);
  return env;
}

/** SIGTERM, then SIGKILL after the grace period; resolves once the child is gone (bounded). */
function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Terminate a spawned child with escalation. CLI and daemon children are
 * spawned detached on POSIX, so they lead their own process group and the
 * group signal also reaches anything they spawned; if no such group exists the
 * direct pid is signalled instead. Resolves once the process is gone, and
 * rejects if it is somehow still alive after SIGKILL plus the grace period so
 * callers never mistake a live process for a cleaned-up one.
 */
async function terminateChild(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  const signal = (target: NodeJS.Signals) => {
    if (windows) {
      try {
        child.kill(target);
      } catch {
        // Already gone.
      }
      return;
    }
    try {
      process.kill(-pid, target);
    } catch (err) {
      // ESRCH: no group with that id (not detached, or already reaped).
      if (isErrno(err) && err.code === 'ESRCH') {
        try {
          child.kill(target);
        } catch {
          // Already gone.
        }
      }
    }
  };
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      clearTimeout(fallback);
      outcome();
    };
    child.once('close', () => finish(resolve));
    child.once('error', () => finish(resolve));
    signal('SIGTERM');
    const killer = setTimeout(() => signal('SIGKILL'), graceMs);
    const fallback = setTimeout(
      () =>
        finish(() => {
          if (child.exitCode === null && child.signalCode === null)
            reject(new PostboxError('INTERNAL', 'claudexor child process did not terminate'));
          else resolve();
        }),
      graceMs + 500,
    );
  });
}

// ---------------------------------------------------------------------------
// Injectable CLI boundary (default: the pinned bundle run by the current Node)
// ---------------------------------------------------------------------------

export interface CliContext {
  hostId: string;
  /** Private CLAUDEXOR_CONFIG_DIR for this host, when it is spawned locally. */
  configDir: string | null;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A live `profiles login` process kept open until the browser flow completes. */
export interface LoginProcess {
  /**
   * Hand the pasted callback URL or one-time code to the waiting CLI. Resolves
   * once the write flushed; rejects when stdin is closed or broken, so a job
   * must never advance to `verifying` on a failed write.
   */
  send(input: string): Promise<void>;
  /** Terminate with escalation; resolves once the process is gone, rejects if it survived. */
  kill(): Promise<void>;
  /** Resolves with the exit code once the process has closed (null if it never started). */
  exited: Promise<number | null>;
}

export interface ClaudexorCli {
  /** Run a one-shot profile command (`profiles add|enable|disable|remove`). */
  exec(args: string[], context: CliContext, signal?: AbortSignal): Promise<CliResult>;
  /** Start an interactive `profiles login`; only allowlisted display fields are derived from lines. */
  login(args: string[], context: CliContext, onLine: (line: string) => void): LoginProcess;
}

/** Default CLI: the pinned bundle run by the current Node. Exported so the real spawn path is testable. */
export class BundleCli implements ClaudexorCli {
  constructor(
    private readonly bundlePath: string,
    private readonly nodeExecutable: string,
  ) {}

  private start(args: string[], context: CliContext): ChildProcessWithoutNullStreams {
    const child: ChildProcessWithoutNullStreams = spawn(
      this.nodeExecutable,
      [this.bundlePath, ...args],
      {
        cwd: dirname(this.bundlePath),
        env: scrubbedEnv(context.configDir),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group so `terminateChild` can signal the CLI and anything it spawns.
        detached: !windows,
      },
    );
    // A broken stdin pipe must never crash the coordinator; `send` reports write failures.
    child.stdin.on('error', () => {});
    return child;
  }

  async exec(args: string[], context: CliContext, signal?: AbortSignal): Promise<CliResult> {
    const child = this.start(args, context);
    // One-shot commands never read stdin; close it so nothing can block on it.
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT_TAIL);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT_TAIL);
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', (exit) => resolve(exit));
      signal?.addEventListener(
        'abort',
        () => {
          // Never hang an aborted command on an unkillable child.
          void terminateChild(child, 2_000).catch(() => resolve(null));
        },
        { once: true },
      );
    });
    return { code, stdout: redact(stdout), stderr: redact(stderr) };
  }

  login(args: string[], context: CliContext, onLine: (line: string) => void): LoginProcess {
    const child = this.start(args, context);
    let pending = '';
    const emit = (chunk: string) => {
      pending = (pending + chunk).slice(-MAX_OUTPUT_TAIL * 2);
      let end = pending.indexOf('\n');
      while (end !== -1) {
        onLine(redactSnippet(pending.slice(0, end), MAX_OUTPUT_TAIL));
        pending = pending.slice(end + 1);
        end = pending.indexOf('\n');
      }
    };
    child.stdout.setEncoding('utf8').on('data', emit);
    child.stderr.setEncoding('utf8').on('data', emit);
    return {
      send: (input) => {
        const { stdin } = child;
        if (stdin.destroyed || stdin.writableEnded || !stdin.writable)
          throw new Error('login process is not accepting input');
        // The callback fires on flush or on the asynchronous EPIPE after the CLI stopped reading.
        return new Promise<void>((resolve, reject) =>
          stdin.write(`${input}\n`, (err) => (err ? reject(err) : resolve())),
        );
      },
      kill: () => terminateChild(child, 2_000),
      exited: new Promise<number | null>((resolve) => {
        child.once('error', () => resolve(null));
        child.once('close', (code) => resolve(code));
      }),
    };
  }
}

// ---------------------------------------------------------------------------
// Account persistence
// ---------------------------------------------------------------------------

export interface AccountFilter {
  hostId?: string;
  harness?: ClaudexorHarness;
  ownerGithubUserId?: string;
}

export interface AccountPatch {
  enabled?: boolean;
  quotaState?: ManagedOAuthQuotaState;
  /** `null` clears the stored reset; `undefined` leaves it untouched. */
  resetsAt?: string | null;
}

export type NewAccount = Omit<ManagedOAuthAccountRecord, 'accountId'> & { accountId?: string };

/** Persistence boundary for `managed_oauth_accounts` (pre-declared in schema.ts). */
export interface ClaudexorAccountStore {
  list(filter?: AccountFilter): ManagedOAuthAccountRecord[];
  get(accountId: string): ManagedOAuthAccountRecord | null;
  findByProfile(
    hostId: string,
    harness: ClaudexorHarness,
    profileId: string,
  ): ManagedOAuthAccountRecord | null;
  /**
   * Insert a new owned profile, or re-enable an existing one owned by the SAME
   * contributor. Ownership is never reassigned at persistence time.
   */
  upsert(account: NewAccount): ManagedOAuthAccountRecord;
  update(
    accountId: string,
    patch: AccountPatch,
    updatedAt: string,
  ): ManagedOAuthAccountRecord | null;
  delete(accountId: string): boolean;
}

interface AccountRow {
  account_id: string;
  host_id: string;
  harness: string;
  profile_id: string;
  owner_github_user_id: string;
  owner_github_login: string;
  enabled: number;
  quota_state: string;
  resets_at: string | null;
  created_at: string;
  updated_at: string;
}

function storedQuotaState(value: string): ManagedOAuthQuotaState {
  return value === 'ok' ||
    value === 'soft_throttle' ||
    value === 'paused_limit' ||
    value === 'unknown'
    ? value
    : 'unknown';
}

function toAccount(row: AccountRow): ManagedOAuthAccountRecord {
  return {
    accountId: row.account_id,
    hostId: row.host_id,
    harness: row.harness as ClaudexorHarness,
    profileId: row.profile_id,
    ownerGithubUserId: row.owner_github_user_id,
    ownerGithubLogin: row.owner_github_login,
    enabled: row.enabled === 1,
    quotaState: storedQuotaState(row.quota_state),
    resetsAt: row.resets_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function matches(account: ManagedOAuthAccountRecord, filter?: AccountFilter): boolean {
  return (
    (filter?.hostId === undefined || account.hostId === filter.hostId) &&
    (filter?.harness === undefined || account.harness === filter.harness) &&
    (filter?.ownerGithubUserId === undefined ||
      account.ownerGithubUserId === filter.ownerGithubUserId)
  );
}

const ACCOUNT_COLUMNS = `account_id, host_id, harness, profile_id, owner_github_user_id,
  owner_github_login, enabled, quota_state, resets_at, created_at, updated_at`;

function sqliteAccountStore(database: Database.Database): ClaudexorAccountStore {
  const listAll = database.prepare<[], AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM managed_oauth_accounts ORDER BY created_at, account_id`,
  );
  const get = database.prepare<[string], AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM managed_oauth_accounts WHERE account_id = ?`,
  );
  const findByProfile = database.prepare<[string, string, string], AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM managed_oauth_accounts
     WHERE host_id = ? AND harness = ? AND profile_id = ?`,
  );
  const insert = database.prepare(
    `INSERT INTO managed_oauth_accounts (${ACCOUNT_COLUMNS})
     VALUES (@accountId, @hostId, @harness, @profileId, @ownerGithubUserId, @ownerGithubLogin,
             @enabled, @quotaState, @resetsAt, @createdAt, @updatedAt)`,
  );
  // Provided flags distinguish an explicit NULL reset from an omitted patch.
  const update = database.prepare(
    `UPDATE managed_oauth_accounts SET
       enabled = CASE WHEN @enabledProvided THEN @enabled ELSE enabled END,
       quota_state = CASE WHEN @quotaProvided THEN @quotaState ELSE quota_state END,
       resets_at = CASE WHEN @resetProvided THEN @resetsAt ELSE resets_at END,
       updated_at = @updatedAt
     WHERE account_id = @accountId`,
  );
  const reenable = database.prepare(
    `UPDATE managed_oauth_accounts SET enabled = 1, updated_at = @updatedAt
     WHERE account_id = @accountId AND owner_github_user_id = @ownerGithubUserId`,
  );
  const remove = database.prepare<[string]>(
    'DELETE FROM managed_oauth_accounts WHERE account_id = ?',
  );
  return {
    list(filter) {
      return listAll
        .all()
        .map(toAccount)
        .filter((account) => matches(account, filter));
    },
    get(accountId) {
      const row = get.get(accountId);
      return row ? toAccount(row) : null;
    },
    findByProfile(hostId, harness, profileId) {
      const row = findByProfile.get(hostId, harness, profileId);
      return row ? toAccount(row) : null;
    },
    upsert(account) {
      const existing = findByProfile.get(account.hostId, account.harness, account.profileId);
      if (existing) {
        // Ownership is preserved: only the recorded owner may re-enable the profile.
        if (existing.owner_github_user_id === account.ownerGithubUserId)
          reenable.run({
            accountId: existing.account_id,
            ownerGithubUserId: existing.owner_github_user_id,
            updatedAt: account.updatedAt,
          });
        return toAccount(get.get(existing.account_id) ?? existing);
      }
      const accountId = account.accountId ?? newId();
      insert.run({
        accountId,
        hostId: account.hostId,
        harness: account.harness,
        profileId: account.profileId,
        ownerGithubUserId: account.ownerGithubUserId,
        ownerGithubLogin: account.ownerGithubLogin,
        enabled: account.enabled ? 1 : 0,
        quotaState: account.quotaState,
        resetsAt: account.resetsAt,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      });
      return toAccount(get.get(accountId)!);
    },
    update(accountId, patch, updatedAt) {
      update.run({
        accountId,
        updatedAt,
        enabledProvided: patch.enabled === undefined ? 0 : 1,
        enabled: patch.enabled ? 1 : 0,
        quotaProvided: patch.quotaState === undefined ? 0 : 1,
        quotaState: patch.quotaState ?? null,
        resetProvided: patch.resetsAt === undefined ? 0 : 1,
        resetsAt: patch.resetsAt ?? null,
      });
      const row = get.get(accountId);
      return row ? toAccount(row) : null;
    },
    delete(accountId) {
      return remove.run(accountId).changes > 0;
    },
  };
}

function memoryAccountStore(): ClaudexorAccountStore {
  const rows = new Map<string, ManagedOAuthAccountRecord>();
  const store: ClaudexorAccountStore = {
    list(filter) {
      return [...rows.values()].filter((account) => matches(account, filter));
    },
    get(accountId) {
      return rows.get(accountId) ?? null;
    },
    findByProfile(hostId, harness, profileId) {
      return (
        [...rows.values()].find(
          (account) =>
            account.hostId === hostId &&
            account.harness === harness &&
            account.profileId === profileId,
        ) ?? null
      );
    },
    upsert(account) {
      const existing = store.findByProfile(account.hostId, account.harness, account.profileId);
      if (existing) {
        // Ownership is preserved: only the recorded owner may re-enable the profile.
        if (existing.ownerGithubUserId !== account.ownerGithubUserId) return existing;
        const next = { ...existing, enabled: true, updatedAt: account.updatedAt };
        rows.set(existing.accountId, next);
        return next;
      }
      const record = { ...account, accountId: account.accountId ?? newId() };
      rows.set(record.accountId, record);
      return record;
    },
    update(accountId, patch, updatedAt) {
      const current = rows.get(accountId);
      if (!current) return null;
      const next = {
        ...current,
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.quotaState === undefined ? {} : { quotaState: patch.quotaState }),
        ...(patch.resetsAt === undefined ? {} : { resetsAt: patch.resetsAt }),
        updatedAt,
      };
      rows.set(accountId, next);
      return next;
    },
    delete(accountId) {
      return rows.delete(accountId);
    },
  };
  return store;
}

/** Persistence for `managed_oauth_accounts`: SQLite when a connection is shared, in-memory otherwise. */
export function createClaudexorAccountStore(database?: Database.Database): ClaudexorAccountStore {
  return database ? sqliteAccountStore(database) : memoryAccountStore();
}

// ---------------------------------------------------------------------------
// Daemon response parsing (tolerant: supports real v6.12.0 and test wire shapes)
// ---------------------------------------------------------------------------

export interface ClaudexorAccountPoolEntry {
  harness: ClaudexorHarness;
  profileId: string;
  state: ManagedOAuthQuotaState;
  resetsAt: string | null;
  enabled: boolean | null;
}

export interface ClaudexorQuotaSnapshot {
  hostId: string;
  fetchedAt: string;
  entries: ClaudexorAccountPoolEntry[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function first(value: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (value[key] !== undefined && value[key] !== null) return value[key];
  return undefined;
}

function isoTimestamp(value: unknown): string | null {
  const date =
    typeof value === 'number' && Number.isFinite(value) && value > 0
      ? new Date(value)
      : typeof value === 'string' && ISO_TIMESTAMP.test(value)
        ? new Date(value)
        : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseQuotaState(value: unknown): ManagedOAuthQuotaState {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (/exhaust|paused|limit|blocked|cooldown|unavailable/.test(text)) return 'paused_limit';
  if (/soft|throttl|warn|degrad/.test(text)) return 'soft_throttle';
  if (/^ok$|healthy|active|available|ready/.test(text)) return 'ok';
  return 'unknown';
}

/** Normalize account-pool / quota payloads; unknown harnesses and entries without a profile are dropped. */
export function parseAccountPools(value: unknown): ClaudexorAccountPoolEntry[] {
  const root = record(value);
  const byKey = new Map<string, { entry: ClaudexorAccountPoolEntry; fresh: boolean }>();
  const put = (entry: ClaudexorAccountPoolEntry, fresh = true, preserveExisting = false) => {
    const key = `${entry.harness}\u0000${entry.profileId}`;
    const existing = byKey.get(key);
    if (existing) {
      if (preserveExisting) return;
      if (existing.fresh && !fresh) return;
    }
    byKey.set(key, {
      entry: {
        ...entry,
        enabled: entry.enabled ?? existing?.entry.enabled ?? null,
      },
      fresh: fresh || Boolean(existing?.fresh),
    });
  };

  const items = Array.isArray(value)
    ? value
    : root
      ? (first(root, ['accounts', 'pools', 'profiles', 'items', 'entries']) as unknown)
      : undefined;
  if (Array.isArray(items)) {
    for (const item of items) {
      const entry = record(item);
      if (!entry) continue;
      const nestedProfile = record(entry.profile);
      const nestedStatus = record(entry.status);
      const harness =
        first(entry, ['harness', 'harness_id', 'harnessId', 'provider', 'kind', 'type']) ??
        (nestedProfile && first(nestedProfile, ['harness', 'harness_id', 'harnessId', 'provider']));
      const rawProfile = first(entry, ['profileId', 'profile_id', 'profile', 'name', 'id']);
      const profile =
        typeof rawProfile === 'string'
          ? rawProfile
          : nestedProfile
            ? first(nestedProfile, ['profileId', 'profile_id', 'name', 'id'])
            : undefined;
      if (!isClaudexorHarness(harness) || typeof profile !== 'string' || profile === '') continue;
      const enabledRaw =
        first(entry, ['enabled', 'active']) ??
        (nestedProfile && first(nestedProfile, ['enabled', 'active']));
      const disabledRaw =
        first(entry, ['disabled']) ?? (nestedProfile && first(nestedProfile, ['disabled']));
      const rawState = nestedStatus
        ? first(nestedStatus, ['availability', 'state', 'quotaState', 'quota_state', 'status'])
        : first(entry, ['state', 'quotaState', 'quota_state', 'status', 'availability']);
      const rawResetsAt =
        first(entry, [
          'resetsAt',
          'resets_at',
          'resetAt',
          'reset_at',
          'windowResetsAt',
          'window_resets_at',
        ]) ??
        (nestedStatus && first(nestedStatus, ['resetsAt', 'resets_at', 'resetAt', 'reset_at']));
      put({
        harness,
        profileId: profile,
        state: parseQuotaState(rawState),
        resetsAt: isoTimestamp(rawResetsAt),
        enabled:
          typeof enabledRaw === 'boolean'
            ? enabledRaw
            : typeof disabledRaw === 'boolean'
              ? !disabledRaw
              : null,
      });
    }
  }

  // Real v6.12.0 `GET /v2/quota`: `{ snapshots: [{ subject, availability, freshness }] }`.
  if (Array.isArray(root?.snapshots)) {
    for (const item of root.snapshots) {
      const snap = record(item);
      if (!snap) continue;
      const subject = record(snap.subject);
      const harness = subject && first(subject, ['harness', 'harness_id', 'harnessId']);
      const profile =
        subject && first(subject, ['subject_id', 'subjectId', 'profile_id', 'profileId', 'id']);
      if (!isClaudexorHarness(harness) || typeof profile !== 'string' || profile === '') continue;
      const availability = record(snap.availability);
      const state = parseQuotaState(availability && first(availability, ['state', 'status']));
      const resetsAt = isoTimestamp(
        availability &&
          first(availability, ['resetsAt', 'resets_at', 'cooldownUntil', 'cooldown_until']),
      );
      const fresh = snap.freshness !== 'stale';
      put(
        {
          harness,
          profileId: profile,
          state,
          resetsAt: state === 'ok' ? null : resetsAt,
          enabled: null,
        },
        fresh,
      );
    }
  }

  // Real v6.12.0 `GET /v2/account-pools`: `{ accountPools: [{ harness_id, next_up: { kind: 'profile', profileId } }] }`.
  if (Array.isArray(root?.accountPools)) {
    for (const item of root.accountPools) {
      const pool = record(item);
      if (!pool) continue;
      const harness = first(pool, ['harness', 'harness_id', 'harnessId']);
      const nextUp = record(pool.next_up ?? pool.nextUp);
      const profile =
        nextUp?.kind === 'profile' ? first(nextUp, ['profileId', 'profile_id', 'id']) : undefined;
      if (!isClaudexorHarness(harness) || typeof profile !== 'string' || profile === '') continue;
      put(
        {
          harness,
          profileId: profile,
          state: 'ok',
          resetsAt: null,
          enabled: true,
        },
        true,
        true,
      );
    }
  }

  return [...byKey.values()].map(({ entry }) => entry);
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ClaudexorRuntimeOptions {
  /** Exact reviewed release closure; `sha256` is the digest of the configured artifact. */
  pin: ClaudexorRuntimePin;
  /** `claudexor-runtime-<version>.tar.gz`; verified then extracted into `runtimeDir`. */
  archivePath?: string;
  /** Private directory holding (or receiving) the extracted runtime. */
  runtimeDir?: string;
  /** Use an already-extracted bundle directly; `pin.sha256` must match this file. */
  bundlePath?: string;
}

export interface ClaudexorHostConfig {
  hostId: string;
  /** `spawn` launches the pinned local bundle; `attach` connects to a running loopback daemon. */
  mode: 'spawn' | 'attach';
  /** `attach`: explicit loopback origin such as `http://127.0.0.1:47321`. */
  baseUrl?: string;
  /** `spawn` (required) or `attach` (optional): private 0700 CLAUDEXOR_CONFIG_DIR. */
  configDir?: string;
  /** Optional private control-API bearer token file (`POSTBOX_CLAUDEXOR_TOKEN_FILE`). */
  tokenFile?: string;
  /** `spawn`: loopback port the daemon binds via `CLAUDEXOR_CONTROL_PORT` (default 47321). */
  port?: number;
  runtime?: ClaudexorRuntimeOptions;
  /** `spawn`: arguments after the bundle path (default `[]` for v6.12.0 daemon entrypoint). */
  daemonArgs?: string[];
  /** Node binary used for the bundle; defaults to the running interpreter. */
  nodeExecutable?: string;
  /** Injected profile CLI. Defaults to the local bundle; `attach` hosts need one to run logins. */
  cli?: ClaudexorCli;
}

export interface ClaudexorManagerOptions {
  hosts: ClaudexorHostConfig[];
  /** Host used when a caller omits `targetHostId` (default: the first host). */
  defaultHostId?: string;
  /** Same connection as SqliteStore for `managed_oauth_accounts`; in-memory when omitted. */
  database?: Database.Database;
  clock?: Clock;
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof fetch;
  /**
   * Receives lifecycle warnings (an unexpected daemon exit, an exhausted restart
   * budget, a failed readiness re-probe, an unclean login-job teardown). The
   * server injects its structured logger (Principle V) and the runner CLI a
   * stderr sink; the logger is deliberately not imported here so the runner
   * client bundle can carry this module without `pino`. Defaults to a JSON
   * line on stderr, so a warning is never dropped silently.
   */
  warn?: ClaudexorWarn;
  probeTimeoutMs?: number;
  probeIntervalMs?: number;
  killGraceMs?: number;
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  maxRestarts?: number;
  /** Uptime after which the restart budget is considered earned back (default 60s). */
  restartStableMs?: number;
  loginJobTtlMs?: number;
  /** Grace after a successful handshake before the spawned child must still be alive. */
  settleMs?: number;
  /** Bound on the best-effort `profiles remove` after an abandoned login (default 15s). */
  rollbackTimeoutMs?: number;
}

/** Lifecycle warning sink: one structured event plus a short message. */
export type ClaudexorWarn = (event: Record<string, unknown>, message: string) => void;

/** Default sink: one JSON line on stderr, so a warning is never dropped silently. */
function stderrWarn(event: Record<string, unknown>, message: string): void {
  process.stderr.write(`${JSON.stringify({ level: 'warn', ...event, msg: message })}\n`);
}

export interface LoginJobInput {
  harness: ClaudexorHarness;
  profileId: string;
  ownerGithubUserId: string;
  ownerGithubLogin: string;
  targetHostId?: string;
}

export interface LoginCallbackInput {
  callbackUrl?: string;
  code?: string;
}

export interface InstalledRuntime {
  bundlePath: string;
  bundleSha256: string;
}

interface Sidecar {
  pin: ClaudexorRuntimePin;
  bundlePath: string;
  bundleSha256: string;
}

interface DaemonState {
  host: ClaudexorHostConfig;
  child: ChildProcess | null;
  baseUrl: string | null;
  ready: boolean;
  stopping: boolean;
  restarts: number;
  restartTimer: NodeJS.Timeout | null;
  stableTimer: NodeJS.Timeout | null;
  starting: Promise<string> | null;
  lastError: string | null;
}

interface LoginJobState {
  record: OAuthLoginJob;
  ownerGithubLogin: string;
  process: LoginProcess | null;
  timer: NodeJS.Timeout | null;
  /** Aborts the `profiles add` stage; the login child is killed explicitly. */
  controller: AbortController;
  surfaced: Promise<void>;
  markSurfaced: () => void;
}

/**
 * Ref'd by design: callers await flows that contain these pauses (probe
 * retries, startup settle), so the loop must stay alive until they resolve.
 * Purely background timers use their own unref'd `setTimeout`.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(error: unknown): string {
  if (error instanceof PostboxError) return redactSnippet(error.message);
  return error instanceof Error ? redactSnippet(error.message) : 'claudexor operation failed';
}

/** Default daemon arguments; `claudexord.bundle.cjs` enters daemon mode with 0 args and `CLAUDEXOR_CONTROL_PORT`. */
function defaultDaemonArgs(): string[] {
  return [];
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class ClaudexorManager {
  private readonly hosts = new Map<string, ClaudexorHostConfig>();
  private readonly defaultHostId: string | undefined;
  private readonly store: ClaudexorAccountStore;
  private readonly clock: Clock;
  private readonly fetchImpl: typeof fetch;
  private readonly customFetch: boolean;
  private readonly probeTimeoutMs: number;
  private readonly probeIntervalMs: number;
  private readonly killGraceMs: number;
  private readonly restartBaseDelayMs: number;
  private readonly restartMaxDelayMs: number;
  private readonly maxRestarts: number;
  private readonly restartStableMs: number;
  private readonly loginJobTtlMs: number;
  private readonly settleMs: number;
  private readonly rollbackTimeoutMs: number;
  private readonly warn: ClaudexorWarn;
  private readonly states = new Map<string, DaemonState>();
  private readonly installed = new Map<string, InstalledRuntime>();
  private readonly clis = new Map<string, ClaudexorCli>();
  private readonly jobs = new Map<string, LoginJobState>();
  /** `(host, harness, profile)` keys with a login job in flight. */
  private readonly pendingLogins = new Set<string>();

  constructor(options: ClaudexorManagerOptions) {
    for (const host of options.hosts) {
      if (!HOST_ID.test(host.hostId))
        throw new PostboxError('BAD_REQUEST', 'invalid claudexor host id');
      if (this.hosts.has(host.hostId))
        throw new PostboxError('BAD_REQUEST', 'duplicate claudexor host');
      if (host.mode === 'spawn' && host.configDir === undefined)
        throw new PostboxError('BAD_REQUEST', 'spawn hosts require a config directory');
      if (host.mode === 'attach' && host.baseUrl === undefined)
        throw new PostboxError('BAD_REQUEST', 'attach hosts require a daemon url');
      const attachUrl = host.mode === 'attach' ? loopbackBaseUrl(host.baseUrl ?? '') : null;
      this.hosts.set(host.hostId, host);
      this.states.set(host.hostId, {
        host,
        child: null,
        baseUrl: attachUrl,
        ready: false,
        stopping: false,
        restarts: 0,
        restartTimer: null,
        stableTimer: null,
        starting: null,
        lastError: null,
      });
    }
    this.defaultHostId = options.defaultHostId ?? options.hosts[0]?.hostId;
    this.store = createClaudexorAccountStore(options.database);
    this.clock = options.clock ?? systemClock;
    this.fetchImpl = options.fetch ?? fetch;
    this.customFetch = options.fetch !== undefined;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 15_000;
    this.probeIntervalMs = options.probeIntervalMs ?? 200;
    this.killGraceMs = options.killGraceMs ?? 2_000;
    this.restartBaseDelayMs = options.restartBaseDelayMs ?? 500;
    this.restartMaxDelayMs = options.restartMaxDelayMs ?? 30_000;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.restartStableMs = options.restartStableMs ?? 60_000;
    this.loginJobTtlMs = options.loginJobTtlMs ?? OAUTH_LOGIN_JOB_TTL_MS;
    this.settleMs = options.settleMs ?? 300;
    this.rollbackTimeoutMs = options.rollbackTimeoutMs ?? ROLLBACK_TIMEOUT_MS;
    this.warn = options.warn ?? stderrWarn;
  }

  // ----- hosts ---------------------------------------------------------------

  private host(hostId?: string): ClaudexorHostConfig {
    const id = hostId ?? this.defaultHostId;
    const host = id !== undefined ? this.hosts.get(id) : undefined;
    if (!host) throw new PostboxError('NOT_FOUND', 'unknown claudexor host');
    return host;
  }

  private state(hostId?: string): DaemonState {
    return this.states.get(this.host(hostId).hostId)!;
  }

  listHosts(): Array<{ hostId: string; mode: 'spawn' | 'attach'; ready: boolean }> {
    return [...this.states.values()].map((state) => ({
      hostId: state.host.hostId,
      mode: state.host.mode,
      ready: this.isReady(state.host.hostId),
    }));
  }

  /** Secret-free lifecycle diagnostics for readiness reporting and troubleshooting. */
  hostStatus(hostId?: string): {
    hostId: string;
    mode: 'spawn' | 'attach';
    ready: boolean;
    restarts: number;
    lastError: string | null;
  } {
    const state = this.state(hostId);
    return {
      hostId: state.host.hostId,
      mode: state.host.mode,
      ready: this.isReady(state.host.hostId),
      restarts: state.restarts,
      lastError: state.lastError,
    };
  }

  /** Resolve the control-API bearer token for `hostId` (never logged or serialized). */
  bearerToken(hostId?: string): string | null {
    const state = this.state(hostId);
    return resolveClaudexorBearerToken({
      tokenFile: state.host.tokenFile,
      configDir: state.host.configDir,
      baseUrl: state.baseUrl,
      allowDefaultHome: !this.customFetch,
    });
  }

  // ----- runtime verification & installation ----------------------------------

  /**
   * Resolve the pinned closure to a verified bundle path plus the trusted digest
   * it must match on every launch. The full pin is validated against the strict
   * contract before any installation path is constructed or removed.
   */
  installRuntime(hostId?: string): InstalledRuntime {
    const host = this.host(hostId);
    const cached = this.installed.get(host.hostId);
    if (cached) return cached;
    const runtime = host.runtime;
    if (!runtime) throw runtimeFailure('is not configured');
    const pin = runtime.pin;
    if (!conforms(claudexorPinSchema, pin)) throw runtimeFailure('pin is malformed');

    if (runtime.bundlePath) {
      const bundlePath = canonicalFile(runtime.bundlePath);
      assertDigest(sha256File(bundlePath), pin.sha256);
      return this.cache(host.hostId, { bundlePath, bundleSha256: pin.sha256 });
    }

    if (runtime.archivePath) {
      assertDigest(sha256File(runtime.archivePath), pin.sha256);
      const runtimeDir = ensurePrivateDir(
        runtime.runtimeDir ?? join(host.configDir ?? dirname(runtime.archivePath), 'runtime'),
      );
      const sidecar = this.readSidecar(join(runtimeDir, SIDECAR_NAME), pin);
      if (sidecar) {
        const bundlePath = canonicalFile(sidecar.bundlePath);
        if (!isContained(runtimeDir, bundlePath))
          throw runtimeFailure('escaped its runtime directory');
        assertDigest(sha256File(bundlePath), sidecar.bundleSha256);
        return this.cache(host.hostId, { bundlePath, bundleSha256: sidecar.bundleSha256 });
      }
      // The contract guarantees a plain semver string, so the segment is path-safe.
      const extractDir = join(runtimeDir, `v${pin.version}`);
      this.clearInstallDir(runtimeDir, extractDir);
      ensurePrivateDir(extractDir);
      this.extractArchive(runtime.archivePath, extractDir);
      const bundlePath = canonicalFile(this.findBundle(extractDir));
      const bundleSha256 = sha256File(bundlePath);
      writeFileSync(
        join(runtimeDir, SIDECAR_NAME),
        JSON.stringify({ pin, bundlePath, bundleSha256 } satisfies Sidecar),
        { mode: 0o600, flag: 'w' },
      );
      chmodSync(join(runtimeDir, SIDECAR_NAME), 0o600);
      return this.cache(host.hostId, { bundlePath, bundleSha256 });
    }

    if (runtime.runtimeDir) {
      const sidecar = this.readSidecar(
        join(ensurePrivateDir(runtime.runtimeDir), SIDECAR_NAME),
        pin,
      );
      if (!sidecar) throw runtimeFailure('has not been installed for this pin');
      const bundlePath = canonicalFile(sidecar.bundlePath);
      if (!isContained(runtime.runtimeDir, bundlePath))
        throw runtimeFailure('escaped its runtime directory');
      assertDigest(sha256File(bundlePath), sidecar.bundleSha256);
      return this.cache(host.hostId, { bundlePath, bundleSha256: sidecar.bundleSha256 });
    }
    throw runtimeFailure('artifact is not configured');
  }

  /** Re-verify the on-disk executable against the trusted digest immediately before a launch. */
  private verifiedBundle(hostId: string): InstalledRuntime {
    const installed = this.installRuntime(hostId);
    assertDigest(sha256File(installed.bundlePath), installed.bundleSha256);
    return installed;
  }

  private cache(hostId: string, installed: InstalledRuntime): InstalledRuntime {
    this.installed.set(hostId, installed);
    return installed;
  }

  /** Only remove a canonical directory that is strictly inside the private runtime dir. */
  private clearInstallDir(runtimeDir: string, extractDir: string): void {
    if (!isContained(runtimeDir, extractDir)) throw runtimeFailure('install path escaped');
    if (!existsSync(extractDir)) return;
    const entry = lstatSync(extractDir);
    if (!entry.isDirectory() || realpathSync(extractDir) !== extractDir)
      throw runtimeFailure('refusing to remove an unsafe install path');
    rmSync(extractDir, { recursive: true, force: true });
  }

  /** A private (0600) install record whose full pin must equal the configured pin. */
  private readSidecar(path: string, pin: ClaudexorRuntimePin): Sidecar | null {
    let entry;
    try {
      entry = lstatSync(path);
    } catch {
      return null;
    }
    if (!entry.isFile() || entry.nlink !== 1 || (entry.mode & 0o077) !== 0)
      throw runtimeFailure('install record is not a private file');
    const value = record(JSON.parse(readPrivateBytes(path, 4096).toString('utf8')));
    const recorded = record(value?.pin);
    if (
      !recorded ||
      !conforms(claudexorPinSchema, recorded) ||
      typeof value?.bundlePath !== 'string' ||
      typeof value.bundleSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.bundleSha256)
    )
      throw runtimeFailure('install record is malformed');
    if (
      recorded.version !== pin.version ||
      recorded.buildSha !== pin.buildSha ||
      recorded.sha256 !== pin.sha256
    )
      throw runtimeFailure('install record does not match the configured pin');
    return {
      pin: {
        version: recorded.version as string,
        buildSha: recorded.buildSha as string,
        sha256: recorded.sha256 as string,
      },
      bundlePath: value.bundlePath,
      bundleSha256: value.bundleSha256,
    };
  }

  /** Locate the daemon bundle inside a freshly extracted, hash-verified closure. */
  private findBundle(root: string, depth = 0): string {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(root, entry.name);
      if (entry.isDirectory() && depth < 3) {
        const nested = this.findBundle(path, depth + 1);
        if (nested) return nested;
      } else if (entry.isFile() && entry.name === BUNDLE_NAME) return path;
    }
    return '';
  }

  private extractArchive(archive: string, destination: string): void {
    const result = spawnSync(
      'tar',
      ['-xzf', archive, '-C', destination, '--no-same-owner', '--no-same-permissions'],
      { cwd: destination, env: { PATH: process.env.PATH ?? '' }, stdio: 'ignore' },
    );
    if (result.error || result.status !== 0) throw runtimeFailure('archive could not be extracted');
  }

  // ----- daemon lifecycle ------------------------------------------------------

  /** True only after `/v2/handshake` succeeded for a live (or attached) daemon. */
  isReady(hostId?: string): boolean {
    const state = this.state(hostId);
    return state.ready && (state.host.mode === 'attach' || this.alive(state));
  }

  /** Loopback base URL of a ready daemon, or null. */
  baseUrl(hostId?: string): string | null {
    return this.isReady(hostId) ? this.state(hostId).baseUrl : null;
  }

  /**
   * Resolve the loopback base URL, starting the daemon if needed. An explicit
   * call also re-arms the restart budget once the daemon is up again.
   */
  ensureRunning(hostId?: string): Promise<string> {
    return this.supervise(this.state(hostId), false);
  }

  /** Run `launch` as the single startup/recovery flow for a host. */
  private async supervise(state: DaemonState, recovery: boolean): Promise<string> {
    if (state.starting) return state.starting;
    state.starting = this.launch(state, recovery);
    try {
      return await state.starting;
    } finally {
      state.starting = null;
    }
  }

  private async launch(state: DaemonState, recovery: boolean): Promise<string> {
    if (state.host.mode === 'attach') {
      try {
        await this.probe(state);
      } catch (error) {
        state.ready = false;
        throw error;
      }
      state.ready = true;
      state.lastError = null;
      return state.baseUrl!;
    }
    if (this.alive(state) && state.baseUrl) {
      try {
        await this.handshake(state, state.baseUrl);
        state.ready = true;
        state.lastError = null;
        this.armStableReset(state);
        return state.baseUrl;
      } catch {
        state.ready = false;
        this.warn(
          { hostId: state.host.hostId },
          'claudexord failed a readiness re-probe; restarting',
        );
        await this.terminate(state);
      }
    }
    // Only an explicit caller re-arms the budget; background recovery keeps counting.
    if (!recovery) state.restarts = 0;
    return this.start(state);
  }

  private alive(state: DaemonState): boolean {
    return state.child !== null && state.child.exitCode === null && state.child.signalCode === null;
  }

  private async start(state: DaemonState): Promise<string> {
    // The executable is re-hashed against the trusted digest right before launch.
    const installed = this.verifiedBundle(state.host.hostId);
    const configDir = ensurePrivateDir(state.host.configDir!);
    const port = state.host.port ?? DEFAULT_PORT;
    const baseUrl = `http://127.0.0.1:${port}`;
    state.stopping = false;
    const child = spawn(
      state.host.nodeExecutable ?? process.execPath,
      [installed.bundlePath, ...(state.host.daemonArgs ?? defaultDaemonArgs())],
      {
        cwd: dirname(installed.bundlePath),
        env: scrubbedEnv(configDir, { CLAUDEXOR_CONTROL_PORT: String(port) }),
        shell: false,
        detached: !windows,
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    state.child = child;
    state.baseUrl = baseUrl;
    child.once('error', () => this.onExit(state, child, null, null));
    child.once('exit', (code, signal) => this.onExit(state, child, code, signal));
    try {
      await this.probe(state);
      // Close the port-squatter race: another process may answer the handshake on
      // our port while our own child is still failing to bind (EADDRINUSE).
      await sleep(this.settleMs);
      if (!this.alive(state)) throw runtimeFailure('daemon exited during startup');
    } catch (error) {
      await this.terminate(state);
      state.lastError = describe(error);
      throw error instanceof PostboxError
        ? error
        : new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexord failed to start');
    }
    state.ready = true;
    state.lastError = null;
    this.armStableReset(state);
    return baseUrl;
  }

  /** Restart budget is earned back only by stable operation, never by mere readiness. */
  private armStableReset(state: DaemonState): void {
    if (state.stableTimer) clearTimeout(state.stableTimer);
    state.stableTimer = setTimeout(() => {
      state.stableTimer = null;
      state.restarts = 0;
    }, this.restartStableMs);
    state.stableTimer.unref();
  }

  private clearTimers(state: DaemonState): void {
    for (const timer of [state.restartTimer, state.stableTimer]) if (timer) clearTimeout(timer);
    state.restartTimer = null;
    state.stableTimer = null;
  }

  /** Unexpected exit: bounded, increasing backoff unless a flow already owns recovery. */
  private onExit(
    state: DaemonState,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (state.child !== child) return;
    state.child = null;
    state.ready = false;
    if (state.stableTimer) {
      clearTimeout(state.stableTimer);
      state.stableTimer = null;
    }
    if (state.stopping || state.starting !== null) return;
    this.warn({ hostId: state.host.hostId, code, signal }, 'claudexord exited unexpectedly');
    this.scheduleRestart(state);
  }

  private scheduleRestart(state: DaemonState): void {
    if (state.stopping || state.starting !== null || state.restartTimer) return;
    if (state.restarts >= this.maxRestarts) {
      state.lastError = 'claudexord restart budget exhausted';
      this.warn({ hostId: state.host.hostId }, 'claudexord restart budget exhausted');
      return;
    }
    const delay = Math.min(this.restartBaseDelayMs * 2 ** state.restarts, this.restartMaxDelayMs);
    state.restarts++;
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      void this.recover(state);
    }, delay);
    state.restartTimer.unref();
  }

  /** Background recovery: keeps counting toward the budget and chains further attempts on failure. */
  private async recover(state: DaemonState): Promise<void> {
    if (state.starting) return;
    state.starting = this.launch(state, true);
    let failed = false;
    try {
      await state.starting;
    } catch {
      failed = true;
    } finally {
      // Release ownership before scheduling so the guard in scheduleRestart sees an idle flow.
      state.starting = null;
    }
    if (failed) this.scheduleRestart(state);
  }

  /** SIGTERM then SIGKILL after the grace period; clears pending restarts. */
  async stop(hostId?: string): Promise<void> {
    await this.terminate(this.state(hostId));
  }

  /** Stop every daemon and cancel every in-flight (non-terminal) login job. */
  async stopAll(): Promise<void> {
    const active = [...this.jobs.values()].filter((job) => !TERMINAL.has(job.record.status));
    await Promise.all(
      active.map((job) => this.finishJob(job, 'cancelled', 'coordinator is stopping')),
    );
    await Promise.all([...this.states.values()].map((state) => this.terminate(state)));
  }

  private async terminate(state: DaemonState): Promise<void> {
    state.stopping = true;
    state.ready = false;
    this.clearTimers(state);
    const child = state.child;
    state.child = null;
    if (child) await terminateChild(child, this.killGraceMs);
    state.stopping = false;
  }

  // ----- handshake & daemon HTTP -------------------------------------------------

  private daemonHeaders(state: DaemonState, baseUrl: string): Record<string, string> {
    const token = resolveClaudexorBearerToken({
      tokenFile: state.host.tokenFile,
      configDir: state.host.configDir,
      baseUrl,
      allowDefaultHome: !this.customFetch,
    });
    return {
      'x-claudexor-protocol-major': String(CLAUDEXOR_PROTOCOL_MAJOR),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private async probe(state: DaemonState): Promise<void> {
    if (!state.baseUrl)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexord has no base url');
    await this.handshake(state, state.baseUrl);
  }

  private async handshake(state: DaemonState, baseUrl: string): Promise<void> {
    const deadline = Date.now() + this.probeTimeoutMs;
    let lastError: unknown = new Error('handshake timed out');
    while (Date.now() < deadline) {
      if (state.host.mode === 'spawn' && !this.alive(state))
        throw new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexord exited before becoming ready');
      try {
        await this.handshakeOnce(state, baseUrl);
        return;
      } catch (error) {
        state.ready = false;
        lastError = error;
      }
      await sleep(this.probeIntervalMs);
    }
    throw new PostboxError(
      'EXTERNAL_UNAVAILABLE',
      `claudexord handshake failed: ${describe(lastError)}`,
    );
  }

  /** A pinned host must present a JSON handshake whose version and build match the pin. */
  private async handshakeOnce(state: DaemonState, baseUrl: string): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}/v2/handshake`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...this.daemonHeaders(state, baseUrl),
        },
        body: JSON.stringify({ protocolMajor: CLAUDEXOR_PROTOCOL_MAJOR, client: 'postbox' }),
        signal: AbortSignal.timeout(Math.max(this.probeIntervalMs * 10, 1_000)),
      });
    } catch {
      throw new Error('unreachable');
    }
    if (!response.ok) throw new Error(`handshake returned ${response.status}`);
    const value = record(await response.json().catch(() => undefined));
    if (value?.compatible === false)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexord protocol version incompatible');
    const pin = state.host.runtime?.pin;
    if (!pin) return;
    const engine = record(value?.engine);
    const version = typeof engine?.version === 'string' ? engine.version : value?.version;
    const buildSha =
      typeof engine?.sha === 'string'
        ? engine.sha
        : typeof engine?.buildSha === 'string'
          ? engine.buildSha
          : typeof value?.buildSha === 'string'
            ? value.buildSha
            : value?.sha;
    if (!value || typeof version !== 'string' || typeof buildSha !== 'string')
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        'claudexord handshake did not identify the pinned runtime',
      );
    if (version !== pin.version || buildSha !== pin.buildSha)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexord version drift detected');
  }

  private async daemonGet(state: DaemonState, path: string): Promise<unknown> {
    const baseUrl = await this.ensureRunning(state.host.hostId);
    try {
      const response = await this.fetchImpl(`${baseUrl}${path}`, {
        headers: this.daemonHeaders(state, baseUrl),
        signal: AbortSignal.timeout(Math.max(this.probeIntervalMs * 10, 1_000)),
      });
      if (!response.ok) throw new Error(`${path} returned ${response.status}`);
      return await response.json();
    } catch {
      state.ready = false;
      throw new PostboxError('EXTERNAL_UNAVAILABLE', `claudexord request failed: ${path}`);
    }
  }

  // ----- quota & pool inspection -----------------------------------------------

  /** `GET /v2/account-pools`, normalized and synchronized into `managed_oauth_accounts`. */
  async getAccountPools(hostId?: string): Promise<ClaudexorAccountPoolEntry[]> {
    const state = this.state(hostId);
    const entries = parseAccountPools(await this.daemonGet(state, '/v2/account-pools'));
    this.syncAccounts(state.host.hostId, entries);
    return entries;
  }

  /** `GET /v2/quota`, normalized and synchronized into `managed_oauth_accounts`. */
  async getQuota(hostId?: string): Promise<ClaudexorQuotaSnapshot> {
    const state = this.state(hostId);
    const entries = parseAccountPools(await this.daemonGet(state, '/v2/quota'));
    this.syncAccounts(state.host.hostId, entries);
    return { hostId: state.host.hostId, fetchedAt: this.clock.now().toISOString(), entries };
  }

  /**
   * Refresh one host, or every configured host, without publishing a partial
   * refresh. Quota entries take precedence over the same account-pool profile;
   * every response is fetched and normalized before any account is updated.
   */
  async refreshAccounts(hostId?: string): Promise<ClaudexorQuotaSnapshot[]> {
    const states = hostId === undefined ? [...this.states.values()] : [this.state(hostId)];
    const snapshots: ClaudexorQuotaSnapshot[] = [];
    for (const state of states) {
      const pools = parseAccountPools(await this.daemonGet(state, '/v2/account-pools'));
      const quota = parseAccountPools(await this.daemonGet(state, '/v2/quota'));
      const entries = new Map<string, ClaudexorAccountPoolEntry>();
      for (const entry of [...pools, ...quota]) {
        const key = this.profileKey(state.host.hostId, entry.harness, entry.profileId);
        const previous = entries.get(key);
        entries.set(key, {
          ...entry,
          enabled: entry.enabled ?? previous?.enabled ?? null,
        });
      }
      snapshots.push({
        hostId: state.host.hostId,
        fetchedAt: this.clock.now().toISOString(),
        entries: [...entries.values()],
      });
    }
    for (const snapshot of snapshots) this.syncAccounts(snapshot.hostId, snapshot.entries);
    return snapshots;
  }

  private syncAccounts(hostId: string, entries: ClaudexorAccountPoolEntry[]): void {
    const now = this.clock.now().toISOString();
    for (const entry of entries) {
      const existing = this.store.findByProfile(hostId, entry.harness, entry.profileId);
      if (
        existing &&
        (existing.quotaState !== entry.state || isoTimestamp(existing.resetsAt) !== entry.resetsAt)
      )
        this.store.update(
          existing.accountId,
          { quotaState: entry.state, resetsAt: entry.resetsAt },
          now,
        );
    }
  }

  /** Aggregate, secret-free per-harness health for the operator Portal view. */
  poolHealth(harness?: ClaudexorHarness): OAuthHarnessPoolHealth[] {
    const now = this.clock.now();
    const byHarness = new Map<ClaudexorHarness, ManagedOAuthAccountRecord[]>();
    for (const account of this.store.list({ harness })) {
      const bucket = byHarness.get(account.harness) ?? [];
      bucket.push(account);
      byHarness.set(account.harness, bucket);
    }
    return [...byHarness.entries()].map(([name, accounts]) => {
      const paused = accounts.filter(
        (account) => account.enabled && account.quotaState === 'paused_limit' && account.resetsAt,
      );
      const resets = paused
        .map((account) => new Date(account.resetsAt!).getTime())
        .filter((time) => Number.isFinite(time) && time >= now.getTime());
      return {
        harness: name,
        enabledAccounts: accounts.filter((account) => account.enabled).length,
        pausedLimitAccounts: paused.length,
        earliestResetsAt: resets.length ? new Date(Math.min(...resets)).toISOString() : null,
      };
    });
  }

  // ----- accounts ------------------------------------------------------------

  listAccounts(filter?: AccountFilter): ManagedOAuthAccountRecord[] {
    return this.store.list(filter);
  }

  getAccount(accountId: string): ManagedOAuthAccountRecord | null {
    return this.store.get(accountId);
  }

  private requireAccount(accountId: string): ManagedOAuthAccountRecord {
    const account = this.store.get(accountId);
    if (!account) throw new PostboxError('NOT_FOUND', 'unknown claudexor account');
    return account;
  }

  /** Resolve the CLI for a host, re-verifying the local bundle before it is used. */
  private cliFor(host: ClaudexorHostConfig): ClaudexorCli | null {
    if (host.cli) return host.cli;
    if (!host.runtime) return null;
    this.verifiedBundle(host.hostId);
    const cached = this.clis.get(host.hostId);
    if (cached) return cached;
    const cli = new BundleCli(
      this.installed.get(host.hostId)!.bundlePath,
      host.nodeExecutable ?? process.execPath,
    );
    this.clis.set(host.hostId, cli);
    return cli;
  }

  /**
   * Enable or disable a profile. The daemon pool is changed first and the row
   * only follows on confirmed success; without a reachable CLI the request fails
   * closed so Postbox never disagrees with what the daemon actually rotates.
   */
  async setAccountEnabled(accountId: string, enabled: boolean): Promise<ManagedOAuthAccountRecord> {
    const account = this.requireAccount(accountId);
    const host = this.host(account.hostId);
    const cli = this.cliFor(host);
    if (!cli)
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        'claudexor cli unavailable; refusing to change account state',
      );
    const result = await cli.exec(
      ['profiles', enabled ? 'enable' : 'disable', account.harness, account.profileId],
      { hostId: host.hostId, configDir: host.configDir ?? null },
    );
    if (result.code !== 0)
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        `claudexor profiles ${enabled ? 'enable' : 'disable'} failed`,
      );
    const updated = this.store.update(accountId, { enabled }, this.clock.now().toISOString());
    if (!updated) throw new PostboxError('NOT_FOUND', 'unknown claudexor account');
    return updated;
  }

  /**
   * Remove a profile. The `managed_oauth_accounts` row is deleted only after
   * Claudexor confirms a successful cleanup (exit 0); anything else keeps the
   * row so deletion is never partial (055 US3 scenario 3).
   */
  async removeAccount(accountId: string): Promise<void> {
    const account = this.requireAccount(accountId);
    const host = this.host(account.hostId);
    const cli = this.cliFor(host);
    if (!cli)
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        'claudexor cli unavailable; refusing partial deletion',
      );
    const result = await cli.exec(['profiles', 'remove', account.harness, account.profileId], {
      hostId: host.hostId,
      configDir: host.configDir ?? null,
    });
    if (result.code !== 0)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'claudexor refused profile removal');
    this.store.delete(accountId);
  }

  // ----- Portal-driven OAuth login jobs -----------------------------------------

  private profileKey(hostId: string, harness: ClaudexorHarness, profileId: string): string {
    return `${hostId}\u0000${harness}\u0000${profileId}`;
  }

  /**
   * Start a server-managed `profiles add` + `profiles login` job. Ownership is
   * checked and the profile reserved before any CLI operation; competing logins
   * for the same profile are serialized. Resolves as soon as an auth URL / code
   * is surfaced (or after a short bounded wait); poll `getLoginJob` for the end.
   */
  async startLoginJob(input: LoginJobInput): Promise<OAuthLoginJob> {
    if (!isClaudexorHarness(input.harness))
      throw new PostboxError('BAD_REQUEST', 'invalid claudexor harness');
    if (typeof input.profileId !== 'string' || !PROFILE_ID.test(input.profileId))
      throw new PostboxError('BAD_REQUEST', 'invalid claudexor profile id');
    if (typeof input.ownerGithubUserId !== 'string' || input.ownerGithubUserId === '')
      throw new PostboxError('BAD_REQUEST', 'owner is required');
    const host = this.host(input.targetHostId);
    const existing = this.store.findByProfile(host.hostId, input.harness, input.profileId);
    if (existing && existing.ownerGithubUserId !== input.ownerGithubUserId)
      throw new PostboxError('FORBIDDEN', 'claudexor profile belongs to another contributor');
    const key = this.profileKey(host.hostId, input.harness, input.profileId);
    if (this.pendingLogins.has(key))
      throw new PostboxError('CONFLICT', 'a login job for this profile is already in progress');
    this.pendingLogins.add(key);

    const now = this.clock.now();
    let markSurfaced!: () => void;
    const surfaced = new Promise<void>((resolve) => {
      markSurfaced = resolve;
    });
    const job: LoginJobState = {
      record: {
        jobId: newId(),
        hostId: host.hostId,
        harness: input.harness,
        profileId: input.profileId,
        ownerGithubUserId: input.ownerGithubUserId,
        status: 'starting',
        authUrl: null,
        userCode: null,
        expectsCallbackPaste: false,
        errorMessage: null,
        expiresAt: new Date(now.getTime() + this.loginJobTtlMs).toISOString(),
      },
      ownerGithubLogin: input.ownerGithubLogin,
      process: null,
      timer: null,
      controller: new AbortController(),
      surfaced,
      markSurfaced,
    };
    this.jobs.set(job.record.jobId, job);
    job.timer = setTimeout(() => {
      job.timer = null;
      void this.cancelLoginJob(job.record.jobId, 'login job expired').catch((error: unknown) => {
        // The job is already terminal; a child that outlived SIGKILL is logged, never hidden.
        this.warn(
          { jobId: job.record.jobId, reason: describe(error) },
          'expired claudexor login job did not clean up its child process',
        );
      });
    }, this.loginJobTtlMs);
    job.timer.unref();
    void this.runLoginJob(job, key);
    await Promise.race([job.surfaced, sleep(MAX_LOGIN_SURFACE_MS)]);
    return this.snapshot(job);
  }

  getLoginJob(jobId: string): OAuthLoginJob {
    return this.snapshot(this.job(jobId));
  }

  /**
   * Hand the pasted callback URL or one-time code to the waiting login process.
   * The job advances to `verifying` only once the write actually flushed; a
   * closed or broken stdin is a `CONFLICT` instead of a silently lost callback.
   */
  async submitLoginCallback(jobId: string, payload: LoginCallbackInput): Promise<OAuthLoginJob> {
    const job = this.job(jobId);
    if (job.record.status !== 'awaiting_user')
      throw new PostboxError('CONFLICT', 'login job is not awaiting a callback');
    const input = payload.callbackUrl ?? payload.code;
    if (typeof input !== 'string' || input === '' || input.length > 8192)
      throw new PostboxError('BAD_REQUEST', 'invalid oauth callback');
    const process = job.process;
    if (!process) throw new PostboxError('CONFLICT', 'login process is not running');
    if (TERMINAL.has(job.record.status)) return this.snapshot(job);
    try {
      await process.send(input);
    } catch {
      throw new PostboxError('CONFLICT', 'login process is not accepting input');
    }
    // The job may have been cancelled while the write was in flight.
    if (job.record.status === 'awaiting_user') job.record.status = 'verifying';
    return this.snapshot(job);
  }

  /** Idempotent cancel: kills both stages with escalation and frees the reservation. */
  async cancelLoginJob(jobId: string, reason: string | null = null): Promise<OAuthLoginJob> {
    const job = this.job(jobId);
    if (!TERMINAL.has(job.record.status)) await this.finishJob(job, 'cancelled', reason);
    return this.snapshot(job);
  }

  private job(jobId: string): LoginJobState {
    const job = this.jobs.get(jobId);
    if (!job) throw new PostboxError('NOT_FOUND', 'unknown login job');
    return job;
  }

  private snapshot(job: LoginJobState): OAuthLoginJob {
    return { ...job.record };
  }

  /** Mark terminal first (so the worker flow stops), then tear down both stages. */
  private async finishJob(
    job: LoginJobState,
    status: 'cancelled',
    errorMessage: string | null,
  ): Promise<void> {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    job.record.status = status;
    job.record.errorMessage = errorMessage;
    job.markSurfaced();
    job.controller.abort();
    const process = job.process;
    job.process = null;
    if (process) await process.kill();
  }

  /** Keep only allowlisted display fields; raw CLI output is never stored. */
  private onLoginLine(job: LoginJobState, rawLine: string): void {
    const { record } = job;
    const display =
      rawLine.length <= MAX_OUTPUT_TAIL * 2
        ? parseLoginLine(rawLine)
        : { authUrl: null, userCode: null };
    if (!record.authUrl && display.authUrl) record.authUrl = display.authUrl;
    record.userCode ??= display.userCode;
    if (!record.expectsCallbackPaste)
      record.expectsCallbackPaste =
        /\bpaste\b|callback url|redirected to/i.test(rawLine) ||
        /redirect_uri=https?%3A%2F%2F(?:localhost|127%2E0%2E0%2E1)/i.test(record.authUrl ?? '');
    if (record.authUrl || record.userCode) job.markSurfaced();
  }

  /** Finished jobs are retained for polling, bounded to the most recent ones. */
  private trimJobs(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (TERMINAL.has(job.record.status)) this.jobs.delete(id);
    }
  }

  private async runLoginJob(job: LoginJobState, key: string): Promise<void> {
    const { record } = job;
    const signal = job.controller.signal;
    let created = false;
    try {
      const state = this.state(record.hostId);
      await this.ensureRunning(record.hostId);
      if (TERMINAL.has(record.status)) return;
      const cli = this.cliFor(state.host);
      if (!cli) throw new LoginFailure('claudexor_unavailable');
      const context = { hostId: record.hostId, configDir: state.host.configDir ?? null };
      const add = await cli.exec(
        ['profiles', 'add', record.harness, record.profileId],
        context,
        signal,
      );
      if (TERMINAL.has(record.status)) return;
      if (add.code === 0) created = true;
      else if (/\bexist/i.test(`${add.stderr} ${add.stdout}`)) {
        // Already present in Claudexor: only a profile Postbox owns may be re-logged-in.
        const owned = this.store.findByProfile(record.hostId, record.harness, record.profileId);
        if (!owned || owned.ownerGithubUserId !== record.ownerGithubUserId)
          throw new LoginFailure('profile_unmanaged');
      } else throw new LoginFailure('profiles_add_failed');

      const child = cli.login(
        ['profiles', 'login', record.harness, record.profileId],
        context,
        (line) => this.onLoginLine(job, line),
      );
      job.process = child;
      record.status = 'awaiting_user';
      // Surfacing waits for the first display line (or the bounded cap) so the
      // Portal normally receives the auth URL / code in the initial response.
      const code = await child.exited;
      job.process = null;
      if (TERMINAL.has(record.status)) return;
      if (code !== 0) throw new LoginFailure('login_failed');
      const now = this.clock.now().toISOString();
      this.store.upsert({
        hostId: record.hostId,
        harness: record.harness,
        profileId: record.profileId,
        ownerGithubUserId: record.ownerGithubUserId,
        ownerGithubLogin: job.ownerGithubLogin,
        enabled: true,
        quotaState: 'unknown',
        resetsAt: null,
        createdAt: now,
        updatedAt: now,
      });
      record.status = 'completed';
    } catch (error) {
      if (!TERMINAL.has(record.status)) {
        record.status = 'failed';
        record.errorMessage = error instanceof LoginFailure ? error.code : 'claudexor_unavailable';
      }
    } finally {
      // Never leave a half-onboarded profile behind when we added it in this job.
      if (created && record.status !== 'completed') await this.rollbackProfile(record);
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      job.controller.abort();
      this.pendingLogins.delete(key);
      job.markSurfaced();
      this.trimJobs();
    }
  }

  /** Best-effort, time-bounded `profiles remove` of a profile this job created but did not finish onboarding. */
  private async rollbackProfile(record: OAuthLoginJob): Promise<void> {
    try {
      const host = this.host(record.hostId);
      const cli = this.cliFor(host);
      if (cli)
        await cli.exec(
          ['profiles', 'remove', record.harness, record.profileId],
          { hostId: host.hostId, configDir: host.configDir ?? null },
          // Bounded so a hung CLI can never keep the profile locked forever.
          AbortSignal.timeout(this.rollbackTimeoutMs),
        );
    } catch {
      // Rollback is best effort; the fixed failure code is already recorded.
    }
  }
}
