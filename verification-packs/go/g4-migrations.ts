import { execFileSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  validateApprovedProfileManifest,
  type ApprovedProfileManifest,
  type NormalizedProfileInputValue,
  type ProfileExpectedEvidence,
  type ProfileNetworkMode,
  type ProfileResourceBounds,
} from '../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { PostboxError } from '../../src/domain/errors';
import type { VerificationCheckInput } from '../../src/domain/shared';
import {
  aggregateVerificationObservations,
  type VerificationOutcome,
  type VerificationReason,
} from '../../src/domain/verification';
import {
  buildGoExecutionEnv,
  snapshotModuleSourceDigests,
  verifySourceImmutable,
  withDisposableScratch,
  type GoScratchFs,
} from './go-exec';
import {
  buildGoProfileManifest,
  buildGoVerificationResult,
  computeGoModuleDigests,
  resolveApprovedGoModuleRoot,
} from './policy';
import type {
  GoCaseCounts,
  GoEvidencePayload,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationResultBundle,
  ResolvedGoModuleWorkspace,
} from './types';

export const DEFAULT_GO_G4_CHECK_ID = 'go.g4-migration-profile';
export const DEFAULT_GO_G4_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G4_PROBE_REF = 'go-g4-probe';
export const DEFAULT_GO_G4_EXECUTOR_REF = 'go-g4-exec';
export const DEFAULT_GO_G4_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';
export const DEFAULT_POSTGRES_VERSION = '17.6';
export const GO_G4_REAL_SMOKE_ENV = 'POSTBOX_GO_PACK_REAL_SMOKE';

const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 5_000;
const DISCOVERY_MAX_BUFFER_BYTES = 32 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const MIGRATION_FILE_EXT_PATTERN = /\.(?:sql|psql|ddl|dml)$/i;
const MIGRATION_DIR_NAMES: ReadonlySet<string> = new Set([
  'migrations',
  'migration',
  'sql',
  'schema',
  'schemas',
]);
const PG_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?$/;
const PG_VERSION_EXACT_PATTERN = /^(\d+\.\d+(?:\.\d+)?)$/;
const PG_VERSION_BANNER_PATTERN =
  /^(?:postgres(?:ql)?)\s+\(PostgreSQL\)\s+(\d+\.\d+(?:\.\d+)?)(?:\s+\(([^()\r\n]*)\))?$/i;
const PG_VERSION_TOKEN_GLOBAL = /\d+\.\d+(?:\.\d+)?/g;
const ALLOWED_REPORT_REASONS: ReadonlySet<string> = new Set([
  'assertion_failed',
  'build_or_validation_failed',
  'contract_or_output_mismatch',
]);
const SAFE_ADAPTER_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const FORBIDDEN_SOCKET_PATTERN =
  /(?:docker\.sock|podman|containerd\.sock|crio\.sock|^\/var\/run\/docker|^\/run\/docker|^\/run\/podman)/i;

const RESERVED_FIXTURE_VERSION_KEYS: ReadonlySet<string> = new Set([
  'postgresql',
  'shardId',
  'migrationAdapterRef',
  'g4ObservationDigest',
]);

const DEFAULT_GO_G4_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 30_000,
  memoryMb: 2_048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_GO_G4_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g4_migration_profile',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

export type GoMigrationDiagnosticCode =
  | 'ok'
  | 'sandbox_denied'
  | 'scratch_inside_checkout'
  | 'scratch_unavailable'
  | 'postgres_unavailable'
  | 'fixture_start_failed'
  | 'postgres_version_mismatch'
  | 'fixture_not_ready'
  | 'migration_failed'
  | 'migration_validation_failed'
  | 'migration_count_mismatch'
  | 'migration_inventory_mismatch'
  | 'missing_validation_report'
  | 'source_mutated'
  | 'output_truncated'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'unknown_exit_status'
  | 'cleanup_failed';

export type EphemeralPostgresEndpoint =
  | { readonly kind: 'tcp'; readonly host: string; readonly port: number }
  | { readonly kind: 'unix_socket'; readonly socketDir: string; readonly port?: number };

export interface EphemeralPostgresFixtureHandle {
  readonly fixtureId: string;
  readonly endpoint: EphemeralPostgresEndpoint;
  readonly dsn: string;
  readonly detectedVersion?: string;
  readonly ready?: boolean;
}

export interface EphemeralPostgresFixtureStartResult {
  readonly status: 'started' | 'unavailable';
  readonly handle?: EphemeralPostgresFixtureHandle;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
  readonly errorCode?: string;
  readonly diagnostic?: string;
}

export interface EphemeralPostgresFixtureProbeResult {
  readonly version: string;
  readonly ready: boolean;
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
  readonly diagnostic?: string;
}

export interface EphemeralPostgresFixtureTeardownResult {
  readonly cleanedUp: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
  readonly diagnostic?: string;
}

export interface EphemeralPostgresFixtureAdapter {
  readonly adapterRef: string;
  start(ctx: {
    readonly scratchDir: string;
    readonly postgresVersion: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<EphemeralPostgresFixtureStartResult>;
  probeReadiness(
    handle: EphemeralPostgresFixtureHandle,
    ctx: {
      readonly scratchDir: string;
      readonly postgresVersion: string;
      readonly env: Readonly<Record<string, string>>;
      readonly timeoutMs: number;
      readonly maxOutputBytes: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<EphemeralPostgresFixtureProbeResult>;
  teardown(
    handle: EphemeralPostgresFixtureHandle,
    ctx: {
      readonly scratchDir: string;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<EphemeralPostgresFixtureTeardownResult>;
}

export interface MigrationShardValidationReport {
  readonly valid: boolean;
  readonly expectedCount: number;
  readonly appliedCount: number;
  readonly expectedInventory?: readonly string[];
  readonly appliedInventory?: readonly string[];
  readonly failedMigration?: string;
  readonly errorCode?: string;
  readonly reason?:
    'assertion_failed' | 'build_or_validation_failed' | 'contract_or_output_mismatch';
}

export interface MigrationShardRunResult {
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly timedOut: boolean;
  readonly reaped: boolean;
  readonly outputTruncated: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly validation?: MigrationShardValidationReport;
  readonly spawnErrorCode?: string;
}

export interface MigrationShardRunnerAdapter {
  readonly adapterRef: string;
  runShard(ctx: {
    readonly shardId: string;
    readonly dsn: string;
    readonly endpoint: EphemeralPostgresEndpoint;
    readonly cwd: string;
    readonly scratchDir: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
    readonly expectedMigrationCount?: number;
    readonly signal?: AbortSignal;
  }): Promise<MigrationShardRunResult>;
}

export interface GoMigrationProfileConfig {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network: ProfileNetworkMode;
  readonly postgresVersion: string;
  readonly shardId: string;
  readonly migrationAdapterRef: string;
  readonly expectedMigrationCount?: number;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly toolchain: GoToolchainConfig;
  readonly moduleDigests?: GoModuleDigests;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoMigrationConfig {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly repoRoot: string;
  readonly checkoutRoots: readonly string[];
  readonly scratchBaseDir: string;
  readonly postgresVersion: string;
  readonly shardId: string;
  readonly migrationAdapterRef: string;
  readonly expectedMigrationCount?: number;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly toolchain: GoToolchainConfig;
  readonly moduleDigests?: GoModuleDigests;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly inheritedPath?: string;
}

export interface GoMigrationRunOptions {
  readonly fixtureAdapter: EphemeralPostgresFixtureAdapter;
  readonly migrationRunner: MigrationShardRunnerAdapter;
  readonly manifest?: ApprovedProfileManifest;
  readonly manifestDigest?: string;
  readonly scratchFs?: GoScratchFs;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export interface GoMigrationCheckResult {
  readonly fixtureVersion: string;
  readonly shardId: string;
  readonly detectedPostgresVersion?: string;
  readonly expectedMigrationCount?: number;
  readonly appliedMigrationCount?: number;
  readonly fixtureCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
  readonly cleanupFailed: boolean;
  readonly sourceImmutable: boolean;
  readonly observationDigest: string;
  readonly diagnosticCode: GoMigrationDiagnosticCode;
  readonly overall: GoVerificationResultBundle;
}

export interface RealPostgres176Prerequisites {
  readonly available: boolean;
  readonly missing: readonly string[];
  readonly detectedVersion?: string;
  readonly postgresPath?: string;
  readonly initdbPath?: string;
  readonly pgIsReadyPath?: string;
  readonly reason?: string;
}

interface ObservationEntry {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoMigrationDiagnosticCode;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (typeof item === 'object' && item !== null) {
      const sorted: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        if (entry !== undefined) {
          sorted[key] = normalize(entry);
        }
      }
      return sorted;
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sortStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function tryRealpathWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const resolved = realpathSync(current);
      return missing.length === 0 ? resolved : join(resolved, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return abs;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

function assertSafePostgresVersion(raw: string): string {
  if (typeof raw !== 'string' || !PG_VERSION_PATTERN.test(raw)) {
    throw new PostboxError('INVALID_BODY', `postgresVersion must match X.Y or X.Y.Z: ${raw}`);
  }
  return raw;
}

function assertSafeAdapterRef(raw: string, label: string): string {
  if (typeof raw !== 'string' || !SAFE_ADAPTER_REF_PATTERN.test(raw)) {
    throw new PostboxError(
      'INVALID_BODY',
      `${label} must be a trusted safe identifier without shell metacharacters or paths`,
    );
  }
  return raw;
}

function assertFixtureVersions(
  fixtureVersions: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  if (!fixtureVersions) return {};
  for (const reserved of RESERVED_FIXTURE_VERSION_KEYS) {
    if (Object.hasOwn(fixtureVersions, reserved)) {
      throw new PostboxError(
        'INVALID_BODY',
        `fixtureVersions must not override reserved key ${reserved}`,
      );
    }
  }
  return fixtureVersions;
}

function extractPostgresVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.includes('\n') || trimmed.includes('\r')) {
    return undefined;
  }
  const exact = PG_VERSION_EXACT_PATTERN.exec(trimmed);
  if (exact) {
    return exact[1];
  }
  const banner = PG_VERSION_BANNER_PATTERN.exec(trimmed);
  if (!banner) {
    return undefined;
  }
  const version = banner[1]!;
  const paren = banner[2];
  if (paren !== undefined) {
    const extraVersions = paren.match(PG_VERSION_TOKEN_GLOBAL) ?? [];
    for (const token of extraVersions) {
      if (token !== version) {
        return undefined;
      }
    }
  }
  return version;
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Validate that an ephemeral PostgreSQL endpoint and DSN target only an isolated
 * loopback address or a Unix socket strictly inside the disposable scratch directory.
 * Rejects host container sockets, external/production DSNs, and parent traversals.
 */
const FORBIDDEN_DSN_PARAMS: ReadonlySet<string> = new Set(['service', 'servicefile', 'passfile']);
const UNIQUE_ROUTING_PARAMS: ReadonlySet<string> = new Set([
  'host',
  'hostaddr',
  'port',
  'service',
  'servicefile',
  'passfile',
]);
const CANONICAL_PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

function normalizeLoopbackHost(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === '[::1]') return '::1';
  return lower;
}

function parseStrictPort(raw: string): number | undefined {
  if (!CANONICAL_PORT_PATTERN.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

function parseRawQueryEntries(rawSearch: string): Array<[string, string]> | undefined {
  if (rawSearch === '' || rawSearch === '?') return [];
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const entries: Array<[string, string]> = [];
  for (const part of query.split('&')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawVal = eq === -1 ? '' : part.slice(eq + 1);
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      return undefined;
    }
    entries.push([key, val]);
  }
  return entries;
}

/**
 * Validate that an ephemeral PostgreSQL endpoint and DSN target the EXACT same
 * isolated loopback address/port or canonical Unix socket directory strictly
 * inside the disposable scratch directory. Rejects host container sockets,
 * external/production DSNs, duplicate/conflicting routing parameters,
 * service/passfile overrides, multi-host DSNs, and parent traversals.
 */
export function validateEphemeralPostgresEndpoint(
  endpoint: EphemeralPostgresEndpoint,
  dsn: string,
  scratchDir: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (typeof dsn !== 'string' || dsn.trim() === '' || CONTROL_CHARS.test(dsn)) {
    return { ok: false, reason: 'DSN must be a non-empty control-free string' };
  }
  if (FORBIDDEN_SOCKET_PATTERN.test(dsn)) {
    return { ok: false, reason: 'DSN references a forbidden host container socket' };
  }
  if (typeof scratchDir !== 'string' || !isAbsolute(scratchDir) || CONTROL_CHARS.test(scratchDir)) {
    return { ok: false, reason: 'scratchDir must be a valid absolute path' };
  }
  const canonicalScratch = tryRealpathWithExistingAncestor(scratchDir);
  let canonicalSocket: string | undefined;

  if (endpoint.kind === 'tcp') {
    if (
      typeof endpoint.host !== 'string' ||
      CONTROL_CHARS.test(endpoint.host) ||
      !isLoopbackHost(endpoint.host)
    ) {
      return {
        ok: false,
        reason: 'TCP endpoint must use a loopback host (127.0.0.1/::1/localhost)',
      };
    }
    if (
      typeof endpoint.port !== 'number' ||
      !Number.isInteger(endpoint.port) ||
      endpoint.port < 1 ||
      endpoint.port > 65535
    ) {
      return { ok: false, reason: 'TCP endpoint port must be an integer between 1 and 65535' };
    }
  } else if (endpoint.kind === 'unix_socket') {
    const rawDir = endpoint.socketDir;
    if (
      typeof rawDir !== 'string' ||
      rawDir.trim() === '' ||
      !isAbsolute(rawDir) ||
      CONTROL_CHARS.test(rawDir) ||
      rawDir.replace(/\\/g, '/').split('/').includes('..')
    ) {
      return { ok: false, reason: 'unix_socket socketDir must be a clean absolute path' };
    }
    if (FORBIDDEN_SOCKET_PATTERN.test(rawDir)) {
      return { ok: false, reason: 'unix_socket references a forbidden host container socket' };
    }
    canonicalSocket = tryRealpathWithExistingAncestor(rawDir);
    if (!isPathInside(canonicalScratch, canonicalSocket)) {
      return {
        ok: false,
        reason: 'unix_socket directory must reside inside disposable scratchDir',
      };
    }
    if (
      endpoint.port !== undefined &&
      (typeof endpoint.port !== 'number' ||
        !Number.isInteger(endpoint.port) ||
        endpoint.port < 1 ||
        endpoint.port > 65535)
    ) {
      return { ok: false, reason: 'unix_socket port must be an integer between 1 and 65535' };
    }
  } else {
    return { ok: false, reason: 'unsupported PostgreSQL endpoint kind' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(dsn);
  } catch {
    return { ok: false, reason: 'DSN is not a valid URL' };
  }
  if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') {
    return { ok: false, reason: 'DSN protocol must be postgres: or postgresql:' };
  }
  if (parsedUrl.hash !== '') {
    return { ok: false, reason: 'DSN must not contain a fragment' };
  }
  if (parsedUrl.hostname.includes(',')) {
    return { ok: false, reason: 'multi-host DSNs are forbidden' };
  }

  const rawParams = parseRawQueryEntries(parsedUrl.search);
  if (rawParams === undefined) {
    return { ok: false, reason: 'DSN query parameters are malformed' };
  }
  const seenRouting = new Set<string>();
  const routingValues = new Map<string, string>();
  for (const [rawKey, value] of rawParams) {
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_DSN_PARAMS.has(key)) {
      return { ok: false, reason: `DSN parameter "${key}" is forbidden` };
    }
    if (UNIQUE_ROUTING_PARAMS.has(key)) {
      if (seenRouting.has(key)) {
        return { ok: false, reason: `DSN contains duplicate routing parameter "${key}"` };
      }
      if (value.includes(',') || value.trim() === '') {
        return { ok: false, reason: `DSN parameter "${key}" must be a single non-empty value` };
      }
      seenRouting.add(key);
      routingValues.set(key, value);
    }
  }

  const hostParam = routingValues.get('host');
  const hostAddrParam = routingValues.get('hostaddr');
  const portParam = routingValues.get('port');

  const urlPort = parsedUrl.port !== '' ? parseStrictPort(parsedUrl.port) : undefined;
  if (parsedUrl.port !== '' && urlPort === undefined) {
    return { ok: false, reason: 'DSN URL port is invalid' };
  }
  const queryPort = portParam !== undefined ? parseStrictPort(portParam) : undefined;
  if (portParam !== undefined && queryPort === undefined) {
    return { ok: false, reason: 'DSN port query parameter is invalid' };
  }
  if (urlPort !== undefined && queryPort !== undefined && urlPort !== queryPort) {
    return { ok: false, reason: 'DSN URL port conflicts with port query parameter' };
  }
  const effectivePort = queryPort ?? urlPort;

  if (hostParam !== undefined && FORBIDDEN_SOCKET_PATTERN.test(hostParam)) {
    return { ok: false, reason: 'DSN host parameter references a forbidden container socket' };
  }

  if (endpoint.kind === 'tcp') {
    const expectedHost = normalizeLoopbackHost(endpoint.host);
    if (parsedUrl.hostname !== '') {
      if (!isLoopbackHost(parsedUrl.hostname)) {
        return { ok: false, reason: 'DSN hostname must be loopback' };
      }
      if (normalizeLoopbackHost(parsedUrl.hostname) !== expectedHost) {
        return { ok: false, reason: 'DSN hostname does not match ephemeral TCP endpoint host' };
      }
    }
    if (hostParam !== undefined) {
      if (isAbsolute(hostParam) || !isLoopbackHost(hostParam)) {
        return { ok: false, reason: 'DSN host parameter must match ephemeral TCP endpoint host' };
      }
      if (normalizeLoopbackHost(hostParam) !== expectedHost) {
        return {
          ok: false,
          reason: 'DSN host parameter does not match ephemeral TCP endpoint host',
        };
      }
    }
    if (hostAddrParam !== undefined) {
      if (!isLoopbackHost(hostAddrParam)) {
        return { ok: false, reason: 'DSN hostaddr parameter must be loopback' };
      }
      if (normalizeLoopbackHost(hostAddrParam) !== expectedHost) {
        return {
          ok: false,
          reason: 'DSN hostaddr parameter does not match ephemeral TCP endpoint host',
        };
      }
    }
    if (parsedUrl.hostname === '' && hostParam === undefined && hostAddrParam === undefined) {
      return { ok: false, reason: 'TCP DSN must explicitly specify the ephemeral endpoint host' };
    }
    if (effectivePort === undefined || effectivePort !== endpoint.port) {
      return { ok: false, reason: 'DSN port does not match ephemeral TCP endpoint port' };
    }
    return { ok: true };
  }

  // unix_socket endpoint: DSN must route strictly to the exact canonical socket directory.
  if (parsedUrl.hostname !== '') {
    return { ok: false, reason: 'unix_socket DSN must not specify a TCP hostname' };
  }
  if (hostAddrParam !== undefined) {
    return { ok: false, reason: 'unix_socket DSN must not specify hostaddr' };
  }
  if (hostParam === undefined || !isAbsolute(hostParam)) {
    return {
      ok: false,
      reason: 'unix_socket DSN must specify the exact absolute socket host parameter',
    };
  }
  if (hostParam.replace(/\\/g, '/').split('/').includes('..')) {
    return { ok: false, reason: 'DSN socket host parameter must not contain parent traversals' };
  }
  const canonicalHostPath = tryRealpathWithExistingAncestor(hostParam);
  if (!isPathInside(canonicalScratch, canonicalHostPath) || canonicalHostPath !== canonicalSocket) {
    return {
      ok: false,
      reason: 'DSN socket host parameter does not match the exact ephemeral scratch socketDir',
    };
  }
  if (endpoint.port !== undefined && effectivePort !== endpoint.port) {
    return { ok: false, reason: 'DSN port does not match ephemeral unix_socket endpoint port' };
  }
  return { ok: true };
}

function buildScrubbedFixtureEnv(
  scratchDir: string,
  inheritedPath?: string,
): Readonly<Record<string, string>> {
  const homeDir = join(scratchDir, 'home');
  const tmpDir = join(scratchDir, 'tmp');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const safePath =
    typeof inheritedPath === 'string' &&
    inheritedPath.trim() !== '' &&
    !CONTROL_CHARS.test(inheritedPath)
      ? inheritedPath
      : '/usr/bin:/bin';

  return Object.freeze({
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: homeDir,
    TMPDIR: tmpDir,
    PATH: safePath,
    PGCONNECT_TIMEOUT: '5',
  });
}

function buildMigrationShardEnv(params: {
  readonly scratchDir: string;
  readonly config: GoMigrationConfig;
  readonly canonicalRepoRoot: string;
  readonly effectiveCheckoutRoots: readonly string[];
  readonly resolvedModule: ResolvedGoModuleWorkspace;
  readonly endpoint: EphemeralPostgresEndpoint;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): Readonly<Record<string, string>> {
  const safePath =
    typeof params.config.inheritedPath === 'string' &&
    params.config.inheritedPath.trim() !== '' &&
    !CONTROL_CHARS.test(params.config.inheritedPath)
      ? params.config.inheritedPath
      : typeof params.baseEnv?.PATH === 'string' &&
          params.baseEnv.PATH.trim() !== '' &&
          !CONTROL_CHARS.test(params.baseEnv.PATH)
        ? params.baseEnv.PATH
        : '/usr/bin:/bin';

  const cacheBaseEnv: Record<string, string | undefined> = { PATH: safePath };
  const xdgCandidate = params.baseEnv?.XDG_CACHE_HOME ?? process.env.XDG_CACHE_HOME;
  if (typeof xdgCandidate === 'string' && xdgCandidate.trim() !== '') {
    cacheBaseEnv.XDG_CACHE_HOME = xdgCandidate;
  }
  const homeCandidate = params.baseEnv?.HOME ?? process.env.HOME;
  if (typeof homeCandidate === 'string' && homeCandidate.trim() !== '') {
    cacheBaseEnv.HOME = homeCandidate;
  }

  const goEnv = buildGoExecutionEnv(
    {
      workspaceMode: params.resolvedModule.workspaceMode,
      ...(params.resolvedModule.workspaceFile !== undefined
        ? { workspaceFile: params.resolvedModule.workspaceFile }
        : {}),
      ...(params.config.moduleConfig.approvedWorkspaceFiles !== undefined
        ? { approvedWorkspaceFiles: params.config.moduleConfig.approvedWorkspaceFiles }
        : {}),
      repoRoot: params.canonicalRepoRoot,
      checkoutRoots: params.effectiveCheckoutRoots,
      cgoRequired: params.config.toolchain.cgoRequired,
      goos: params.config.toolchain.goos,
      goarch: params.config.toolchain.goarch,
      inheritedPath: safePath,
      cachePolicy: params.config.toolchain.cachePolicy,
      baseEnv: cacheBaseEnv,
    },
    params.scratchDir,
  );

  const env: Record<string, string> = {
    ...goEnv,
    PGCONNECT_TIMEOUT: '5',
  };
  if (params.endpoint.kind === 'tcp') {
    env.PGHOST = params.endpoint.host;
    env.PGPORT = String(params.endpoint.port);
  } else {
    env.PGHOST = params.endpoint.socketDir;
    if (params.endpoint.port !== undefined) {
      env.PGPORT = String(params.endpoint.port);
    }
  }
  return Object.freeze(env);
}

interface BoundedSettlement<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly timedOut: boolean;
  readonly error?: unknown;
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return (
    !Object.hasOwn(value, '__proto__') &&
    !Object.hasOwn(value, 'constructor') &&
    !Object.hasOwn(value, 'prototype')
  );
}

function isValidExitCode(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value));
}

function isOptionalExitCode(value: unknown): value is number | null | undefined {
  return value === undefined || isValidExitCode(value);
}

function isOptionalSignal(value: unknown): value is string | null | undefined {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
  );
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim() !== '');
}

function isSafeFixtureId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    !CONTROL_CHARS.test(value) &&
    SAFE_ADAPTER_REF_PATTERN.test(value)
  );
}

function hasSafeFixtureTeardownIdentity(value: unknown): value is EphemeralPostgresFixtureHandle {
  return isPlainRecordObject(value) && isSafeFixtureId(value.fixtureId);
}

function isFixtureHandleLike(value: unknown): value is EphemeralPostgresFixtureHandle {
  return (
    hasSafeFixtureTeardownIdentity(value) &&
    typeof value.dsn === 'string' &&
    isPlainRecordObject(value.endpoint)
  );
}

async function runBoundedPromise<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  options?: { readonly onLateValue?: (value: T) => void },
): Promise<BoundedSettlement<T>> {
  const effectiveTimeout = Math.max(1, Math.floor(timeoutMs));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const startedAt = performance.now();

  const work = Promise.resolve().then(() => fn(controller.signal));
  // Ensure abandoned promises after timeout never emit unhandledRejection.
  work.catch(() => undefined);

  const timeoutPromise = new Promise<BoundedSettlement<T>>((resolvePromise) => {
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        controller.abort();
        resolvePromise({ ok: false, timedOut: true });
      }
    }, effectiveTimeout);
  });

  const workPromise = work.then(
    (value): BoundedSettlement<T> => {
      const elapsedMs = performance.now() - startedAt;
      if (settled) {
        try {
          options?.onLateValue?.(value);
        } catch {
          // Best-effort late cleanup callback must not throw unhandled rejections.
        }
        return { ok: false, value, timedOut: true };
      }
      if (elapsedMs > effectiveTimeout) {
        settled = true;
        controller.abort();
        return { ok: false, value, timedOut: true };
      }
      settled = true;
      return { ok: true, value, timedOut: false };
    },
    (error): BoundedSettlement<T> => {
      const elapsedMs = performance.now() - startedAt;
      if (settled || elapsedMs > effectiveTimeout) {
        settled = true;
        controller.abort();
        return { ok: false, timedOut: true, error };
      }
      settled = true;
      return { ok: false, timedOut: false, error };
    },
  );

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function normalizeInventoryList(raw: readonly string[] | undefined): {
  readonly ok: boolean;
  readonly sorted: string[];
} {
  if (raw === undefined) return { ok: true, sorted: [] };
  if (!Array.isArray(raw)) return { ok: false, sorted: [] };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '' || CONTROL_CHARS.test(item)) {
      return { ok: false, sorted: [] };
    }
    if (seen.has(item)) {
      return { ok: false, sorted: [] };
    }
    seen.add(item);
    out.push(item);
  }
  return { ok: true, sorted: sortStrings(out) };
}

function canonicalizeRepoRoot(repoRoot: string): string {
  if (
    typeof repoRoot !== 'string' ||
    repoRoot.trim() === '' ||
    !isAbsolute(repoRoot) ||
    CONTROL_CHARS.test(repoRoot) ||
    repoRoot.replace(/\\/g, '/').split('/').includes('..')
  ) {
    throw new PostboxError('INVALID_BODY', 'repoRoot must be a valid absolute path');
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(repoRoot);
  } catch {
    throw new PostboxError('FORBIDDEN', 'repoRoot is missing or inaccessible');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new PostboxError('FORBIDDEN', 'repoRoot must be a real non-symlink directory');
  }
  try {
    return realpathSync(repoRoot);
  } catch {
    throw new PostboxError('FORBIDDEN', 'repoRoot cannot be canonicalized');
  }
}

function buildEffectiveCheckoutRoots(
  canonicalRepoRoot: string,
  configuredRoots: readonly string[],
): readonly string[] {
  if (!Array.isArray(configuredRoots) || configuredRoots.length === 0) {
    throw new PostboxError('INVALID_BODY', 'checkoutRoots must be a non-empty array');
  }
  const resolved: string[] = [];
  for (const entry of configuredRoots) {
    if (
      typeof entry !== 'string' ||
      entry.trim() === '' ||
      !isAbsolute(entry) ||
      CONTROL_CHARS.test(entry) ||
      entry.replace(/\\/g, '/').split('/').includes('..')
    ) {
      throw new PostboxError('INVALID_BODY', 'checkoutRoots entries must be valid absolute paths');
    }
    resolved.push(resolve(entry));
  }
  resolved.push(canonicalRepoRoot);
  return [...new Set(resolved)];
}

function isScratchExcludedFromCheckouts(
  scratchBaseDir: string,
  effectiveCheckoutRoots: readonly string[],
): boolean {
  if (
    typeof scratchBaseDir !== 'string' ||
    scratchBaseDir.trim() === '' ||
    !isAbsolute(scratchBaseDir) ||
    CONTROL_CHARS.test(scratchBaseDir) ||
    scratchBaseDir.replace(/\\/g, '/').split('/').includes('..')
  ) {
    return false;
  }
  const absScratch = resolve(scratchBaseDir);
  const canonicalScratch = tryRealpathWithExistingAncestor(absScratch);
  for (const root of effectiveCheckoutRoots) {
    const absRoot = resolve(root);
    const canonicalRoot = tryRealpathWithExistingAncestor(absRoot);
    if (
      isPathInside(absRoot, absScratch) ||
      isPathInside(absScratch, absRoot) ||
      isPathInside(canonicalRoot, canonicalScratch) ||
      isPathInside(canonicalScratch, canonicalRoot)
    ) {
      return false;
    }
  }
  return true;
}

function sha256BufferHex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function readRegularFileDigestNoFollow(canonicalRepoRoot: string, absPath: string): string {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(absPath);
  } catch {
    throw new PostboxError('FORBIDDEN', 'migration source file is missing or inaccessible');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PostboxError('FORBIDDEN', 'migration source file must be a regular file');
  }
  let fd: number;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new PostboxError('FORBIDDEN', 'migration source file cannot be opened safely');
  }
  try {
    const opened = fstatSync(fd);
    const resolved = realpathSync(absPath);
    if (
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      !opened.isFile() ||
      !isPathInside(canonicalRepoRoot, resolved)
    ) {
      throw new PostboxError('FORBIDDEN', 'migration source file escaped repository root');
    }
    if (opened.size > MAX_MODULE_FILE_BYTES) {
      throw new PostboxError('FORBIDDEN', 'migration source file exceeds allowed byte limit');
    }
    const content = readFileSync(fd);
    if (content.length > MAX_MODULE_FILE_BYTES) {
      throw new PostboxError('FORBIDDEN', 'migration source file exceeds allowed byte limit');
    }
    return sha256BufferHex(content);
  } finally {
    closeSync(fd);
  }
}

function collectMigrationSourceDigests(
  canonicalRepoRoot: string,
  canonicalModuleRoot: string,
  currentDir: string,
  inMigrationDir: boolean,
  out: Record<string, string>,
): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name === '.git' && entry.isDirectory()) {
      continue;
    }
    const fullPath = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      if (
        inMigrationDir ||
        MIGRATION_DIR_NAMES.has(entry.name.toLowerCase()) ||
        MIGRATION_FILE_EXT_PATTERN.test(entry.name)
      ) {
        throw new PostboxError('FORBIDDEN', 'migration source file must not be a symlink');
      }
      continue;
    }
    if (entry.isDirectory()) {
      const nextInMigrationDir =
        inMigrationDir || MIGRATION_DIR_NAMES.has(entry.name.toLowerCase());
      collectMigrationSourceDigests(
        canonicalRepoRoot,
        canonicalModuleRoot,
        fullPath,
        nextInMigrationDir,
        out,
      );
      continue;
    }
    if (entry.isFile() && (inMigrationDir || MIGRATION_FILE_EXT_PATTERN.test(entry.name))) {
      const relPosix = relative(canonicalModuleRoot, fullPath).split(sep).join('/');
      out[relPosix] = readRegularFileDigestNoFollow(canonicalRepoRoot, fullPath);
    }
  }
}

function snapshotMigrationSourceDigests(canonicalRepoRoot: string, moduleRoot: string): string {
  const canonicalModuleRoot = realpathSync(moduleRoot);
  if (!isPathInside(canonicalRepoRoot, canonicalModuleRoot)) {
    throw new PostboxError('FORBIDDEN', 'moduleRoot escaped repository root');
  }
  const unsorted: Record<string, string> = {};
  collectMigrationSourceDigests(
    canonicalRepoRoot,
    canonicalModuleRoot,
    canonicalModuleRoot,
    false,
    unsorted,
  );
  const sorted: Record<string, string> = {};
  for (const key of sortStrings(Object.keys(unsorted))) {
    sorted[key] = unsorted[key]!;
  }
  return sha256Hex(JSON.stringify(sorted));
}

function readRegularFileNoFollow(
  canonicalRepoRoot: string,
  absPath: string,
  optional: boolean,
): string | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(absPath);
  } catch (err) {
    if (optional && isErrno(err) && err.code === 'ENOENT') {
      return undefined;
    }
    throw new PostboxError('FORBIDDEN', 'pinned Go module file is missing or inaccessible');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new PostboxError('FORBIDDEN', 'pinned Go module file must be a regular file');
  }
  let fd: number;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new PostboxError('FORBIDDEN', 'pinned Go module file cannot be opened safely');
  }
  try {
    const opened = fstatSync(fd);
    const resolved = realpathSync(absPath);
    if (
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      !opened.isFile() ||
      !isPathInside(canonicalRepoRoot, resolved)
    ) {
      throw new PostboxError('FORBIDDEN', 'pinned Go module file escaped repository root');
    }
    if (opened.size > MAX_MODULE_FILE_BYTES) {
      throw new PostboxError('FORBIDDEN', 'pinned Go module file exceeds allowed byte limit');
    }
    const content = readFileSync(fd);
    if (content.length > MAX_MODULE_FILE_BYTES) {
      throw new PostboxError('FORBIDDEN', 'pinned Go module file exceeds allowed byte limit');
    }
    return content.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function verifyAndObserveModuleDigests(
  canonicalRepoRoot: string,
  resolvedModule: ResolvedGoModuleWorkspace,
  pinned?: GoModuleDigests,
): GoModuleDigests {
  const goMod = readRegularFileNoFollow(
    canonicalRepoRoot,
    join(canonicalRepoRoot, resolvedModule.goModPath),
    false,
  )!;
  const goSum = readRegularFileNoFollow(
    canonicalRepoRoot,
    join(canonicalRepoRoot, resolvedModule.goSumPath),
    true,
  );
  const goWork =
    resolvedModule.workspaceFile !== undefined
      ? readRegularFileNoFollow(
          canonicalRepoRoot,
          join(canonicalRepoRoot, resolvedModule.workspaceFile),
          false,
        )
      : undefined;
  const goWorkSum =
    resolvedModule.goWorkSumPath !== undefined
      ? readRegularFileNoFollow(
          canonicalRepoRoot,
          join(canonicalRepoRoot, resolvedModule.goWorkSumPath),
          true,
        )
      : undefined;

  const actual = computeGoModuleDigests({
    goMod,
    ...(goSum !== undefined ? { goSum } : {}),
    ...(goWork !== undefined ? { goWork } : {}),
    ...(goWorkSum !== undefined ? { goWorkSum } : {}),
  });

  if (pinned !== undefined) {
    const matches =
      digestsEqual(actual.goModDigest, pinned.goModDigest) &&
      actual.goSumDigest === pinned.goSumDigest &&
      actual.goWorkDigest === pinned.goWorkDigest &&
      actual.goWorkSumDigest === pinned.goWorkSumDigest &&
      actual.preparedDepsDigest === pinned.preparedDepsDigest &&
      digestsEqual(actual.combinedDigest, pinned.combinedDigest);
    if (!matches) {
      throw new PostboxError(
        'FORBIDDEN',
        'Go module or workspace files do not match pinned digests',
      );
    }
  }
  return actual;
}

function resolveEffectiveResourceBounds(config: GoMigrationConfig): ProfileResourceBounds {
  const base = config.resourceBounds ?? DEFAULT_GO_G4_RESOURCE_BOUNDS;
  if (config.timeoutMs !== undefined && config.timeoutMs > base.timeoutMs) {
    throw new PostboxError(
      'FORBIDDEN',
      'config.timeoutMs exceeds manifest resourceBounds.timeoutMs',
    );
  }
  if (config.maxOutputBytes !== undefined && config.maxOutputBytes > base.maxOutputBytes) {
    throw new PostboxError(
      'FORBIDDEN',
      'config.maxOutputBytes exceeds manifest resourceBounds.maxOutputBytes',
    );
  }
  return {
    timeoutMs: config.timeoutMs ?? base.timeoutMs,
    memoryMb: base.memoryMb,
    cpus: base.cpus,
    pidsLimit: base.pidsLimit,
    maxOutputBytes: config.maxOutputBytes ?? base.maxOutputBytes,
  };
}

function buildEvidencePayload(
  config: GoMigrationConfig,
  resolvedModule: ResolvedGoModuleWorkspace,
  moduleDigests: GoModuleDigests,
  counts: GoCaseCounts,
  toolExits: readonly GoToolExitStatus[],
  validatorExits: readonly GoToolExitStatus[],
  observationDigest: string,
): GoEvidencePayload {
  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: config.toolchain.goVersion,
    goos: config.toolchain.goos,
    goarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    buildTags: [...config.toolchain.buildTags],
    extraFlags: [...config.toolchain.extraFlags],
    moduleRoot: resolvedModule.moduleRoot,
    workspaceMode: resolvedModule.workspaceMode,
    ...(resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: resolvedModule.workspaceFile }
      : {}),
    moduleDigests,
    selectedPackages: [],
    selectedCases: [],
    fixtureVersions: {
      ...(config.fixtureVersions ?? {}),
      postgresql: config.postgresVersion,
      shardId: config.shardId,
      migrationAdapterRef: config.migrationAdapterRef,
      g4ObservationDigest: observationDigest,
    },
    counts,
    toolExits: [...toolExits],
    validatorExits: [...validatorExits],
  };
}

function aggregateObservationsWithRetention(
  observations: readonly ObservationEntry[],
  evidenceDigestHint: string,
): {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoMigrationDiagnosticCode;
  readonly isRetainedProductFailure: boolean;
} {
  if (observations.length === 0) {
    return {
      outcome: 'pass',
      reason: 'verified_pass',
      diagnosticCode: 'ok',
      isRetainedProductFailure: false,
    };
  }
  const aggregated = aggregateVerificationObservations(
    observations.map((obs) => ({
      outcome: obs.outcome,
      reason: obs.reason,
      trusted: true,
      evidenceDigest: evidenceDigestHint,
    })),
  );
  const firstProductFailure = observations.find((obs) => obs.outcome === 'assertion_failure');
  const diagnosticCode = firstProductFailure?.diagnosticCode ?? observations[0]!.diagnosticCode;
  return {
    outcome: aggregated.outcome,
    reason: aggregated.reason,
    diagnosticCode,
    isRetainedProductFailure: aggregated.isRetainedProductFailure,
  };
}

function findExecutableInDirs(name: string, searchDirs: readonly string[]): string | undefined {
  for (const dir of searchDirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch {
      // Continue searching remaining directories.
    }
  }
  return undefined;
}

function readBinaryVersion(executablePath: string): string | undefined {
  try {
    const out = execFileSync(executablePath, ['--version'], {
      encoding: 'utf8',
      timeout: DISCOVERY_TIMEOUT_MS,
      maxBuffer: DISCOVERY_MAX_BUFFER_BYTES,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return extractPostgresVersion(out);
  } catch {
    return undefined;
  }
}

/**
 * Inspect the host for an approved PostgreSQL 17.6 installation (`postgres` and
 * `initdb`, plus optional `pg_isready`) without downloading, installing, or
 * connecting to any database. Reports unmet prerequisites explicitly.
 */
export function checkRealPostgres176Prerequisites(options?: {
  readonly requiredVersion?: string;
  readonly searchDirs?: readonly string[];
}): RealPostgres176Prerequisites {
  const requiredVersion = assertSafePostgresVersion(
    options?.requiredVersion ?? DEFAULT_POSTGRES_VERSION,
  );
  const searchDirs =
    options?.searchDirs ??
    (process.env.PATH ?? '')
      .split(delimiter)
      .filter((entry) => entry.length > 0 && isAbsolute(entry));

  const postgresPath = findExecutableInDirs('postgres', searchDirs);
  const initdbPath = findExecutableInDirs('initdb', searchDirs);
  const pgIsReadyPath = findExecutableInDirs('pg_isready', searchDirs);

  const missing: string[] = [];
  if (!postgresPath) missing.push('postgres');
  if (!initdbPath) missing.push('initdb');

  if (missing.length > 0) {
    return {
      available: false,
      missing,
      ...(pgIsReadyPath !== undefined ? { pgIsReadyPath } : {}),
      ...(postgresPath !== undefined ? { postgresPath } : {}),
      ...(initdbPath !== undefined ? { initdbPath } : {}),
      reason: `missing required PostgreSQL ${requiredVersion} binaries: ${missing.join(', ')}`,
    };
  }

  const detectedVersion = readBinaryVersion(postgresPath!);
  if (detectedVersion === undefined) {
    return {
      available: false,
      missing: [`postgresql:${requiredVersion}`],
      postgresPath: postgresPath!,
      initdbPath: initdbPath!,
      ...(pgIsReadyPath !== undefined ? { pgIsReadyPath } : {}),
      reason: `unable to determine PostgreSQL version from ${postgresPath!}`,
    };
  }

  if (detectedVersion !== requiredVersion) {
    return {
      available: false,
      missing: [`postgresql:${requiredVersion}`],
      detectedVersion,
      postgresPath: postgresPath!,
      initdbPath: initdbPath!,
      ...(pgIsReadyPath !== undefined ? { pgIsReadyPath } : {}),
      reason: `detected PostgreSQL ${detectedVersion}, expected pinned ${requiredVersion}`,
    };
  }

  return {
    available: true,
    missing: [],
    detectedVersion,
    postgresPath: postgresPath!,
    initdbPath: initdbPath!,
    ...(pgIsReadyPath !== undefined ? { pgIsReadyPath } : {}),
  };
}

/**
 * Build an approved #79 `ApprovedProfileManifest` for the generic Go G4
 * migration verification profile (`network: 'loopback_isolated'`, read-only
 * input, disposable scratch outside checkout, pinned PostgreSQL version, shard
 * ID, and trusted migration adapter ref).
 */
export function createGoMigrationProfile(
  config: GoMigrationProfileConfig,
): ApprovedProfileManifest {
  if (config.network !== 'loopback_isolated') {
    throw new PostboxError(
      'FORBIDDEN',
      'Go G4 migration profile requires network=loopback_isolated',
    );
  }
  const postgresVersion = assertSafePostgresVersion(config.postgresVersion);
  const shardId = assertSafeAdapterRef(config.shardId, 'shardId');
  const migrationAdapterRef = assertSafeAdapterRef(
    config.migrationAdapterRef,
    'migrationAdapterRef',
  );
  const callerFixtureVersions = assertFixtureVersions(config.fixtureVersions);

  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    postgresVersion,
    shardId,
    migrationAdapterRef,
  };
  if (config.expectedMigrationCount !== undefined) {
    if (
      typeof config.expectedMigrationCount !== 'number' ||
      !Number.isInteger(config.expectedMigrationCount) ||
      config.expectedMigrationCount < 0
    ) {
      throw new PostboxError(
        'INVALID_BODY',
        'expectedMigrationCount must be a non-negative integer',
      );
    }
    extraInputs.expectedMigrationCount = config.expectedMigrationCount;
  }

  return buildGoProfileManifest({
    checkId: config.checkId ?? DEFAULT_GO_G4_CHECK_ID,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G4_PROFILE_VERSION,
    requiredCapabilities: config.requiredCapabilities ?? ['go', 'postgres_ephemeral'],
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G4_RESOURCE_BOUNDS,
    network: config.network,
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G4_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G4_EXPECTED_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G4_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G4_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: config.toolchain,
    ...(config.moduleDigests !== undefined ? { moduleDigests: config.moduleDigests } : {}),
    fixtureVersions: {
      ...callerFixtureVersions,
      postgresql: postgresVersion,
      shardId,
      migrationAdapterRef,
    },
    extraInputs,
  });
}

/**
 * Derive the canonical pinned `ApprovedProfileManifest` directly from a
 * `GoMigrationConfig` so callers and runners bind identical manifest digests.
 */
export function createGoMigrationProfileFromConfig(
  config: GoMigrationConfig,
): ApprovedProfileManifest {
  return createGoMigrationProfile({
    ...(config.checkId !== undefined ? { checkId: config.checkId } : {}),
    ...(config.profileVersion !== undefined ? { profileVersion: config.profileVersion } : {}),
    ...(config.probeRef !== undefined ? { probeRef: config.probeRef } : {}),
    ...(config.executorRef !== undefined ? { executorRef: config.executorRef } : {}),
    ...(config.sandboxBoundaryId !== undefined
      ? { sandboxBoundaryId: config.sandboxBoundaryId }
      : {}),
    ...(config.requiredCapabilities !== undefined
      ? { requiredCapabilities: config.requiredCapabilities }
      : {}),
    resourceBounds: resolveEffectiveResourceBounds(config),
    network: 'loopback_isolated',
    postgresVersion: config.postgresVersion,
    shardId: config.shardId,
    migrationAdapterRef: config.migrationAdapterRef,
    ...(config.expectedMigrationCount !== undefined
      ? { expectedMigrationCount: config.expectedMigrationCount }
      : {}),
    moduleConfig: config.moduleConfig,
    toolchain: config.toolchain,
    ...(config.moduleDigests !== undefined ? { moduleDigests: config.moduleDigests } : {}),
    ...(config.fixtureVersions !== undefined ? { fixtureVersions: config.fixtureVersions } : {}),
  });
}

/**
 * Execute the Go G4 ephemeral PostgreSQL migration shard check against an
 * isolated disposable fixture and scratch directory outside checkout.
 * Guarantees teardown and cleanup on every path, distinguishes infrastructure
 * unavailability from migration assertion failures, and returns an A2-bound
 * `VerificationCheckResult`.
 */
export async function runGoMigrationCheck(
  input: VerificationCheckInput,
  config: GoMigrationConfig,
  options: GoMigrationRunOptions,
): Promise<GoMigrationCheckResult> {
  if (!conforms(sharedDefinition('VerificationCheckInput'), input)) {
    throw new PostboxError(
      'INVALID_BODY',
      'checkInput does not conform to VerificationCheckInput schema',
    );
  }
  if (input.stage !== 'work' || input.target.kind !== 'candidate') {
    throw new PostboxError(
      'FORBIDDEN',
      'Go G4 migration check requires stage=work and target.kind=candidate',
    );
  }

  const manifest = createGoMigrationProfileFromConfig(config);
  if (options.manifest !== undefined) {
    const validated = validateApprovedProfileManifest(options.manifest);
    if (
      validated.checkId !== manifest.checkId ||
      validated.profileVersion !== manifest.profileVersion ||
      validated.inputsDigest !== manifest.inputsDigest ||
      validated.profileDigest !== manifest.profileDigest
    ) {
      throw new PostboxError('FORBIDDEN', 'manifest does not match approved Go G4 profile');
    }
  }
  if (options.manifestDigest !== undefined) {
    if (
      !SHA256_HEX_PATTERN.test(options.manifestDigest) ||
      !digestsEqual(options.manifestDigest, manifest.profileDigest)
    ) {
      throw new PostboxError('FORBIDDEN', 'manifestDigest pin does not match Go G4 profile');
    }
  }
  if (
    input.checkId !== manifest.checkId ||
    input.profileVersion !== manifest.profileVersion ||
    !digestsEqual(input.profileDigest, manifest.profileDigest)
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'checkInput identity does not match approved Go G4 profile manifest',
    );
  }

  if (options.migrationRunner.adapterRef !== config.migrationAdapterRef) {
    throw new PostboxError(
      'FORBIDDEN',
      'migrationRunner.adapterRef does not match pinned config.migrationAdapterRef',
    );
  }
  assertSafeAdapterRef(options.fixtureAdapter.adapterRef, 'fixtureAdapter.adapterRef');

  const effectiveResourceBounds = resolveEffectiveResourceBounds(config);
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1)
  ) {
    throw new PostboxError('INVALID_BODY', 'options.timeoutMs must be a finite positive number');
  }
  if (options.timeoutMs !== undefined && options.timeoutMs > effectiveResourceBounds.timeoutMs) {
    throw new PostboxError(
      'FORBIDDEN',
      'options.timeoutMs cannot exceed pinned manifest timeoutMs bound',
    );
  }
  const commandTimeoutMs = options.timeoutMs ?? effectiveResourceBounds.timeoutMs;
  const commandMaxOutputBytes = effectiveResourceBounds.maxOutputBytes;

  const canonicalRepoRoot = canonicalizeRepoRoot(config.repoRoot);
  const effectiveCheckoutRoots = buildEffectiveCheckoutRoots(
    canonicalRepoRoot,
    config.checkoutRoots,
  );
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: canonicalRepoRoot,
  });
  const absModuleRoot =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  const moduleDigests = verifyAndObserveModuleDigests(
    canonicalRepoRoot,
    resolvedModule,
    config.moduleDigests,
  );
  const fixtureVersion = `postgresql:${config.postgresVersion}`;

  interface PhaseEvidence {
    readonly status: string;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly timedOut: boolean;
  }

  interface ReportEvidence {
    readonly present: boolean;
    readonly valid: boolean | null;
    readonly expectedCount: number | null;
    readonly appliedCount: number | null;
    readonly expectedInventory: readonly string[] | null;
    readonly appliedInventory: readonly string[] | null;
    readonly failedMigration: string | null;
    readonly errorCode: string | null;
    readonly reason: string | null;
  }

  const finalizeResult = (params: {
    readonly observations: readonly ObservationEntry[];
    readonly toolExits: readonly GoToolExitStatus[];
    readonly validatorExits: readonly GoToolExitStatus[];
    readonly counts: GoCaseCounts;
    readonly detectedPostgresVersion?: string;
    readonly expectedMigrationCount?: number;
    readonly appliedMigrationCount?: number;
    readonly fixtureCleanedUp: boolean;
    readonly scratchCleanedUp: boolean;
    readonly cleanupFailed: boolean;
    readonly sourceImmutable: boolean;
    readonly startPhase?: PhaseEvidence;
    readonly probePhase?: PhaseEvidence;
    readonly teardownPhase?: PhaseEvidence;
    readonly runnerOutputBytes?: number;
    readonly reportEvidence?: ReportEvidence;
  }): GoMigrationCheckResult => {
    const agg = aggregateObservationsWithRetention(params.observations, 'a'.repeat(64));
    const observationDigest = sha256Hex(
      canonicalJson({
        schemaVersion: 'go-g4-observation/v2',
        manifestProfileDigest: manifest.profileDigest,
        fixtureVersion,
        shardId: config.shardId,
        migrationAdapterRef: config.migrationAdapterRef,
        moduleRoot: resolvedModule.moduleRoot,
        moduleDigests,
        detectedPostgresVersion: params.detectedPostgresVersion ?? null,
        expectedMigrationCount: params.expectedMigrationCount ?? null,
        appliedMigrationCount: params.appliedMigrationCount ?? null,
        fixtureCleanedUp: params.fixtureCleanedUp,
        scratchCleanedUp: params.scratchCleanedUp,
        cleanupFailed: params.cleanupFailed,
        sourceImmutable: params.sourceImmutable,
        startPhase: params.startPhase ?? null,
        probePhase: params.probePhase ?? null,
        teardownPhase: params.teardownPhase ?? null,
        runnerOutputBytes: params.runnerOutputBytes ?? null,
        reportEvidence: params.reportEvidence ?? null,
        toolExits: params.toolExits,
        validatorExits: params.validatorExits,
        outcome: agg.outcome,
        reason: agg.reason,
        diagnosticCode: agg.diagnosticCode,
      }),
    );

    // If cleanup failed with no observed product failure, keep evidence.counts zeroed so
    // policy.ts keeps the outcome strictly `unavailable` rather than promoting partial
    // passing counts into `mixed_observations`.
    const effectiveCounts: GoCaseCounts =
      params.cleanupFailed && !agg.isRetainedProductFailure
        ? { passed: 0, failed: 0, skipped: 0 }
        : params.counts;

    let verification = buildGoVerificationResult({
      checkInput: input,
      outcome: agg.outcome,
      reason: agg.reason,
      trusted: true,
      requireValidatorExits: agg.outcome === 'pass',
      evidence: buildEvidencePayload(
        config,
        resolvedModule,
        moduleDigests,
        effectiveCounts,
        params.toolExits,
        params.validatorExits,
        observationDigest,
      ),
    });

    if (agg.isRetainedProductFailure && !verification.classification.isRetainedProductFailure) {
      verification = {
        ...verification,
        classification: {
          ...verification.classification,
          isRetainedProductFailure: true,
          isRetryableUnavailable: false,
          isFailClosed: true,
        },
      };
    }

    return {
      fixtureVersion,
      shardId: config.shardId,
      ...(params.detectedPostgresVersion !== undefined
        ? { detectedPostgresVersion: params.detectedPostgresVersion }
        : {}),
      ...(params.expectedMigrationCount !== undefined
        ? { expectedMigrationCount: params.expectedMigrationCount }
        : {}),
      ...(params.appliedMigrationCount !== undefined
        ? { appliedMigrationCount: params.appliedMigrationCount }
        : {}),
      fixtureCleanedUp: params.fixtureCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
      cleanupFailed: params.cleanupFailed,
      sourceImmutable: params.sourceImmutable,
      observationDigest,
      diagnosticCode: agg.diagnosticCode,
      overall: verification,
    };
  };

  if (!isScratchExcludedFromCheckouts(config.scratchBaseDir, effectiveCheckoutRoots)) {
    return finalizeResult({
      observations: [
        {
          outcome: 'unavailable',
          reason: 'sandbox_denied',
          diagnosticCode: 'scratch_inside_checkout',
        },
      ],
      toolExits: [],
      validatorExits: [],
      counts: { passed: 0, failed: 0, skipped: 0 },
      fixtureCleanedUp: true,
      scratchCleanedUp: true,
      cleanupFailed: false,
      sourceImmutable: true,
    });
  }

  const toolExits: GoToolExitStatus[] = [];
  const validatorExits: GoToolExitStatus[] = [];
  const observations: ObservationEntry[] = [];
  let detectedPostgresVersion: string | undefined;
  let expectedMigrationCount: number | undefined = config.expectedMigrationCount;
  let appliedMigrationCount: number | undefined;
  let fixtureCleanedUp = true;
  let sourceImmutable = true;
  let passedCount = 0;
  let failedCount = 0;
  let startPhase: PhaseEvidence | undefined;
  let probePhase: PhaseEvidence | undefined;
  let teardownPhase: PhaseEvidence | undefined;
  let runnerOutputBytes: number | undefined;
  let reportEvidence: ReportEvidence | undefined;

  const deadlineMs = performance.now() + commandTimeoutMs;
  const remainingMs = (): number => Math.floor(deadlineMs - performance.now());

  const beforeSnap = snapshotModuleSourceDigests(absModuleRoot);
  const beforeMigDigest = snapshotMigrationSourceDigests(canonicalRepoRoot, absModuleRoot);

  const scratchRes = await withDisposableScratch(
    {
      scratchBaseDir: config.scratchBaseDir,
      checkoutRoots: effectiveCheckoutRoots,
      fs: options.scratchFs,
    },
    async (scratchDir) => {
      const fixtureEnv = buildScrubbedFixtureEnv(scratchDir, config.inheritedPath);
      let handle: EphemeralPostgresFixtureHandle | undefined;
      let teardownHandle: EphemeralPostgresFixtureHandle | undefined;
      const tornDownHandles = new WeakSet<EphemeralPostgresFixtureHandle>();
      const teardownHandleOnce = async (target: EphemeralPostgresFixtureHandle) => {
        if (tornDownHandles.has(target)) {
          return undefined;
        }
        tornDownHandles.add(target);
        const teardownBudget = Math.max(
          10,
          Math.min(commandTimeoutMs, Math.max(remainingMs(), Math.min(commandTimeoutMs, 250))),
        );
        return runBoundedPromise(teardownBudget, (signal) =>
          options.fixtureAdapter.teardown(target, {
            scratchDir,
            timeoutMs: teardownBudget,
            signal,
          }),
        );
      };

      try {
        // Phase 1: Bounded ephemeral PostgreSQL start.
        const startBudget = remainingMs();
        if (startBudget <= 0) {
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        const startSettlement = await runBoundedPromise(
          startBudget,
          (signal) =>
            options.fixtureAdapter.start({
              scratchDir,
              postgresVersion: config.postgresVersion,
              env: fixtureEnv,
              timeoutMs: startBudget,
              maxOutputBytes: commandMaxOutputBytes,
              signal,
            }),
          {
            onLateValue(lateStart) {
              if (
                isPlainRecordObject(lateStart) &&
                hasSafeFixtureTeardownIdentity(lateStart.handle)
              ) {
                void teardownHandleOnce(lateStart.handle);
              }
            },
          },
        );
        if (startSettlement.timedOut) {
          fixtureCleanedUp = false;
          if (
            isPlainRecordObject(startSettlement.value) &&
            hasSafeFixtureTeardownIdentity(startSettlement.value.handle)
          ) {
            teardownHandle = startSettlement.value.handle;
          }
          startPhase = { status: 'timed_out', exitCode: null, signal: null, timedOut: true };
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        if (!startSettlement.ok) {
          const code = isErrno(startSettlement.error) ? startSettlement.error.code : undefined;
          startPhase = { status: 'error', exitCode: null, signal: null, timedOut: false };
          const reason: VerificationReason =
            code === 'EACCES' || code === 'EPERM'
              ? 'sandbox_denied'
              : code === 'ENOENT'
                ? 'runtime_unavailable'
                : 'fixture_unavailable';
          const diagnosticCode: GoMigrationDiagnosticCode =
            code === 'ENOENT' ? 'postgres_unavailable' : 'fixture_start_failed';
          observations.push({ outcome: 'unavailable', reason, diagnosticCode });
          return;
        }
        const rawStart: unknown = startSettlement.value;
        if (!isPlainRecordObject(rawStart)) {
          fixtureCleanedUp = false;
          startPhase = { status: 'invalid', exitCode: null, signal: null, timedOut: false };
          observations.push({
            outcome: 'unknown',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'fixture_start_failed',
          });
          return;
        }
        const startStatusValid = rawStart.status === 'started' || rawStart.status === 'unavailable';
        const startStatus = startStatusValid
          ? (rawStart.status as 'started' | 'unavailable')
          : undefined;
        const startExitValid = isOptionalExitCode(rawStart.exitCode);
        const startExitCode: number | null | undefined = isOptionalExitCode(rawStart.exitCode)
          ? rawStart.exitCode
          : undefined;
        const startSignalValid = isOptionalSignal(rawStart.signal);
        const startSignal: string | null = isOptionalSignal(rawStart.signal)
          ? (rawStart.signal ?? null)
          : null;
        const startTimedOutValid =
          rawStart.timedOut === undefined || typeof rawStart.timedOut === 'boolean';
        const startTimedOut = rawStart.timedOut === true;
        const startErrorCodeValid = isOptionalNonEmptyString(rawStart.errorCode);
        const startErrorCode: string | undefined = isOptionalNonEmptyString(rawStart.errorCode)
          ? rawStart.errorCode
          : undefined;
        const startHandlePresent = rawStart.handle !== undefined;
        const startTeardownHandle = hasSafeFixtureTeardownIdentity(rawStart.handle)
          ? rawStart.handle
          : undefined;
        const startHandle = isFixtureHandleLike(rawStart.handle) ? rawStart.handle : undefined;
        const startHandleValid = !startHandlePresent || startHandle !== undefined;
        const startEnvelopeInvalid =
          !startStatusValid ||
          !startExitValid ||
          !startSignalValid ||
          !startTimedOutValid ||
          !startErrorCodeValid ||
          !startHandleValid;

        startPhase = {
          status: startStatus ?? 'invalid',
          exitCode: typeof startExitCode === 'number' ? startExitCode : null,
          signal: startSignal,
          timedOut: startTimedOut,
        };
        if (typeof startExitCode === 'number') {
          toolExits.push({
            tool: 'postgres:fixture',
            exitCode: startExitCode,
            signal: startSignal,
            timedOut: startTimedOut,
          });
        }

        teardownHandle = startTeardownHandle;
        handle = startHandle;
        if (
          (startHandlePresent && startTeardownHandle === undefined) ||
          (!startHandlePresent && startStatus !== 'unavailable')
        ) {
          fixtureCleanedUp = false;
        }
        if (startEnvelopeInvalid) {
          observations.push({
            outcome: 'unknown',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'fixture_start_failed',
          });
          return;
        }
        const startHasBadSignal = startSignal !== null;
        const startHasBadExit = startExitCode !== undefined && startExitCode !== 0;
        if (
          startStatus !== 'started' ||
          !handle ||
          startTimedOut ||
          startHasBadSignal ||
          startHasBadExit ||
          startErrorCode !== undefined
        ) {
          const reason: VerificationReason =
            startErrorCode === 'EACCES' || startErrorCode === 'EPERM'
              ? 'sandbox_denied'
              : startErrorCode === 'ENOENT'
                ? 'runtime_unavailable'
                : startTimedOut
                  ? 'execution_timed_out'
                  : startHasBadSignal
                    ? 'execution_interrupted'
                    : 'fixture_unavailable';
          const diagnosticCode: GoMigrationDiagnosticCode =
            startErrorCode === 'ENOENT'
              ? 'postgres_unavailable'
              : startTimedOut
                ? 'execution_timed_out'
                : startHasBadSignal
                  ? 'execution_interrupted'
                  : 'fixture_start_failed';
          observations.push({ outcome: 'unavailable', reason, diagnosticCode });
          return;
        }

        // Phase 2: Strict endpoint/DSN isolation binding BEFORE probe or shard.
        const endpointCheck = validateEphemeralPostgresEndpoint(
          handle.endpoint,
          handle.dsn,
          scratchDir,
        );
        if (!endpointCheck.ok) {
          validatorExits.push({ tool: 'validator:pg-endpoint', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'sandbox_denied',
            diagnosticCode: 'sandbox_denied',
          });
          return;
        }
        validatorExits.push({ tool: 'validator:pg-endpoint', exitCode: 0 });

        // Phase 3: Bounded affirmative readiness & version probe (never fall back to stale handle version).
        const probeBudget = remainingMs();
        if (probeBudget <= 0) {
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        const probeSettlement = await runBoundedPromise(probeBudget, (signal) =>
          options.fixtureAdapter.probeReadiness(handle!, {
            scratchDir,
            postgresVersion: config.postgresVersion,
            env: fixtureEnv,
            timeoutMs: probeBudget,
            maxOutputBytes: commandMaxOutputBytes,
            signal,
          }),
        );
        if (probeSettlement.timedOut) {
          probePhase = { status: 'timed_out', exitCode: null, signal: null, timedOut: true };
          validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        if (!probeSettlement.ok || probeSettlement.value === undefined) {
          probePhase = { status: 'error', exitCode: null, signal: null, timedOut: false };
          validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'fixture_unavailable',
            diagnosticCode: 'fixture_not_ready',
          });
          return;
        }
        const rawProbe: unknown = probeSettlement.value;
        if (!isPlainRecordObject(rawProbe)) {
          probePhase = { status: 'invalid', exitCode: null, signal: null, timedOut: false };
          validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'fixture_not_ready',
          });
          return;
        }
        const probeReadyValid = typeof rawProbe.ready === 'boolean';
        const probeReady = rawProbe.ready === true;
        const probeVersionValid = typeof rawProbe.version === 'string';
        const probeExitValid = isValidExitCode(rawProbe.exitCode);
        const probeExitCode: number | null = isValidExitCode(rawProbe.exitCode)
          ? rawProbe.exitCode
          : null;
        const probeSignalValid = isOptionalSignal(rawProbe.signal);
        const probeSignal: string | null = isOptionalSignal(rawProbe.signal)
          ? (rawProbe.signal ?? null)
          : null;
        const probeTimedOutValid =
          rawProbe.timedOut === undefined || typeof rawProbe.timedOut === 'boolean';
        const probeTimedOut = rawProbe.timedOut === true;
        const probeEnvelopeInvalid =
          !probeReadyValid ||
          !probeVersionValid ||
          !probeExitValid ||
          !probeSignalValid ||
          !probeTimedOutValid;

        probePhase = {
          status: probeEnvelopeInvalid ? 'invalid' : probeReady ? 'ready' : 'not_ready',
          exitCode: probeExitCode,
          signal: probeSignal,
          timedOut: probeTimedOut,
        };
        if (typeof probeExitCode === 'number') {
          toolExits.push({
            tool: 'postgres:probe',
            exitCode: probeExitCode,
            signal: probeSignal,
            timedOut: probeTimedOut,
          });
        }
        if (probeVersionValid) {
          // Affirmative actual version from probe ONLY — never fall back to stale handle.detectedVersion.
          detectedPostgresVersion = extractPostgresVersion(rawProbe.version as string);
        }
        if (probeEnvelopeInvalid) {
          validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'fixture_not_ready',
          });
          return;
        }
        if (detectedPostgresVersion !== config.postgresVersion) {
          validatorExits.push({ tool: 'validator:pg-version', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'fixture_unavailable',
            diagnosticCode: 'postgres_version_mismatch',
          });
          return;
        }
        validatorExits.push({ tool: 'validator:pg-version', exitCode: 0 });

        const probeHasBadSignal = probeSignal !== null;
        if (!probeReady || probeExitCode !== 0 || probeTimedOut || probeHasBadSignal) {
          validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: probeTimedOut
              ? 'execution_timed_out'
              : probeHasBadSignal
                ? 'execution_interrupted'
                : 'fixture_unavailable',
            diagnosticCode: probeTimedOut
              ? 'execution_timed_out'
              : probeHasBadSignal
                ? 'execution_interrupted'
                : 'fixture_not_ready',
          });
          return;
        }
        validatorExits.push({ tool: 'validator:pg-readiness', exitCode: 0 });

        // Phase 4: Build Go-policy migration shard env (separate from fixture env) and run boundedly.
        const shardBudget = remainingMs();
        if (shardBudget <= 0) {
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        const shardEnv = buildMigrationShardEnv({
          scratchDir,
          config,
          canonicalRepoRoot,
          effectiveCheckoutRoots,
          resolvedModule,
          endpoint: handle.endpoint,
          baseEnv: options.baseEnv,
        });

        const runSettlement = await runBoundedPromise(shardBudget, (signal) =>
          options.migrationRunner.runShard({
            shardId: config.shardId,
            dsn: handle!.dsn,
            endpoint: handle!.endpoint,
            cwd: absModuleRoot,
            scratchDir,
            env: shardEnv,
            timeoutMs: shardBudget,
            maxOutputBytes: commandMaxOutputBytes,
            ...(config.expectedMigrationCount !== undefined
              ? { expectedMigrationCount: config.expectedMigrationCount }
              : {}),
            signal,
          }),
        );
        if (!runSettlement.timedOut && (!runSettlement.ok || runSettlement.value === undefined)) {
          const code = isErrno(runSettlement.error) ? runSettlement.error.code : undefined;
          const reason: VerificationReason =
            code === 'EACCES' || code === 'EPERM' ? 'sandbox_denied' : 'runtime_unavailable';
          observations.push({
            outcome: 'unavailable',
            reason,
            diagnosticCode: 'postgres_unavailable',
          });
          return;
        }

        if (runSettlement.timedOut && runSettlement.value === undefined) {
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }

        const rawRun: unknown = runSettlement.value;
        let envelopeInvalid = false;
        let reapedLiteralTrue = false;
        let validTimedOut = false;
        let validOutputTruncated = false;
        let validExitCode: number | null = null;
        let validSignal: string | null = null;
        let validStdout = '';
        let validStderr = '';
        let validSpawnErrorCode: string | undefined;
        let rawReport: unknown;

        if (!isPlainRecordObject(rawRun)) {
          envelopeInvalid = true;
        } else {
          if (typeof rawRun.reaped === 'boolean') {
            reapedLiteralTrue = rawRun.reaped === true;
          } else {
            envelopeInvalid = true;
          }
          if (typeof rawRun.timedOut === 'boolean') {
            validTimedOut = rawRun.timedOut === true;
          } else {
            envelopeInvalid = true;
          }
          if (typeof rawRun.outputTruncated === 'boolean') {
            validOutputTruncated = rawRun.outputTruncated === true;
          } else {
            envelopeInvalid = true;
          }
          if (isValidExitCode(rawRun.exitCode)) {
            validExitCode = rawRun.exitCode;
          } else {
            envelopeInvalid = true;
          }
          if (isOptionalSignal(rawRun.signal)) {
            validSignal = rawRun.signal ?? null;
          } else {
            envelopeInvalid = true;
          }
          if (typeof rawRun.stdout === 'string') {
            validStdout = rawRun.stdout;
          } else {
            envelopeInvalid = true;
          }
          if (typeof rawRun.stderr === 'string') {
            validStderr = rawRun.stderr;
          } else {
            envelopeInvalid = true;
          }
          if (isOptionalNonEmptyString(rawRun.spawnErrorCode)) {
            validSpawnErrorCode = rawRun.spawnErrorCode;
          } else {
            envelopeInvalid = true;
          }
          rawReport = rawRun.validation;
        }

        const effectiveTimedOut = runSettlement.timedOut || validTimedOut;
        runnerOutputBytes =
          Buffer.byteLength(validStdout, 'utf8') + Buffer.byteLength(validStderr, 'utf8');
        const effectiveTruncated =
          validOutputTruncated || runnerOutputBytes > commandMaxOutputBytes;

        if (typeof validExitCode === 'number') {
          toolExits.push({
            tool: 'go:migration-shard',
            exitCode: validExitCode,
            signal: validSignal,
            timedOut: effectiveTimedOut,
          });
        }

        let normalizedExpectedInv: string[] | null = null;
        let normalizedAppliedInv: string[] | null = null;
        let inventoryShapeInvalid = false;
        let contradictoryFailureField = false;
        let countInvalid = false;
        let reportShapeInvalid = false;
        let reportValidBool: boolean | null = null;
        let reportExpectedCount: number | null = null;
        let reportAppliedCount: number | null = null;
        let reportFailedMigration: string | null = null;
        let reportErrorCode: string | null = null;
        let reportReason:
          | 'assertion_failed'
          | 'build_or_validation_failed'
          | 'contract_or_output_mismatch'
          | undefined;

        if (rawReport !== undefined) {
          if (!isPlainRecordObject(rawReport)) {
            reportShapeInvalid = true;
            reportEvidence = {
              present: true,
              valid: null,
              expectedCount: null,
              appliedCount: null,
              expectedInventory: null,
              appliedInventory: null,
              failedMigration: null,
              errorCode: null,
              reason: null,
            };
          } else {
            if (typeof rawReport.valid === 'boolean') {
              reportValidBool = rawReport.valid;
            } else {
              reportShapeInvalid = true;
            }

            if (
              typeof rawReport.expectedCount === 'number' &&
              Number.isInteger(rawReport.expectedCount) &&
              rawReport.expectedCount >= 0
            ) {
              reportExpectedCount = rawReport.expectedCount;
            } else {
              countInvalid = true;
            }

            if (
              typeof rawReport.appliedCount === 'number' &&
              Number.isInteger(rawReport.appliedCount) &&
              rawReport.appliedCount >= 0
            ) {
              reportAppliedCount = rawReport.appliedCount;
            } else {
              countInvalid = true;
            }

            const hasExpInv = rawReport.expectedInventory !== undefined;
            const hasAppInv = rawReport.appliedInventory !== undefined;
            if (hasExpInv !== hasAppInv) {
              inventoryShapeInvalid = true;
            } else if (hasExpInv && hasAppInv) {
              const expNorm = normalizeInventoryList(
                rawReport.expectedInventory as readonly string[] | undefined,
              );
              const appNorm = normalizeInventoryList(
                rawReport.appliedInventory as readonly string[] | undefined,
              );
              if (!expNorm.ok || !appNorm.ok) {
                inventoryShapeInvalid = true;
              } else {
                normalizedExpectedInv = expNorm.sorted;
                normalizedAppliedInv = appNorm.sorted;
              }
            }

            let hasFailedMig = false;
            if (rawReport.failedMigration !== undefined) {
              if (typeof rawReport.failedMigration === 'string') {
                reportFailedMigration = rawReport.failedMigration;
                hasFailedMig = rawReport.failedMigration.trim() !== '';
              } else {
                reportShapeInvalid = true;
              }
            }

            let hasErrorCode = false;
            if (rawReport.errorCode !== undefined) {
              if (typeof rawReport.errorCode === 'string') {
                reportErrorCode = rawReport.errorCode;
                hasErrorCode = rawReport.errorCode.trim() !== '';
              } else {
                reportShapeInvalid = true;
              }
            }

            const hasReason = rawReport.reason !== undefined;
            if (hasReason) {
              if (
                typeof rawReport.reason === 'string' &&
                ALLOWED_REPORT_REASONS.has(rawReport.reason)
              ) {
                reportReason = rawReport.reason as
                  'assertion_failed' | 'build_or_validation_failed' | 'contract_or_output_mismatch';
              } else {
                reportShapeInvalid = true;
              }
            }

            if (reportValidBool === true && (hasFailedMig || hasErrorCode || hasReason)) {
              contradictoryFailureField = true;
            }

            reportEvidence = {
              present: true,
              valid: reportValidBool,
              expectedCount: reportExpectedCount,
              appliedCount: reportAppliedCount,
              expectedInventory: normalizedExpectedInv,
              appliedInventory: normalizedAppliedInv,
              failedMigration: reportFailedMigration,
              errorCode: reportErrorCode,
              reason: reportReason ?? null,
            };
          }
        } else {
          reportEvidence = {
            present: false,
            valid: null,
            expectedCount: null,
            appliedCount: null,
            expectedInventory: null,
            appliedInventory: null,
            failedMigration: null,
            errorCode: null,
            reason: null,
          };
        }

        // Unify typed validation report evaluation ONCE before all early returns.
        const countMismatch =
          rawReport !== undefined &&
          (countInvalid ||
            reportExpectedCount === null ||
            reportAppliedCount === null ||
            (config.expectedMigrationCount !== undefined &&
              reportExpectedCount !== config.expectedMigrationCount) ||
            reportAppliedCount !== reportExpectedCount);

        const inventoryCardinalityMismatch =
          normalizedExpectedInv !== null &&
          normalizedAppliedInv !== null &&
          reportExpectedCount !== null &&
          reportAppliedCount !== null &&
          (normalizedExpectedInv.length !== reportExpectedCount ||
            normalizedAppliedInv.length !== reportAppliedCount);

        const inventorySetMismatch =
          normalizedExpectedInv !== null &&
          normalizedAppliedInv !== null &&
          (normalizedExpectedInv.length !== normalizedAppliedInv.length ||
            normalizedExpectedInv.some((entry, idx) => entry !== normalizedAppliedInv![idx]));

        const inventoryMismatch =
          rawReport !== undefined &&
          (inventoryShapeInvalid || inventoryCardinalityMismatch || inventorySetMismatch);

        let reportFailure: {
          readonly reason:
            'assertion_failed' | 'build_or_validation_failed' | 'contract_or_output_mismatch';
          readonly diagnosticCode:
            | 'migration_validation_failed'
            | 'migration_count_mismatch'
            | 'migration_inventory_mismatch';
        } | null = null;

        if (rawReport !== undefined) {
          if (reportValidBool !== true || reportShapeInvalid || contradictoryFailureField) {
            reportFailure = {
              reason:
                reportShapeInvalid && reportValidBool !== false
                  ? 'contract_or_output_mismatch'
                  : (reportReason ?? 'assertion_failed'),
              diagnosticCode: 'migration_validation_failed',
            };
          } else if (countMismatch) {
            reportFailure = {
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'migration_count_mismatch',
            };
          } else if (inventoryMismatch) {
            reportFailure = {
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'migration_inventory_mismatch',
            };
          }
        }

        if (!countInvalid && reportExpectedCount !== null && reportAppliedCount !== null) {
          expectedMigrationCount = reportExpectedCount;
          appliedMigrationCount = reportAppliedCount;
        }

        if (reportFailure !== null) {
          const failedDelta =
            reportExpectedCount !== null && reportAppliedCount !== null
              ? Math.abs(reportExpectedCount - reportAppliedCount)
              : 0;
          failedCount = Math.max(1, failedDelta);
        } else if (
          rawReport !== undefined &&
          reportAppliedCount !== null &&
          !envelopeInvalid &&
          reapedLiteralTrue &&
          !effectiveTimedOut &&
          validSpawnErrorCode === undefined &&
          !effectiveTruncated &&
          validExitCode === 0 &&
          validSignal === null
        ) {
          passedCount = reportAppliedCount;
        }

        const hasNumericNonZeroExit = typeof validExitCode === 'number' && validExitCode !== 0;
        const hasObservedProductFailure = hasNumericNonZeroExit || reportFailure !== null;

        const recordObservedProductFailure = (): void => {
          if (hasNumericNonZeroExit) {
            observations.push({
              outcome: 'assertion_failure',
              reason: reportReason ?? 'build_or_validation_failed',
              diagnosticCode: 'migration_failed',
            });
          }
          if (reportFailure !== null) {
            validatorExits.push({ tool: 'validator:migration-shard', exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: reportFailure.reason,
              diagnosticCode: reportFailure.diagnosticCode,
            });
          }
        };

        if (envelopeInvalid) {
          if (hasObservedProductFailure) {
            recordObservedProductFailure();
          }
          validatorExits.push({ tool: 'validator:migration-shard', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'migration_validation_failed',
          });
          return;
        }

        if (!reapedLiteralTrue || effectiveTimedOut || validSpawnErrorCode !== undefined) {
          if (hasObservedProductFailure) {
            recordObservedProductFailure();
          }
          const reason: VerificationReason = effectiveTimedOut
            ? 'execution_timed_out'
            : !reapedLiteralTrue
              ? 'execution_interrupted'
              : validSpawnErrorCode === 'EACCES' || validSpawnErrorCode === 'EPERM'
                ? 'sandbox_denied'
                : 'runtime_unavailable';
          const diagnosticCode: GoMigrationDiagnosticCode = effectiveTimedOut
            ? 'execution_timed_out'
            : !reapedLiteralTrue
              ? 'execution_interrupted'
              : 'postgres_unavailable';
          observations.push({ outcome: 'unavailable', reason, diagnosticCode });
          return;
        }

        if (effectiveTruncated) {
          if (hasObservedProductFailure) {
            recordObservedProductFailure();
          }
          observations.push({
            outcome: 'unknown',
            reason: 'missing_evidence',
            diagnosticCode: 'output_truncated',
          });
          return;
        }

        if (validSignal !== null) {
          if (hasObservedProductFailure) {
            recordObservedProductFailure();
          }
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_interrupted',
            diagnosticCode: 'execution_interrupted',
          });
          return;
        }

        if (validExitCode === null) {
          if (hasObservedProductFailure) {
            recordObservedProductFailure();
          }
          observations.push({
            outcome: 'unknown',
            reason: 'unknown_outcome',
            diagnosticCode: 'unknown_exit_status',
          });
          return;
        }

        if (hasNumericNonZeroExit) {
          observations.push({
            outcome: 'assertion_failure',
            reason: reportReason ?? 'build_or_validation_failed',
            diagnosticCode: 'migration_failed',
          });
        }

        if (rawReport === undefined) {
          validatorExits.push({ tool: 'validator:migration-shard', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'missing_evidence',
            diagnosticCode: 'missing_validation_report',
          });
          return;
        }

        if (reportFailure !== null) {
          validatorExits.push({ tool: 'validator:migration-shard', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: reportFailure.reason,
            diagnosticCode: reportFailure.diagnosticCode,
          });
          return;
        }

        validatorExits.push({ tool: 'validator:migration-shard', exitCode: 0 });
      } finally {
        if (teardownHandle !== undefined) {
          const teardownSettlement = await teardownHandleOnce(teardownHandle);
          if (teardownSettlement === undefined) {
            // Already dispatched once.
          } else if (teardownSettlement.timedOut) {
            fixtureCleanedUp = false;
            teardownPhase = { status: 'timed_out', exitCode: null, signal: null, timedOut: true };
          } else if (!teardownSettlement.ok || teardownSettlement.value === undefined) {
            fixtureCleanedUp = false;
            teardownPhase = { status: 'error', exitCode: null, signal: null, timedOut: false };
          } else {
            const rawTeardown: unknown = teardownSettlement.value;
            if (!isPlainRecordObject(rawTeardown)) {
              fixtureCleanedUp = false;
              teardownPhase = { status: 'invalid', exitCode: null, signal: null, timedOut: false };
            } else {
              const teardownCleanedUpValid = typeof rawTeardown.cleanedUp === 'boolean';
              const teardownCleanedUp = rawTeardown.cleanedUp === true;
              const teardownExitValid = isOptionalExitCode(rawTeardown.exitCode);
              const teardownExitCode: number | null | undefined = isOptionalExitCode(
                rawTeardown.exitCode,
              )
                ? rawTeardown.exitCode
                : undefined;
              const teardownSignalValid = isOptionalSignal(rawTeardown.signal);
              const teardownSignal: string | null = isOptionalSignal(rawTeardown.signal)
                ? (rawTeardown.signal ?? null)
                : null;
              const teardownTimedOutValid =
                rawTeardown.timedOut === undefined || typeof rawTeardown.timedOut === 'boolean';
              const teardownTimedOut = rawTeardown.timedOut === true;
              const teardownEnvelopeInvalid =
                !teardownCleanedUpValid ||
                !teardownExitValid ||
                !teardownSignalValid ||
                !teardownTimedOutValid;
              const teardownBadSignal = teardownSignal !== null;
              const teardownBadExit = teardownExitCode !== undefined && teardownExitCode !== 0;
              teardownPhase = {
                status: teardownEnvelopeInvalid
                  ? 'invalid'
                  : teardownCleanedUp
                    ? 'cleaned_up'
                    : 'failed',
                exitCode: typeof teardownExitCode === 'number' ? teardownExitCode : null,
                signal: teardownSignal,
                timedOut: teardownTimedOut,
              };
              if (typeof teardownExitCode === 'number') {
                toolExits.push({
                  tool: 'postgres:teardown',
                  exitCode: teardownExitCode,
                  signal: teardownSignal,
                  timedOut: teardownTimedOut,
                });
              }
              if (
                teardownEnvelopeInvalid ||
                !teardownCleanedUp ||
                teardownTimedOut ||
                teardownBadSignal ||
                teardownBadExit
              ) {
                fixtureCleanedUp = false;
              }
            }
          }
        }

        let goSourcesImmutable = true;
        let migrationSourcesImmutable = true;
        try {
          const afterSnap = snapshotModuleSourceDigests(absModuleRoot);
          goSourcesImmutable = verifySourceImmutable(beforeSnap, afterSnap).immutable;
        } catch {
          goSourcesImmutable = false;
        }
        try {
          const afterMigDigest = snapshotMigrationSourceDigests(canonicalRepoRoot, absModuleRoot);
          migrationSourcesImmutable = digestsEqual(beforeMigDigest, afterMigDigest);
        } catch {
          migrationSourcesImmutable = false;
        }
        let manifestInputsImmutable = true;
        try {
          verifyAndObserveModuleDigests(canonicalRepoRoot, resolvedModule, moduleDigests);
        } catch {
          manifestInputsImmutable = false;
        }
        if (!goSourcesImmutable || !migrationSourcesImmutable || !manifestInputsImmutable) {
          sourceImmutable = false;
          validatorExits.push({ tool: 'validator:source-immutable', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'source_mutated',
          });
        }
      }
    },
  );

  const scratchCleanedUp = scratchRes.cleanedUp;
  const cleanupFailed = !fixtureCleanedUp || !scratchCleanedUp || !scratchRes.ok;
  if (cleanupFailed) {
    validatorExits.push({ tool: 'validator:cleanup', exitCode: 1 });
    observations.push({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: 'cleanup_failed',
    });
  }

  return finalizeResult({
    observations,
    toolExits,
    validatorExits,
    counts: {
      passed: passedCount,
      failed: failedCount,
      skipped: 0,
    },
    ...(detectedPostgresVersion !== undefined ? { detectedPostgresVersion } : {}),
    ...(expectedMigrationCount !== undefined ? { expectedMigrationCount } : {}),
    ...(appliedMigrationCount !== undefined ? { appliedMigrationCount } : {}),
    fixtureCleanedUp,
    scratchCleanedUp,
    cleanupFailed,
    sourceImmutable,
    ...(startPhase !== undefined ? { startPhase } : {}),
    ...(probePhase !== undefined ? { probePhase } : {}),
    ...(teardownPhase !== undefined ? { teardownPhase } : {}),
    ...(runnerOutputBytes !== undefined ? { runnerOutputBytes } : {}),
    ...(reportEvidence !== undefined ? { reportEvidence } : {}),
  });
}
