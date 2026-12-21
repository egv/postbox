import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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
  runBoundedGoCommand,
  snapshotModuleSourceDigests,
  verifySourceImmutable,
  withDisposableScratch,
  type GoApprovedToolBinding,
  type GoBoundedCommandResult,
  type GoExecRunner,
  type GoExecutionBoundaryMode,
  type GoScratchFs,
  type SourceImmutabilityCheckResult,
} from './go-exec';
import {
  parseGoTestJson,
  validateGoTestResults,
  type GoApprovedSkip,
  type GoExpectedCase,
  type GoParsedJsonEvent,
  type GoTestValidationResult,
} from './go-json-validator';
import {
  buildGoProfileManifest,
  buildGoVerificationResult,
  computeGoModuleDigests,
  resolveApprovedGoModuleRoot,
  validateGoCachePolicy,
} from './policy';
import { validateGoPackageSelection } from './selection';
import type {
  GoEvidencePayload,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationResultBundle,
  ResolvedGoModuleWorkspace,
  ValidatedGoCachePolicy,
} from './types';

export const DEFAULT_GO_G6_TAGGED_CHECK_ID = 'go.g6-live-tagged';
export const DEFAULT_GO_G6_QUOTE_CHECK_ID = 'go.g6-live-quote';
export const DEFAULT_GO_G6_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G6_TAGGED_PROBE_REF = 'go-g6-tagged-probe';
export const DEFAULT_GO_G6_TAGGED_EXECUTOR_REF = 'go-g6-tagged-exec';
export const DEFAULT_GO_G6_QUOTE_PROBE_REF = 'go-g6-quote-probe';
export const DEFAULT_GO_G6_QUOTE_EXECUTOR_REF = 'go-g6-quote-exec';
export const DEFAULT_GO_G6_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';
export const GO_G6_REAL_SMOKE_ENV = 'POSTBOX_GO_PACK_REAL_SMOKE';

export const REQUIRED_GO_G6_FIXTURE_KINDS: readonly GoLiveFixtureKind[] = Object.freeze([
  'db',
  'auth',
  'routing',
]);

export const REQUIRED_GO_G6_FLAGS: readonly string[] = Object.freeze([
  '-buildvcs=false',
  '-count=1',
  '-json',
  '-mod=readonly',
  '-p=2',
]);

const SUPPORTED_G6_EXTRA_FLAGS: ReadonlySet<string> = new Set([
  ...REQUIRED_GO_G6_FLAGS,
  '-race',
  '-v',
]);

export const REQUIRED_GO_G6_TAGGED_CAPABILITIES: readonly string[] = Object.freeze([
  'go_live_services',
  'ephemeral_db',
  'synthetic_auth',
  'local_routing',
]);

export const REQUIRED_GO_G6_QUOTE_CAPABILITIES: readonly string[] = Object.freeze([
  'go_live_quote',
  'ephemeral_db',
  'synthetic_auth',
  'local_routing',
]);

const RESERVED_BASE_CHECK_IDS: ReadonlySet<string> = new Set([
  'go.g1-readiness',
  'go.g2-candidate',
  'go.g3-race',
]);

const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STOP_TIMEOUT_MS = 5_000;
const MIN_STOP_TIMEOUT_MS = 10;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const GO_VERSION_LINE_PATTERN = /^go version (go\S+) (\S+)\/(\S+)$/;
const CANONICAL_PORT_PATTERN = /^[1-9][0-9]{0,4}$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SAFE_TEST_NAME_PATTERN = /^[A-Za-z0-9_./:-]+$/;
const REAL_CREDENTIAL_ENV_PATTERN =
  /^(?:AWS_|GCP_|GOOGLE_APPLICATION_CREDENTIALS$|GITHUB_TOKEN$|GH_TOKEN$|SSH_AUTH_SOCK$|DOCKER_HOST$|CONTAINER_HOST$|PODMAN_HOST$|KUBECONFIG$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|.*SECRET_KEY$|.*PRIVATE_KEY$|.*ACCESS_KEY$)/i;
const HOST_SOCKET_PATH_PATTERN = /^\/(?:var\/run|run)\/(?:docker|podman|containerd|crio)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_QUERY_PARAMS: ReadonlySet<string> = new Set(['service', 'servicefile', 'passfile']);
const UNIQUE_ROUTING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'host',
  'hostaddr',
  'port',
  'host_override',
  'sslrootcert',
  'target',
  'endpoint',
  'url',
  'uri',
  'redirect',
  'redirect_uri',
  'proxy',
]);

const DEFAULT_GO_G6_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 30_000,
  memoryMb: 2_048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_GO_G6_TAGGED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g6_live_tagged',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

const DEFAULT_GO_G6_QUOTE_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g6_live_quote',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

export type GoLiveFixtureKind = 'db' | 'auth' | 'routing';

export type GoLiveDiagnosticCode =
  | 'ok'
  | 'fixture_db_unavailable'
  | 'fixture_auth_unavailable'
  | 'fixture_routing_unavailable'
  | 'fixture_version_mismatch'
  | 'fixture_cleanup_failed'
  | 'sandbox_denied'
  | 'scratch_unavailable'
  | 'scratch_inside_checkout'
  | 'scratch_cleanup_failed'
  | 'source_mutated'
  | 'toolchain_version_mismatch'
  | 'build_failed'
  | 'test_failed'
  | 'validation_failed'
  | 'cached_test_output'
  | 'quote_assertion_failed'
  | 'quote_invalid_report'
  | 'quote_unexpected_case'
  | 'quote_missing_case'
  | 'quote_zero_cases'
  | 'quote_skipped_case'
  | 'quote_runner_failed'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'output_truncated'
  | 'unknown_exit_status';

export interface GoLiveFixtureVersions {
  readonly db: string;
  readonly auth: string;
  readonly routing: string;
}

export interface GoLiveFixtureHandle {
  readonly kind: GoLiveFixtureKind;
  readonly endpoint: string;
  readonly version: string;
  readonly identity: string;
  readonly healthy: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export interface GoLiveFixtureHealthStatus {
  readonly healthy: boolean;
  readonly version?: string;
  readonly detail?: string;
}

export interface EphemeralLiveFixturesAdapter {
  start(
    kind: GoLiveFixtureKind,
    context: {
      readonly scratchDir: string;
      readonly expectedVersion: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<GoLiveFixtureHandle | null>;
  checkHealth(
    handle: GoLiveFixtureHandle,
    context?: { readonly signal?: AbortSignal },
  ): Promise<GoLiveFixtureHealthStatus>;
  stop(handle: GoLiveFixtureHandle, context?: { readonly signal?: AbortSignal }): Promise<void>;
}

export interface GoLiveFixtureSessionBinding {
  readonly sessionId: string;
  readonly fixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
  readonly pinnedFixtureVersions: Readonly<GoLiveFixtureVersions>;
  readonly scratchDir: string;
}

export interface GoLiveFixtureSessionBinder {
  bindSession(
    binding: GoLiveFixtureSessionBinding,
    context?: { readonly signal?: AbortSignal },
  ): Promise<GoExecRunner>;
}

export interface LiveQuoteCaseResult {
  readonly caseId: string;
  readonly passed: boolean;
  readonly skipped?: boolean;
  readonly detail?: string;
}

export interface LiveQuoteRunOutcome {
  readonly exitCode: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly outputTruncated?: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cases: readonly LiveQuoteCaseResult[];
}

export interface LiveQuoteRunnerAdapter {
  runQuotes(context: {
    readonly scratchDir: string;
    readonly fixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    readonly quoteCases: readonly string[];
    readonly pinnedFixtureVersions: Readonly<GoLiveFixtureVersions>;
    readonly signal?: AbortSignal;
  }): Promise<LiveQuoteRunOutcome>;
}

export interface GoLiveBaseProfileConfig {
  readonly checkId?: string;
  readonly peerCheckId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network: ProfileNetworkMode;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly toolchain: GoToolchainConfig;
  readonly selectedPackages: readonly string[];
  readonly selectedCases?: readonly string[];
  readonly moduleDigests: GoModuleDigests;
  readonly pinnedFixtureVersions: GoLiveFixtureVersions;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoLiveTaggedProfileConfig extends GoLiveBaseProfileConfig {
  readonly expectedPackages?: readonly string[];
  readonly requiredCases?: readonly GoExpectedCase[];
  readonly approvedSkips?: readonly GoApprovedSkip[];
}

export interface GoLiveQuoteProfileConfig extends GoLiveBaseProfileConfig {
  readonly quoteCases: readonly string[];
}

export interface GoLiveProfileBundle {
  readonly manifest: ApprovedProfileManifest;
  readonly resolvedModule: ResolvedGoModuleWorkspace;
  readonly cachePolicy: ValidatedGoCachePolicy;
  readonly selectedPackages: readonly string[];
  readonly pinnedFlags: readonly string[];
  readonly pinnedFixtureVersions: GoLiveFixtureVersions;
  readonly buildTags: readonly string[];
  readonly quoteCases: readonly string[];
}

export interface GoLiveTaggedCheckConfig extends GoLiveTaggedProfileConfig {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly approvedTool: GoApprovedToolBinding;
  readonly preparedModuleCachePath?: string;
  readonly xdgCacheHome?: string;
  readonly inheritedPath?: string;
  readonly expectedPackages: readonly string[];
  readonly requiredCases?: readonly GoExpectedCase[];
  readonly approvedSkips?: readonly GoApprovedSkip[];
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly untrustedBoundary?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface GoLiveQuoteCheckConfig extends GoLiveQuoteProfileConfig {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface GoLiveTaggedCheckOptions {
  readonly fixtures: EphemeralLiveFixturesAdapter;
  readonly runner?: GoExecRunner;
  readonly fixtureSessionBinder?: GoLiveFixtureSessionBinder;
  readonly expectedManifest?: ApprovedProfileManifest;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
  readonly scratchFs?: GoScratchFs;
}

export interface GoLiveQuoteCheckOptions {
  readonly fixtures: EphemeralLiveFixturesAdapter;
  readonly quoteRunner: LiveQuoteRunnerAdapter;
  readonly expectedManifest?: ApprovedProfileManifest;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
  readonly scratchFs?: GoScratchFs;
}

export interface GoLiveTaggedCheckResult {
  readonly verification: GoVerificationResultBundle;
  readonly validation?: GoTestValidationResult;
  readonly diagnosticCode: GoLiveDiagnosticCode;
  readonly toolExitCode: number | null;
  readonly validatorExitCode: 0 | 1 | null;
  readonly flags: readonly string[];
  readonly buildTags: readonly string[];
  readonly sourceImmutability?: SourceImmutabilityCheckResult;
  readonly fixturesCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
}

export interface GoLiveQuoteCheckResult {
  readonly verification: GoVerificationResultBundle;
  readonly diagnosticCode: GoLiveDiagnosticCode;
  readonly runnerExitCode: number | null;
  readonly quoteCases: readonly LiveQuoteCaseResult[];
  readonly sourceImmutability?: SourceImmutabilityCheckResult;
  readonly fixturesCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
}

export interface RealLiveServicePrerequisitesResult {
  readonly available: boolean;
  readonly missing: readonly string[];
  readonly details: {
    readonly postgresPath?: string;
    readonly routingBinaryPath?: string;
  };
}

function invalid(message: string): PostboxError {
  return new PostboxError('INVALID_BODY', message);
}

function forbidden(message: string): PostboxError {
  return new PostboxError('FORBIDDEN', message);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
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

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function tryRealpathWithAncestor(targetPath: string): string {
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
      missing.push(abs.slice(parent.length + 1));
      current = parent;
    }
  }
}

interface BoundedSettlement<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly timedOut: boolean;
  readonly error?: unknown;
}

async function runBoundedPromise<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  options?: { readonly onLateResolve?: (value: T) => void },
): Promise<BoundedSettlement<T>> {
  const effectiveTimeout = Math.max(1, Math.floor(timeoutMs));
  const startNs = process.hrtime.bigint();
  const budgetNs = BigInt(effectiveTimeout) * 1_000_000n;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  const work = Promise.resolve().then(() => fn(controller.signal));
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
      const exceeded = process.hrtime.bigint() - startNs >= budgetNs;
      if (settled) {
        options?.onLateResolve?.(value);
      } else {
        settled = true;
        if (exceeded) controller.abort();
      }
      return { ok: true, value, timedOut: exceeded };
    },
    (error): BoundedSettlement<T> => {
      const exceeded = process.hrtime.bigint() - startNs >= budgetNs;
      if (!settled) {
        settled = true;
        if (exceeded) controller.abort();
      }
      return { ok: false, timedOut: exceeded, error };
    },
  );

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function remainingDeadlineMs(deadlineAt: number): number {
  return Math.max(0, Math.floor(deadlineAt - performance.now()));
}

function validateSupportedExtraFlags(extraFlags: readonly string[]): void {
  if (!Array.isArray(extraFlags)) {
    throw invalid('toolchain.extraFlags must be an array');
  }
  for (const flag of extraFlags) {
    if (typeof flag !== 'string' || !SUPPORTED_G6_EXTRA_FLAGS.has(flag)) {
      throw forbidden(
        `unsupported Go G6 flag in toolchain.extraFlags (not forwarded in argv): ${String(flag)}`,
      );
    }
  }
}

function resolveEffectiveBounds(
  resourceBounds: ProfileResourceBounds | undefined,
  timeoutMs: number | undefined,
  maxOutputBytes: number | undefined,
): { readonly timeoutMs: number; readonly maxOutputBytes: number } {
  const base = resourceBounds ?? DEFAULT_GO_G6_RESOURCE_BOUNDS;
  if (
    typeof base.timeoutMs !== 'number' ||
    !Number.isFinite(base.timeoutMs) ||
    base.timeoutMs < 1
  ) {
    throw invalid('resourceBounds.timeoutMs must be a finite positive number');
  }
  if (
    typeof base.maxOutputBytes !== 'number' ||
    !Number.isFinite(base.maxOutputBytes) ||
    base.maxOutputBytes < 1
  ) {
    throw invalid('resourceBounds.maxOutputBytes must be a finite positive number');
  }
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw invalid('config.timeoutMs must be a finite positive number');
    }
    if (timeoutMs > base.timeoutMs) {
      throw forbidden(
        `config.timeoutMs (${timeoutMs}) exceeds manifest resourceBounds.timeoutMs (${base.timeoutMs})`,
      );
    }
  }
  if (maxOutputBytes !== undefined) {
    if (
      typeof maxOutputBytes !== 'number' ||
      !Number.isFinite(maxOutputBytes) ||
      maxOutputBytes < 1
    ) {
      throw invalid('config.maxOutputBytes must be a finite positive number');
    }
    if (maxOutputBytes > base.maxOutputBytes) {
      throw forbidden(
        `config.maxOutputBytes (${maxOutputBytes}) exceeds manifest resourceBounds.maxOutputBytes (${base.maxOutputBytes})`,
      );
    }
  }
  return {
    timeoutMs: Math.floor(timeoutMs ?? base.timeoutMs),
    maxOutputBytes: Math.floor(maxOutputBytes ?? base.maxOutputBytes),
  };
}

function normalizeRequiredCases(
  raw: readonly GoExpectedCase[] | undefined,
  expectedPackages?: readonly string[],
): GoExpectedCase[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('requiredCases must be a non-empty array when provided');
  }
  const pkgAllow = expectedPackages ? new Set(expectedPackages) : undefined;
  const seen = new Set<string>();
  const normalized: GoExpectedCase[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      throw invalid('requiredCases entries must be plain objects');
    }
    const pkg = entry.package;
    const test = entry.test;
    if (
      typeof pkg !== 'string' ||
      pkg.trim() === '' ||
      CONTROL_CHARS.test(pkg) ||
      !SAFE_TOKEN_PATTERN.test(pkg)
    ) {
      throw invalid('requiredCases[].package must be a safe non-empty token');
    }
    if (
      typeof test !== 'string' ||
      test.trim() === '' ||
      CONTROL_CHARS.test(test) ||
      !SAFE_TEST_NAME_PATTERN.test(test)
    ) {
      throw invalid('requiredCases[].test must be a safe non-empty test identifier');
    }
    if (pkgAllow && !pkgAllow.has(pkg)) {
      throw invalid(`requiredCases package "${pkg}" is not in expectedPackages`);
    }
    const key = `${pkg}#${test}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ package: pkg, test });
  }
  normalized.sort((a, b) => {
    const ka = `${a.package}#${a.test}`;
    const kb = `${b.package}#${b.test}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return normalized;
}

function normalizeApprovedSkips(
  raw: readonly GoApprovedSkip[] | undefined,
): GoApprovedSkip[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw invalid('approvedSkips must be an array');
  }
  const normalized: GoApprovedSkip[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      throw invalid('approvedSkips entries must be plain objects');
    }
    const pkg = entry.package;
    const test = entry.test;
    const reason = entry.reason;
    if (typeof pkg !== 'string' || !SAFE_TOKEN_PATTERN.test(pkg)) {
      throw invalid('approvedSkips[].package must be a safe token');
    }
    if (test !== undefined && (typeof test !== 'string' || !SAFE_TEST_NAME_PATTERN.test(test))) {
      throw invalid('approvedSkips[].test must be a safe test identifier');
    }
    if (typeof reason !== 'string' || reason.trim() === '' || CONTROL_CHARS.test(reason)) {
      throw invalid('approvedSkips[].reason must be a non-empty control-free string');
    }
    normalized.push({
      package: pkg,
      ...(test !== undefined ? { test } : {}),
      reason: reason.trim(),
    });
  }
  normalized.sort((a, b) => {
    const ka = `${a.package}#${a.test ?? ''}#${a.reason}`;
    const kb = `${b.package}#${b.test ?? ''}#${b.reason}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return normalized;
}

function validateCheckInputMatchesManifest(
  checkInput: VerificationCheckInput,
  manifest: ApprovedProfileManifest,
  expectedProfileKind: 'tagged_go_live' | 'live_quote',
  expectedManifest?: ApprovedProfileManifest,
): void {
  if (!conforms(sharedDefinition('VerificationCheckInput'), checkInput)) {
    throw invalid('checkInput does not conform to VerificationCheckInput schema');
  }
  if (manifest.inputs.profileKind !== expectedProfileKind) {
    throw forbidden(`profile manifest kind mismatch: expected ${expectedProfileKind}`);
  }
  if (expectedManifest !== undefined) {
    validateApprovedProfileManifest(expectedManifest);
    if (
      expectedManifest.inputs.profileKind !== expectedProfileKind ||
      expectedManifest.checkId !== manifest.checkId ||
      expectedManifest.profileVersion !== manifest.profileVersion ||
      !digestsEqual(expectedManifest.profileDigest, manifest.profileDigest) ||
      !digestsEqual(expectedManifest.inputsDigest, manifest.inputsDigest)
    ) {
      throw forbidden('expectedManifest does not match derived G6 profile manifest');
    }
  }
  if (checkInput.checkId !== manifest.checkId) {
    throw forbidden(
      `checkInput.checkId (${checkInput.checkId}) does not match approved manifest (${manifest.checkId})`,
    );
  }
  if (checkInput.profileVersion !== manifest.profileVersion) {
    throw forbidden(
      `checkInput.profileVersion (${checkInput.profileVersion}) does not match approved manifest (${manifest.profileVersion})`,
    );
  }
  if (!digestsEqual(checkInput.profileDigest, manifest.profileDigest)) {
    throw forbidden('checkInput.profileDigest does not match approved manifest profileDigest');
  }
}

function canonicalizeRepoRoot(repoRoot: string): string {
  if (
    typeof repoRoot !== 'string' ||
    repoRoot.trim() === '' ||
    !isAbsolute(repoRoot) ||
    CONTROL_CHARS.test(repoRoot) ||
    repoRoot.replace(/\\/g, '/').split('/').includes('..')
  ) {
    throw invalid('repoRoot must be a valid absolute path');
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(repoRoot);
  } catch {
    throw forbidden('repoRoot is missing or inaccessible');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw forbidden('repoRoot must be a real non-symlink directory');
  }
  try {
    return realpathSync(repoRoot);
  } catch {
    throw forbidden('repoRoot cannot be canonicalized');
  }
}

function buildEffectiveCheckoutRoots(
  canonicalRepoRoot: string,
  absModuleDir: string,
  configuredRoots: readonly string[],
): readonly string[] {
  if (!Array.isArray(configuredRoots) || configuredRoots.length === 0) {
    throw invalid('checkoutRoots must be a non-empty array');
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
      throw invalid('checkoutRoots entries must be valid absolute paths');
    }
    resolved.push(resolve(entry));
  }
  resolved.push(canonicalRepoRoot);
  resolved.push(absModuleDir);
  return [...new Set(resolved)];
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
    throw forbidden('pinned Go module file is missing or inaccessible');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw forbidden('pinned Go module file must be a regular file');
  }
  let fd: number;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw forbidden('pinned Go module file cannot be opened safely');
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
      throw forbidden('pinned Go module file escaped repository root');
    }
    if (opened.size > MAX_MODULE_FILE_BYTES) {
      throw forbidden('pinned Go module file exceeds allowed byte limit');
    }
    const content = readFileSync(fd);
    if (content.length > MAX_MODULE_FILE_BYTES) {
      throw forbidden('pinned Go module file exceeds allowed byte limit');
    }
    return content.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function verifyAndObserveModuleDigests(
  canonicalRepoRoot: string,
  resolvedModule: ResolvedGoModuleWorkspace,
  expected: GoModuleDigests,
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
): void {
  const absModuleRoot =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  if (!isPathInside(canonicalRepoRoot, absModuleRoot)) {
    throw forbidden('moduleRoot escaped repository root');
  }
  const goMod = readRegularFileNoFollow(canonicalRepoRoot, join(absModuleRoot, 'go.mod'), false)!;
  const goSum = readRegularFileNoFollow(canonicalRepoRoot, join(absModuleRoot, 'go.sum'), true);
  let goWork: string | undefined;
  let goWorkSum: string | undefined;
  if (resolvedModule.workspaceFile !== undefined) {
    const absWork = resolve(canonicalRepoRoot, resolvedModule.workspaceFile);
    if (!isPathInside(canonicalRepoRoot, absWork)) {
      throw forbidden('workspaceFile escaped repository root');
    }
    goWork = readRegularFileNoFollow(canonicalRepoRoot, absWork, false);
    goWorkSum = readRegularFileNoFollow(canonicalRepoRoot, `${absWork}.sum`, true);
  }
  if (expected.preparedDepsDigest !== undefined && observedPreparedDepsMetadata === undefined) {
    throw forbidden('pinned preparedDepsDigest requires an observed preparedDepsMetadata snapshot');
  }
  if (expected.preparedDepsDigest === undefined && observedPreparedDepsMetadata !== undefined) {
    throw forbidden('unexpected preparedDepsMetadata supplied without pinned preparedDepsDigest');
  }
  const actual = computeGoModuleDigests({
    goMod,
    ...(goSum !== undefined ? { goSum } : {}),
    ...(goWork !== undefined ? { goWork } : {}),
    ...(goWorkSum !== undefined ? { goWorkSum } : {}),
    ...(observedPreparedDepsMetadata !== undefined
      ? { preparedDepsMetadata: observedPreparedDepsMetadata }
      : {}),
  });
  if (
    !digestsEqual(actual.combinedDigest, expected.combinedDigest) ||
    actual.preparedDepsDigest !== expected.preparedDepsDigest
  ) {
    throw forbidden('observed Go module digests do not match pinned manifest');
  }
}

function validatePinnedFixtureVersions(raw: GoLiveFixtureVersions): GoLiveFixtureVersions {
  if (!isPlainObject(raw)) {
    throw invalid('pinnedFixtureVersions must be provided');
  }
  for (const kind of REQUIRED_GO_G6_FIXTURE_KINDS) {
    const val = raw[kind];
    if (typeof val !== 'string' || !SAFE_TOKEN_PATTERN.test(val)) {
      throw invalid(`pinnedFixtureVersions.${kind} must be a safe version token`);
    }
  }
  return {
    db: raw.db,
    auth: raw.auth,
    routing: raw.routing,
  };
}

function validateLoopbackProfileNetwork(network: ProfileNetworkMode): void {
  if (network !== 'loopback_isolated') {
    throw forbidden('G6 live service profiles require network="loopback_isolated"');
  }
}

function validateSeparateCheckId(checkId: string, peerCheckId: string, roleLabel: string): void {
  if (RESERVED_BASE_CHECK_IDS.has(checkId)) {
    throw forbidden(`${roleLabel} cannot reuse base checkId ${checkId}`);
  }
  if (checkId === peerCheckId) {
    throw forbidden(`${roleLabel} must use a distinct checkId from its peer profile (${checkId})`);
  }
}

function unavailableDiagnosticForKind(kind: GoLiveFixtureKind): GoLiveDiagnosticCode {
  if (kind === 'db') return 'fixture_db_unavailable';
  if (kind === 'auth') return 'fixture_auth_unavailable';
  return 'fixture_routing_unavailable';
}

function recordToolExit(
  toolExits: GoToolExitStatus[],
  tool: string,
  exitCode: number | null | undefined,
  signal?: NodeJS.Signals | null,
  timedOut?: boolean,
): void {
  if (typeof exitCode === 'number' && Number.isInteger(exitCode)) {
    toolExits.push({
      tool,
      exitCode,
      ...(signal !== undefined && signal !== null ? { signal } : {}),
      ...(timedOut === true ? { timedOut: true } : {}),
    });
  }
}

function recordCmdExit(
  toolExits: GoToolExitStatus[],
  tool: string,
  cmd: GoBoundedCommandResult,
): void {
  recordToolExit(toolExits, tool, cmd.exitCode, cmd.signal, cmd.timedOut);
}

function isAffirmativelyCompleteGoCmd(cmd: GoBoundedCommandResult): boolean {
  return (
    cmd.reaped === true &&
    cmd.timedOut === false &&
    cmd.outputTruncated === false &&
    typeof cmd.stdout === 'string' &&
    typeof cmd.stderr === 'string' &&
    (cmd.exitCode === null ||
      (typeof cmd.exitCode === 'number' && Number.isInteger(cmd.exitCode))) &&
    (cmd.signal === null || typeof cmd.signal === 'string')
  );
}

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

function validateUnixSocketPath(socketPath: string, scratchDir: string): boolean {
  if (
    socketPath === '' ||
    !isAbsolute(socketPath) ||
    socketPath.replace(/\\/g, '/').split('/').includes('..') ||
    HOST_SOCKET_PATH_PATTERN.test(socketPath)
  ) {
    return false;
  }
  const resolvedScratch = tryRealpathWithAncestor(scratchDir);
  const resolvedSocket = tryRealpathWithAncestor(socketPath);
  return isPathInside(resolvedScratch, resolvedSocket);
}

function isLoopbackEndpointValid(
  endpoint: string,
  scratchDir: string,
  kind: GoLiveFixtureKind,
): boolean {
  if (typeof endpoint !== 'string' || endpoint.trim() === '' || CONTROL_CHARS.test(endpoint)) {
    return false;
  }

  const trimmed = endpoint.trim();
  if (trimmed.includes('#')) {
    return false;
  }

  if (trimmed.startsWith('unix://') || isAbsolute(trimmed)) {
    const rawWithoutScheme = trimmed.startsWith('unix://')
      ? trimmed.slice('unix://'.length)
      : trimmed;
    const qIndex = rawWithoutScheme.indexOf('?');
    const socketPath = qIndex === -1 ? rawWithoutScheme : rawWithoutScheme.slice(0, qIndex);
    const rawSearch = qIndex === -1 ? '' : rawWithoutScheme.slice(qIndex);
    if (!validateUnixSocketPath(socketPath, scratchDir)) {
      return false;
    }
    const rawParams = parseRawQueryEntries(rawSearch);
    if (rawParams === undefined) {
      return false;
    }
    const seenRouting = new Set<string>();
    for (const [rawKey, value] of rawParams) {
      const key = rawKey.toLowerCase();
      if (FORBIDDEN_QUERY_PARAMS.has(key)) return false;
      if (UNIQUE_ROUTING_QUERY_PARAMS.has(key)) {
        if (seenRouting.has(key) || value.includes(',') || value.trim() === '') return false;
        seenRouting.add(key);
        if (key === 'host') {
          if (!validateUnixSocketPath(value, scratchDir)) return false;
          if (tryRealpathWithAncestor(value) !== tryRealpathWithAncestor(socketPath)) return false;
        } else if (key === 'hostaddr') {
          return false;
        } else if (key === 'port') {
          if (parseStrictPort(value) === undefined) return false;
        } else {
          return false;
        }
      }
    }
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (kind === 'db') {
    if (
      parsed.protocol !== 'postgres:' &&
      parsed.protocol !== 'postgresql:' &&
      parsed.protocol !== 'tcp:'
    ) {
      return false;
    }
  } else if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'tcp:'
  ) {
    return false;
  }

  if (parsed.hostname.includes(',') || parsed.hash !== '') {
    return false;
  }

  const urlPort = parsed.port !== '' ? parseStrictPort(parsed.port) : undefined;
  if (parsed.port !== '' && urlPort === undefined) {
    return false;
  }

  const rawParams = parseRawQueryEntries(parsed.search);
  if (rawParams === undefined) {
    return false;
  }
  const seenRouting = new Set<string>();
  const routingValues = new Map<string, string>();
  for (const [rawKey, value] of rawParams) {
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_QUERY_PARAMS.has(key)) {
      return false;
    }
    if (UNIQUE_ROUTING_QUERY_PARAMS.has(key)) {
      if (seenRouting.has(key) || value.includes(',') || value.trim() === '') {
        return false;
      }
      seenRouting.add(key);
      routingValues.set(key, value);
    }
  }

  for (const key of routingValues.keys()) {
    if (key !== 'host' && key !== 'hostaddr' && key !== 'port') {
      return false;
    }
  }

  const hostParam = routingValues.get('host');
  const hostAddrParam = routingValues.get('hostaddr');
  const portParam = routingValues.get('port');

  if (portParam !== undefined) {
    const queryPort = parseStrictPort(portParam);
    if (queryPort === undefined) return false;
    if (urlPort !== undefined && urlPort !== queryPort) return false;
  }

  const hasUrlHost = parsed.hostname !== '';
  if (hasUrlHost && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false;
  }
  const expectedHost = hasUrlHost ? normalizeLoopbackHost(parsed.hostname) : undefined;

  if (hostParam !== undefined) {
    if (isAbsolute(hostParam)) {
      if (hasUrlHost || hostAddrParam !== undefined) return false;
      if (!validateUnixSocketPath(hostParam, scratchDir)) return false;
    } else {
      if (!LOOPBACK_HOSTS.has(hostParam.toLowerCase())) return false;
      if (expectedHost !== undefined && normalizeLoopbackHost(hostParam) !== expectedHost) {
        return false;
      }
    }
  }

  if (hostAddrParam !== undefined) {
    if (!LOOPBACK_HOSTS.has(hostAddrParam.toLowerCase())) return false;
    if (expectedHost !== undefined && normalizeLoopbackHost(hostAddrParam) !== expectedHost) {
      return false;
    }
    if (
      hostParam !== undefined &&
      !isAbsolute(hostParam) &&
      normalizeLoopbackHost(hostParam) !== normalizeLoopbackHost(hostAddrParam)
    ) {
      return false;
    }
  }

  return hasUrlHost || hostParam !== undefined || hostAddrParam !== undefined;
}

const ALLOWED_FIXTURE_ENV_KEYS = new Set([
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'FIXTURE_SCHEMA_VERSION',
  'ROUTING_DATASET_VERSION',
  'AUTH_ISSUER_VERSION',
]);

function hasForbiddenFixtureEnv(env: unknown): boolean {
  if (env === undefined) return false;
  if (!isPlainObject(env)) return true;
  for (const [key, value] of Object.entries(env)) {
    if (!ALLOWED_FIXTURE_ENV_KEYS.has(key)) {
      return true;
    }
    if (CONTROL_CHARS.test(key) || typeof value !== 'string' || CONTROL_CHARS.test(value)) {
      return true;
    }
    if (REAL_CREDENTIAL_ENV_PATTERN.test(key)) {
      return true;
    }
    if (HOST_SOCKET_PATH_PATTERN.test(value)) {
      return true;
    }
  }
  return false;
}

/**
 * Create an approved #79 profile manifest for G6 tagged Go live-service
 * checks. Enforces distinct `checkId` (never reusing base or quote check IDs),
 * non-empty pinned Go build tags, `network: 'loopback_isolated'`, read-only
 * input, disposable outside-checkout scratch, no Git metadata, and no host
 * credentials.
 */
export function createGoLiveTaggedProfile(config: GoLiveTaggedProfileConfig): GoLiveProfileBundle {
  const checkId = config.checkId ?? DEFAULT_GO_G6_TAGGED_CHECK_ID;
  const peerCheckId = config.peerCheckId ?? DEFAULT_GO_G6_QUOTE_CHECK_ID;
  validateSeparateCheckId(checkId, peerCheckId, 'G6 tagged live profile');
  validateLoopbackProfileNetwork(config.network);
  validateSupportedExtraFlags(config.toolchain.extraFlags);

  const buildTags = sortUnique(config.toolchain.buildTags);
  if (buildTags.length === 0) {
    throw invalid('G6 tagged live profile requires at least one pinned Go build tag');
  }

  const pinnedFixtureVersions = validatePinnedFixtureVersions(config.pinnedFixtureVersions);
  const pkgValidation = validateGoPackageSelection(config.selectedPackages);
  if (!pkgValidation.valid) {
    throw invalid(`selectedPackages is invalid: ${pkgValidation.diagnosticCode}`);
  }

  if (config.expectedPackages !== undefined) {
    if (!Array.isArray(config.expectedPackages) || config.expectedPackages.length === 0) {
      throw invalid('expectedPackages must be a non-empty array when provided');
    }
  }
  const expectedPackages = config.expectedPackages
    ? sortUnique(config.expectedPackages)
    : undefined;
  const requiredCases = normalizeRequiredCases(config.requiredCases, expectedPackages);
  const approvedSkips = normalizeApprovedSkips(config.approvedSkips);

  if (config.selectedCases !== undefined) {
    if (!Array.isArray(config.selectedCases) || config.selectedCases.length === 0) {
      throw invalid('selectedCases must be a non-empty array when provided');
    }
  }

  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig);
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);
  const pinnedFlags = sortUnique([...REQUIRED_GO_G6_FLAGS, ...config.toolchain.extraFlags]);
  const requiredCapabilities = sortUnique([
    ...REQUIRED_GO_G6_TAGGED_CAPABILITIES,
    ...(config.requiredCapabilities ?? []),
  ]);

  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    liveServicesRequired: true,
    profileKind: 'tagged_go_live',
    pinnedFixtureVersions: {
      db: pinnedFixtureVersions.db,
      auth: pinnedFixtureVersions.auth,
      routing: pinnedFixtureVersions.routing,
    },
  };
  if (expectedPackages !== undefined) {
    extraInputs.expectedPackages = [...expectedPackages];
  }
  if (requiredCases !== undefined) {
    extraInputs.requiredCases = requiredCases.map((entry) => ({
      package: entry.package,
      test: entry.test,
    }));
  }
  if (approvedSkips !== undefined) {
    extraInputs.approvedSkips = approvedSkips.map((entry) => ({
      package: entry.package,
      ...(entry.test !== undefined ? { test: entry.test } : {}),
      reason: entry.reason,
    }));
  }

  const manifest = buildGoProfileManifest({
    checkId,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G6_PROFILE_VERSION,
    requiredCapabilities,
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G6_RESOURCE_BOUNDS,
    network: 'loopback_isolated',
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G6_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G6_TAGGED_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G6_TAGGED_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G6_TAGGED_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: {
      ...config.toolchain,
      buildTags,
      extraFlags: pinnedFlags,
    },
    moduleDigests: config.moduleDigests,
    selectedPackages: pkgValidation.packages,
    ...(config.selectedCases ? { selectedCases: sortUnique(config.selectedCases) } : {}),
    ...(config.fixtureVersions ? { fixtureVersions: config.fixtureVersions } : {}),
    extraInputs,
  });

  return {
    manifest,
    resolvedModule,
    cachePolicy,
    selectedPackages: pkgValidation.packages,
    pinnedFlags,
    pinnedFixtureVersions,
    buildTags,
    quoteCases: [],
  };
}

/**
 * Create an approved #79 profile manifest for the separate G6 live-quote check
 * ID. Enforces distinct `checkId` (never reusing base or tagged check IDs),
 * non-empty `quoteCases`, `network: 'loopback_isolated'`, read-only input,
 * disposable outside-checkout scratch, no Git metadata, and no host
 * credentials.
 */
export function createGoLiveQuoteProfile(config: GoLiveQuoteProfileConfig): GoLiveProfileBundle {
  const checkId = config.checkId ?? DEFAULT_GO_G6_QUOTE_CHECK_ID;
  const peerCheckId = config.peerCheckId ?? DEFAULT_GO_G6_TAGGED_CHECK_ID;
  validateSeparateCheckId(checkId, peerCheckId, 'G6 live-quote profile');
  validateLoopbackProfileNetwork(config.network);
  validateSupportedExtraFlags(config.toolchain.extraFlags);

  if (!Array.isArray(config.quoteCases) || config.quoteCases.length === 0) {
    throw invalid('G6 live-quote profile requires non-empty quoteCases');
  }
  const quoteCases = sortUnique(config.quoteCases);
  for (const caseId of quoteCases) {
    if (typeof caseId !== 'string' || !SAFE_TOKEN_PATTERN.test(caseId)) {
      throw invalid(`invalid quoteCase token: ${String(caseId)}`);
    }
  }

  const buildTags = sortUnique(config.toolchain.buildTags);
  const pinnedFixtureVersions = validatePinnedFixtureVersions(config.pinnedFixtureVersions);
  const pkgValidation = validateGoPackageSelection(config.selectedPackages);
  if (!pkgValidation.valid) {
    throw invalid(`selectedPackages is invalid: ${pkgValidation.diagnosticCode}`);
  }

  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig);
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);
  const pinnedFlags = sortUnique([...REQUIRED_GO_G6_FLAGS, ...config.toolchain.extraFlags]);
  const requiredCapabilities = sortUnique([
    ...REQUIRED_GO_G6_QUOTE_CAPABILITIES,
    ...(config.requiredCapabilities ?? []),
  ]);

  const manifest = buildGoProfileManifest({
    checkId,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G6_PROFILE_VERSION,
    requiredCapabilities,
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G6_RESOURCE_BOUNDS,
    network: 'loopback_isolated',
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G6_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G6_QUOTE_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G6_QUOTE_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G6_QUOTE_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: {
      ...config.toolchain,
      buildTags,
      extraFlags: pinnedFlags,
    },
    moduleDigests: config.moduleDigests,
    selectedPackages: pkgValidation.packages,
    selectedCases: quoteCases,
    ...(config.fixtureVersions ? { fixtureVersions: config.fixtureVersions } : {}),
    extraInputs: {
      liveServicesRequired: true,
      profileKind: 'live_quote',
      quoteCases: [...quoteCases],
      pinnedFixtureVersions: {
        db: pinnedFixtureVersions.db,
        auth: pinnedFixtureVersions.auth,
        routing: pinnedFixtureVersions.routing,
      },
    },
  });

  return {
    manifest,
    resolvedModule,
    cachePolicy,
    selectedPackages: pkgValidation.packages,
    pinnedFlags,
    pinnedFixtureVersions,
    buildTags,
    quoteCases,
  };
}

interface FixtureSessionOutcome<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly failure?: {
    readonly outcome: 'unavailable' | 'unknown';
    readonly reason: 'fixture_unavailable' | 'sandbox_denied' | 'unknown_outcome';
    readonly diagnosticCode: GoLiveDiagnosticCode;
  };
  readonly handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
  readonly fixturesCleanedUp: boolean;
  readonly loopbackIsolated: boolean;
}

async function withEphemeralFixtures<T>(params: {
  readonly adapter: EphemeralLiveFixturesAdapter;
  readonly scratchDir: string;
  readonly pinnedFixtureVersions: GoLiveFixtureVersions;
  readonly timeoutMs: number;
  readonly deadlineAt: number;
  readonly execute: (
    fixtures: Readonly<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>,
    deadlineAt: number,
  ) => Promise<T>;
}): Promise<FixtureSessionOutcome<T>> {
  const started: GoLiveFixtureHandle[] = [];
  const stoppedHandles = new WeakSet<object>();
  const handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>> = {};
  let loopbackIsolated = true;
  let fixturesCleanedUp = true;
  const perStopBudgetMs = Math.max(
    MIN_STOP_TIMEOUT_MS,
    Math.min(MAX_STOP_TIMEOUT_MS, params.timeoutMs),
  );

  const stopOneBestEffort = (handle: GoLiveFixtureHandle): void => {
    if (!isPlainObject(handle) || stoppedHandles.has(handle)) return;
    stoppedHandles.add(handle);
    void runBoundedPromise(perStopBudgetMs, (signal) =>
      params.adapter.stop(handle, { signal }),
    ).catch(() => undefined);
  };

  const stopAll = async (): Promise<void> => {
    for (let i = started.length - 1; i >= 0; i -= 1) {
      const handle = started[i]!;
      if (stoppedHandles.has(handle)) continue;
      stoppedHandles.add(handle);
      const stopRes = await runBoundedPromise(perStopBudgetMs, (signal) =>
        params.adapter.stop(handle, { signal }),
      );
      if (!stopRes.ok || stopRes.timedOut) {
        fixturesCleanedUp = false;
      }
    }
  };

  let result: FixtureSessionOutcome<T>;
  try {
    result = await (async (): Promise<FixtureSessionOutcome<T>> => {
      for (const kind of REQUIRED_GO_G6_FIXTURE_KINDS) {
        const expectedVersion = params.pinnedFixtureVersions[kind];
        const remStart = remainingDeadlineMs(params.deadlineAt);
        if (remStart <= 0) {
          return {
            ok: false,
            failure: {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        const startSettlement = await runBoundedPromise(
          remStart,
          (signal) =>
            params.adapter.start(kind, {
              scratchDir: params.scratchDir,
              expectedVersion,
              signal,
            }),
          {
            onLateResolve: (lateHandle) => {
              if (isPlainObject(lateHandle)) {
                stopOneBestEffort(lateHandle);
              }
            },
          },
        );

        if (startSettlement.timedOut) {
          fixturesCleanedUp = false;
          if (isPlainObject(startSettlement.value)) {
            started.push(startSettlement.value);
            handles[kind] = startSettlement.value;
          }
          return {
            ok: false,
            failure: {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        if (
          !startSettlement.ok ||
          startSettlement.value === null ||
          startSettlement.value === undefined
        ) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: unavailableDiagnosticForKind(kind),
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        const handle = startSettlement.value;
        if (!isPlainObject(handle)) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'sandbox_denied',
              diagnosticCode: 'sandbox_denied',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated: false,
          };
        }

        started.push(handle);
        handles[kind] = handle;

        if (
          handle.kind !== kind ||
          typeof handle.identity !== 'string' ||
          handle.identity.trim() === '' ||
          CONTROL_CHARS.test(handle.identity) ||
          !SAFE_TOKEN_PATTERN.test(handle.identity) ||
          !isLoopbackEndpointValid(handle.endpoint, params.scratchDir, kind) ||
          hasForbiddenFixtureEnv(handle.env)
        ) {
          loopbackIsolated = false;
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'sandbox_denied',
              diagnosticCode: 'sandbox_denied',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        if (handle.version !== expectedVersion) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: 'fixture_version_mismatch',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        if (handle.healthy !== true) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: unavailableDiagnosticForKind(kind),
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        const remHealth = remainingDeadlineMs(params.deadlineAt);
        if (remHealth <= 0) {
          return {
            ok: false,
            failure: {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        const healthSettlement = await runBoundedPromise(remHealth, (signal) =>
          params.adapter.checkHealth(handle, { signal }),
        );

        if (healthSettlement.timedOut) {
          return {
            ok: false,
            failure: {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        if (!healthSettlement.ok || !isPlainObject(healthSettlement.value)) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: unavailableDiagnosticForKind(kind),
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        const health = healthSettlement.value;
        if (health.healthy !== true) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: unavailableDiagnosticForKind(kind),
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }

        if (health.version !== expectedVersion) {
          return {
            ok: false,
            failure: {
              outcome: 'unavailable',
              reason: 'fixture_unavailable',
              diagnosticCode: 'fixture_version_mismatch',
            },
            handles,
            fixturesCleanedUp,
            loopbackIsolated,
          };
        }
      }

      const value = await params.execute(
        Object.freeze({
          db: handles.db!,
          auth: handles.auth!,
          routing: handles.routing!,
        }),
        params.deadlineAt,
      );
      return {
        ok: true,
        value,
        handles,
        fixturesCleanedUp,
        loopbackIsolated,
      };
    })();
  } finally {
    await stopAll();
  }
  return {
    ...result,
    fixturesCleanedUp,
  };
}

function extractValidJsonPrefixEvents(stdout: string): readonly GoParsedJsonEvent[] {
  const full = parseGoTestJson(stdout);
  if (full.ok) {
    return full.events;
  }
  if (full.errorCode === 'empty_stream' || full.lineNumber <= 1) {
    return [];
  }
  const normalized = stdout.replace(/\r\n/g, '\n');
  const prefixText = normalized
    .split('\n')
    .slice(0, full.lineNumber - 1)
    .join('\n');
  const prefix = parseGoTestJson(prefixText);
  return prefix.ok ? prefix.events : [];
}

function parsePartialTaggedFailures(stdout: string): {
  passed: number;
  failed: number;
  skipped: number;
  failedCaseKeys: string[];
  observedCaseOutcomes: string[];
  buildFailedPackages: string[];
} {
  const events = extractValidJsonPrefixEvents(stdout);
  const caseState = new Map<string, 'pass' | 'fail' | 'skip'>();
  const buildFailedPackages = new Set<string>();
  const rank: Record<'pass' | 'skip' | 'fail', number> = { pass: 1, skip: 2, fail: 3 };

  for (const event of events) {
    if ('ImportPath' in event) {
      if (event.Action === 'build-fail') {
        buildFailedPackages.add(event.ImportPath);
      }
      continue;
    }
    if (event.Test === undefined) {
      if (event.Output !== undefined && /\[build failed\]|\[setup failed\]/.test(event.Output)) {
        buildFailedPackages.add(event.Package);
      }
      if (event.Action === 'fail' && event.FailedBuild !== undefined) {
        buildFailedPackages.add(event.FailedBuild);
      }
      continue;
    }
    if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') {
      const key = `${event.Package}#${event.Test}`;
      const prev = caseState.get(key);
      if (prev === undefined || rank[event.Action] >= rank[prev]) {
        caseState.set(key, event.Action);
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failedCaseKeys: string[] = [];
  const observedCaseOutcomes: string[] = [];
  for (const [key, state] of caseState.entries()) {
    observedCaseOutcomes.push(`${key}=${state}`);
    if (state === 'pass') passed += 1;
    else if (state === 'fail') {
      failed += 1;
      failedCaseKeys.push(key);
    } else skipped += 1;
  }

  return {
    passed,
    failed,
    skipped,
    failedCaseKeys: sortUnique(failedCaseKeys),
    observedCaseOutcomes: sortUnique(observedCaseOutcomes),
    buildFailedPackages: sortUnique(buildFailedPackages),
  };
}

function computeTaggedObservationDigest(params: {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoLiveDiagnosticCode;
  readonly toolExitCode: number | null;
  readonly validation?: GoTestValidationResult;
  readonly partialFailedCases?: readonly string[];
  readonly partialBuildFailedPackages?: readonly string[];
  readonly observedCaseOutcomes?: readonly string[];
  readonly sourceImmutable: boolean;
  readonly fixturesCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
}): string {
  const pkgSummaries = (params.validation?.packageSummaries ?? [])
    .map((p) => ({
      package: p.package,
      action: p.action,
      cached: p.cached,
      buildFailed: p.buildFailed,
      passedCases: p.passedCases,
      failedCases: p.failedCases,
      skippedCases: p.skippedCases,
    }))
    .sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : 0));
  const failedCases = sortUnique([
    ...(params.validation?.failedCases.map((c) => `${c.package}#${c.test ?? ''}`) ?? []),
    ...(params.partialFailedCases ?? []),
  ]);
  const missingCases = sortUnique(
    params.validation?.missingCases.map((c) => `${c.package}#${c.test}`) ?? [],
  );
  const unapprovedSkips = sortUnique(
    params.validation?.unapprovedSkips.map((c) => `${c.package}#${c.test ?? ''}`) ?? [],
  );
  return sha256Hex(
    canonicalJson({
      kind: 'tagged_go_live',
      outcome: params.outcome,
      reason: params.reason,
      diagnosticCode: params.diagnosticCode,
      toolExitCode: params.toolExitCode,
      sourceImmutable: params.sourceImmutable,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
      pkgSummaries,
      observedCaseOutcomes: sortUnique(params.observedCaseOutcomes ?? []),
      failedCases,
      missingCases,
      unapprovedSkips,
      missingPackages: sortUnique(params.validation?.missingPackages ?? []),
      buildFailedPackages: sortUnique([
        ...(params.validation?.buildFailedPackages ?? []),
        ...(params.partialBuildFailedPackages ?? []),
      ]),
      cachedPackages: sortUnique(params.validation?.cachedPackages ?? []),
      violations: sortUnique(params.validation?.violations ?? []),
    }),
  );
}

function computeQuoteObservationDigest(params: {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoLiveDiagnosticCode;
  readonly runnerExitCode: number | null;
  readonly quoteCases: readonly LiveQuoteCaseResult[];
  readonly sourceImmutable: boolean;
  readonly fixturesCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
}): string {
  const normalizedCases = [...params.quoteCases]
    .map((c) => ({
      caseId: c.caseId,
      passed: c.passed,
      skipped: c.skipped === true,
    }))
    .sort((a, b) => {
      if (a.caseId !== b.caseId) return a.caseId < b.caseId ? -1 : 1;
      if (a.passed !== b.passed) return a.passed ? -1 : 1;
      return a.skipped === b.skipped ? 0 : a.skipped ? -1 : 1;
    });
  return sha256Hex(
    canonicalJson({
      kind: 'live_quote',
      outcome: params.outcome,
      reason: params.reason,
      diagnosticCode: params.diagnosticCode,
      runnerExitCode: params.runnerExitCode,
      sourceImmutable: params.sourceImmutable,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
      cases: normalizedCases,
    }),
  );
}

function buildLiveEvidence(params: {
  readonly config: GoLiveBaseProfileConfig;
  readonly profile: GoLiveProfileBundle;
  readonly observedToolchainVersion?: string;
  readonly handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
  readonly loopbackIsolated: boolean;
  readonly fixturesCleanedUp: boolean;
  readonly scratchCleanedUp: boolean;
  readonly diagnosticCode: GoLiveDiagnosticCode;
  readonly selectedCases: readonly string[];
  readonly counts: { readonly passed: number; readonly failed: number; readonly skipped: number };
  readonly toolExits: readonly GoToolExitStatus[];
  readonly validatorExits: readonly GoToolExitStatus[];
  readonly observationDigest: string;
  readonly sessionBindingDigest?: string;
}): GoEvidencePayload {
  const fixtureVersions: Record<string, string> = {
    ...(params.config.fixtureVersions ?? {}),
    dbVersion: params.profile.pinnedFixtureVersions.db,
    authVersion: params.profile.pinnedFixtureVersions.auth,
    routingVersion: params.profile.pinnedFixtureVersions.routing,
    loopbackIsolated: params.loopbackIsolated ? 'true' : 'false',
    fixturesCleanedUp: params.fixturesCleanedUp ? 'true' : 'false',
    scratchCleanedUp: params.scratchCleanedUp ? 'true' : 'false',
    diagnosticCode: params.diagnosticCode,
    observationDigest: params.observationDigest,
    ...(params.sessionBindingDigest !== undefined
      ? { sessionBindingDigest: params.sessionBindingDigest }
      : {}),
    ...(params.handles.db !== undefined && typeof params.handles.db.identity === 'string'
      ? { dbDigest: sha256Hex(params.handles.db.identity) }
      : {}),
    ...(params.handles.auth !== undefined && typeof params.handles.auth.identity === 'string'
      ? { authDigest: sha256Hex(params.handles.auth.identity) }
      : {}),
    ...(params.handles.routing !== undefined && typeof params.handles.routing.identity === 'string'
      ? { routingDigest: sha256Hex(params.handles.routing.identity) }
      : {}),
  };

  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: params.observedToolchainVersion ?? params.config.toolchain.goVersion,
    goos: params.config.toolchain.goos,
    goarch: params.config.toolchain.goarch,
    cgoRequired: params.config.toolchain.cgoRequired,
    buildTags: [...params.profile.buildTags],
    extraFlags: [...params.profile.pinnedFlags],
    moduleRoot: params.profile.resolvedModule.moduleRoot,
    workspaceMode: params.profile.resolvedModule.workspaceMode,
    ...(params.profile.resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: params.profile.resolvedModule.workspaceFile }
      : {}),
    moduleDigests: params.config.moduleDigests,
    selectedPackages: [...params.profile.selectedPackages],
    selectedCases: sortUnique(params.selectedCases),
    fixtureVersions,
    counts: params.counts,
    toolExits: params.toolExits,
    validatorExits: params.validatorExits,
  };
}

function validateSelectedAgainstRequiredCases(
  requiredCases: readonly GoExpectedCase[],
  rawSelectedCases: readonly string[] | undefined,
): string[] {
  const requiredByFull = new Set(requiredCases.map((entry) => `${entry.package}#${entry.test}`));
  const requiredByTest = new Set(requiredCases.map((entry) => entry.test));
  if (rawSelectedCases === undefined) {
    return requiredCases.map((entry) => `${entry.package}#${entry.test}`);
  }
  if (!Array.isArray(rawSelectedCases) || rawSelectedCases.length === 0) {
    throw invalid('selectedCases must be a non-empty array when provided');
  }
  const reconciled: string[] = [];
  for (const token of rawSelectedCases) {
    if (typeof token !== 'string' || token.trim() === '' || CONTROL_CHARS.test(token)) {
      throw invalid('selectedCases entries must be non-empty control-free strings');
    }
    if (!requiredByFull.has(token) && !requiredByTest.has(token)) {
      throw forbidden(`selectedCases entry "${token}" does not match any pinned requiredCase`);
    }
    reconciled.push(token);
  }
  return sortUnique(reconciled);
}

/**
 * Execute G6 tagged Go live-service checks offline against healthy loopback
 * ephemeral DB, synthetic auth, and local routing fixtures inside disposable
 * scratch outside the checkout.
 *
 * - Missing/unhealthy fixtures return waitable `unavailable`
 *   (`fixture_unavailable`) with zero `go test` runs (never falls back to
 *   unit-only runs or drops build tags).
 * - Non-loopback endpoints, host sockets, or real credentials fail closed as
 *   `unavailable` (`sandbox_denied`).
 * - Failed assertions on healthy services stay `assertion_failure`
 *   (`assertion_failed`) and are retained across cleanup failures.
 */
export async function runGoLiveTaggedCheck(
  checkInput: VerificationCheckInput,
  config: GoLiveTaggedCheckConfig,
  options: GoLiveTaggedCheckOptions,
): Promise<GoLiveTaggedCheckResult> {
  if (
    config.executionBoundary === 'trusted_host_synthetic_only' &&
    config.untrustedBoundary === true
  ) {
    throw forbidden('trusted_host_synthetic_only is forbidden in untrusted boundaries');
  }
  if (!Array.isArray(config.expectedPackages) || config.expectedPackages.length === 0) {
    throw invalid('expectedPackages must be a non-empty array');
  }
  const requiredCases = normalizeRequiredCases(config.requiredCases, config.expectedPackages);
  if (requiredCases === undefined || requiredCases.length === 0) {
    throw invalid('requiredCases must be a non-empty pinned live-case inventory');
  }
  const selectedCases = validateSelectedAgainstRequiredCases(requiredCases, config.selectedCases);

  if (
    config.approvedTool.expectedGoVersion !== undefined &&
    config.approvedTool.expectedGoVersion !== config.toolchain.goVersion
  ) {
    throw forbidden('approvedTool.expectedGoVersion does not match toolchain.goVersion');
  }

  const effectiveBounds = resolveEffectiveBounds(
    config.resourceBounds,
    config.timeoutMs,
    config.maxOutputBytes,
  );
  const profile = createGoLiveTaggedProfile(config);
  validateCheckInputMatchesManifest(
    checkInput,
    profile.manifest,
    'tagged_go_live',
    options.expectedManifest,
  );

  const canonicalRepoRoot = canonicalizeRepoRoot(config.repoRoot);
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: canonicalRepoRoot,
  });
  const absModuleDir =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  if (!isPathInside(canonicalRepoRoot, absModuleDir)) {
    throw forbidden('moduleRoot escaped repository root');
  }
  verifyAndObserveModuleDigests(
    canonicalRepoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );
  const effectiveCheckoutRoots = buildEffectiveCheckoutRoots(
    canonicalRepoRoot,
    absModuleDir,
    config.checkoutRoots,
  );

  const deadlineAt = performance.now() + effectiveBounds.timeoutMs;

  interface InnerTagged {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoLiveDiagnosticCode;
    handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    loopbackIsolated: boolean;
    fixturesCleanedUp: boolean;
    validation?: GoTestValidationResult;
    partialCounts?: { readonly passed: number; readonly failed: number; readonly skipped: number };
    partialFailedCases?: readonly string[];
    partialBuildFailedPackages?: readonly string[];
    observedCaseOutcomes?: readonly string[];
    observedToolchainVersion?: string;
    sessionBindingDigest?: string;
    toolExitCode: number | null;
    validatorExitCode: 0 | 1 | null;
    toolExits: GoToolExitStatus[];
    validatorExits: GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
  }

  const finalize = (params: {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoLiveDiagnosticCode;
    handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    loopbackIsolated: boolean;
    fixturesCleanedUp: boolean;
    scratchCleanedUp: boolean;
    validation?: GoTestValidationResult;
    partialCounts?: { readonly passed: number; readonly failed: number; readonly skipped: number };
    partialFailedCases?: readonly string[];
    partialBuildFailedPackages?: readonly string[];
    observedCaseOutcomes?: readonly string[];
    observedToolchainVersion?: string;
    sessionBindingDigest?: string;
    toolExitCode: number | null;
    validatorExitCode: 0 | 1 | null;
    toolExits: readonly GoToolExitStatus[];
    validatorExits: readonly GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
    cleanupFailure?: {
      readonly outcome: 'unavailable';
      readonly reason: 'runtime_unavailable';
      readonly diagnosticCode: GoLiveDiagnosticCode;
    };
  }): GoLiveTaggedCheckResult => {
    const hasObservedProductFailure =
      params.outcome === 'assertion_failure' ||
      (params.validation?.counts.failed ?? 0) > 0 ||
      (params.partialCounts?.failed ?? 0) > 0 ||
      (params.validation?.buildFailedPackages.length ?? 0) > 0 ||
      (params.partialBuildFailedPackages?.length ?? 0) > 0;

    let outcome = params.outcome;
    let reason = params.reason;
    let diagnosticCode = params.diagnosticCode;
    let isRetainedProductFailureOverride = false;

    const cleanupObs: Array<{
      outcome: VerificationOutcome;
      reason: VerificationReason;
      diagnosticCode: GoLiveDiagnosticCode;
    }> = [];
    if (!params.fixturesCleanedUp) {
      cleanupObs.push({
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        diagnosticCode: 'fixture_cleanup_failed',
      });
    }
    if (params.cleanupFailure) {
      cleanupObs.push(params.cleanupFailure);
    }

    if (
      hasObservedProductFailure &&
      (params.outcome === 'unknown' || params.outcome === 'unavailable' || cleanupObs.length > 0)
    ) {
      const agg = aggregateVerificationObservations([
        {
          outcome: 'assertion_failure',
          reason: params.outcome === 'assertion_failure' ? params.reason : 'assertion_failed',
          trusted: true,
          evidenceDigest: sha256Hex('retained-product-failure'),
        },
        ...(params.outcome === 'unknown' || params.outcome === 'unavailable'
          ? [
              {
                outcome: params.outcome,
                reason: params.reason,
                trusted: true,
                evidenceDigest: sha256Hex(params.diagnosticCode),
              },
            ]
          : []),
        ...cleanupObs.map((c) => ({
          outcome: c.outcome,
          reason: c.reason,
          trusted: true,
          evidenceDigest: sha256Hex(c.diagnosticCode),
        })),
      ]);
      outcome = agg.outcome;
      reason = agg.reason;
      isRetainedProductFailureOverride = agg.isRetainedProductFailure;
      diagnosticCode = params.diagnosticCode;
    } else if (cleanupObs.length > 0 && params.outcome === 'pass') {
      const firstCleanup = cleanupObs[0]!;
      outcome = firstCleanup.outcome;
      reason = firstCleanup.reason;
      diagnosticCode = firstCleanup.diagnosticCode;
    }

    const retainObservedCounts =
      outcome !== 'unavailable' || hasObservedProductFailure || isRetainedProductFailureOverride;
    const counts = retainObservedCounts
      ? params.validation
        ? {
            passed: params.validation.counts.passed,
            failed: params.validation.counts.failed,
            skipped: params.validation.counts.skipped,
          }
        : params.partialCounts
          ? { ...params.partialCounts }
          : { passed: 0, failed: 0, skipped: 0 }
      : { passed: 0, failed: 0, skipped: 0 };

    const sourceImmutable = params.sourceImmutability?.immutable !== false;
    const observationDigest = computeTaggedObservationDigest({
      outcome,
      reason,
      diagnosticCode,
      toolExitCode: params.toolExitCode,
      ...(params.validation !== undefined ? { validation: params.validation } : {}),
      ...(params.partialFailedCases !== undefined
        ? { partialFailedCases: params.partialFailedCases }
        : {}),
      ...(params.partialBuildFailedPackages !== undefined
        ? { partialBuildFailedPackages: params.partialBuildFailedPackages }
        : {}),
      ...(params.observedCaseOutcomes !== undefined
        ? { observedCaseOutcomes: params.observedCaseOutcomes }
        : {}),
      sourceImmutable,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
    });

    const evidence = buildLiveEvidence({
      config,
      profile,
      ...(params.observedToolchainVersion !== undefined
        ? { observedToolchainVersion: params.observedToolchainVersion }
        : {}),
      handles: params.handles,
      loopbackIsolated: params.loopbackIsolated,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
      diagnosticCode,
      selectedCases,
      counts,
      toolExits: params.toolExits,
      validatorExits: params.validatorExits,
      observationDigest,
      ...(params.sessionBindingDigest !== undefined
        ? { sessionBindingDigest: params.sessionBindingDigest }
        : {}),
    });

    const built = buildGoVerificationResult({
      checkInput,
      outcome,
      reason,
      trusted: true,
      evidence,
      requireValidatorExits: outcome === 'pass',
    });

    const verification: GoVerificationResultBundle =
      isRetainedProductFailureOverride && !built.classification.isRetainedProductFailure
        ? {
            ...built,
            classification: {
              ...built.classification,
              isRetainedProductFailure: true,
              isRetryableUnavailable: false,
              isFailClosed: true,
            },
          }
        : built;

    return {
      verification,
      ...(params.validation !== undefined ? { validation: params.validation } : {}),
      diagnosticCode,
      toolExitCode: params.toolExitCode,
      validatorExitCode: params.validatorExitCode,
      flags: profile.pinnedFlags,
      buildTags: profile.buildTags,
      ...(params.sourceImmutability !== undefined
        ? { sourceImmutability: params.sourceImmutability }
        : {}),
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
    };
  };

  let lastFixturesCleanedUp = true;
  let lastHandles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>> = {};
  let lastLoopbackIsolated = true;
  let observedInner: InnerTagged | undefined;

  const scratchResult = await withDisposableScratch<InnerTagged>(
    {
      scratchBaseDir: config.scratchBaseDir,
      checkoutRoots: effectiveCheckoutRoots,
      prefix: 'postbox-go-live-',
      ...(options.scratchFs !== undefined ? { fs: options.scratchFs } : {}),
    },
    async (scratchDir) => {
      const beforeSnapshot = snapshotModuleSourceDigests(absModuleDir);
      let execInner:
        Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> | undefined;

      const session = await withEphemeralFixtures({
        adapter: options.fixtures,
        scratchDir,
        pinnedFixtureVersions: profile.pinnedFixtureVersions,
        timeoutMs: effectiveBounds.timeoutMs,
        deadlineAt,
        execute: async (fixtures, currentDeadlineAt) => {
          // Establish explicit validated per-session binding to the approved in-boundary runner.
          if (
            options.fixtureSessionBinder === undefined ||
            typeof options.fixtureSessionBinder.bindSession !== 'function'
          ) {
            const unboundRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unavailable',
              reason: 'sandbox_denied',
              diagnosticCode: 'sandbox_denied',
              toolExitCode: null,
              validatorExitCode: null,
              toolExits: [],
              validatorExits: [],
            };
            execInner = unboundRes;
            return unboundRes;
          }

          const sessionId = randomUUID();
          const remBind = remainingDeadlineMs(currentDeadlineAt);
          if (remBind <= 0) {
            const timedOutRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              toolExitCode: null,
              validatorExitCode: null,
              toolExits: [],
              validatorExits: [],
            };
            execInner = timedOutRes;
            return timedOutRes;
          }

          const bindSettlement = await runBoundedPromise(remBind, (signal) =>
            options.fixtureSessionBinder!.bindSession(
              Object.freeze({
                sessionId,
                fixtures,
                pinnedFixtureVersions: profile.pinnedFixtureVersions,
                scratchDir,
              }),
              { signal },
            ),
          );
          if (bindSettlement.timedOut) {
            const timedOutRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              toolExitCode: null,
              validatorExitCode: null,
              toolExits: [],
              validatorExits: [],
            };
            execInner = timedOutRes;
            return timedOutRes;
          }
          if (!bindSettlement.ok) {
            const deniedRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unavailable',
              reason: 'sandbox_denied',
              diagnosticCode: 'sandbox_denied',
              toolExitCode: null,
              validatorExitCode: null,
              toolExits: [],
              validatorExits: [],
            };
            execInner = deniedRes;
            return deniedRes;
          }

          const boundRunnerCandidate = bindSettlement.value;
          const runner = boundRunnerCandidate;
          if (
            runner === undefined ||
            runner === null ||
            (typeof runner !== 'object' && typeof runner !== 'function') ||
            typeof runner.run !== 'function'
          ) {
            const deniedRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unavailable',
              reason: 'sandbox_denied',
              diagnosticCode: 'sandbox_denied',
              toolExitCode: null,
              validatorExitCode: null,
              toolExits: [],
              validatorExits: [],
            };
            execInner = deniedRes;
            return deniedRes;
          }

          const sessionBindingDigest = sha256Hex(
            canonicalJson({
              sessionId,
              db: fixtures.db.identity,
              auth: fixtures.auth.identity,
              routing: fixtures.routing.identity,
              pinnedFixtureVersions: profile.pinnedFixtureVersions,
            }),
          );

          const env = buildGoExecutionEnv(
            {
              workspaceMode: config.moduleConfig.workspaceMode,
              ...(config.moduleConfig.workspaceFile !== undefined
                ? { workspaceFile: config.moduleConfig.workspaceFile }
                : {}),
              ...(config.moduleConfig.approvedWorkspaceFiles !== undefined
                ? { approvedWorkspaceFiles: config.moduleConfig.approvedWorkspaceFiles }
                : {}),
              repoRoot: canonicalRepoRoot,
              checkoutRoots: effectiveCheckoutRoots,
              cgoRequired: config.toolchain.cgoRequired,
              cgoEnabled: config.toolchain.cgoRequired ? '1' : '0',
              goos: config.toolchain.goos,
              goarch: config.toolchain.goarch,
              ...(config.preparedModuleCachePath !== undefined
                ? { preparedModuleCachePath: config.preparedModuleCachePath }
                : {}),
              ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
              ...(config.inheritedPath !== undefined
                ? { inheritedPath: config.inheritedPath }
                : {}),
              cachePolicy: config.toolchain.cachePolicy,
            },
            scratchDir,
          );

          const toolExits: GoToolExitStatus[] = [];

          // Observe actual Go toolchain version and GOOS/GOARCH before running tests or attesting.
          const remVersion = remainingDeadlineMs(currentDeadlineAt);
          if (remVersion <= 0) {
            const timedOutRes: Omit<
              InnerTagged,
              'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'
            > = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              sessionBindingDigest,
              toolExitCode: null,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = timedOutRes;
            return timedOutRes;
          }

          const versionCmd = await runBoundedGoCommand(
            {
              executablePath: config.approvedTool.executablePath,
              approvedTool: config.approvedTool,
              executionBoundary: config.executionBoundary,
              ...(config.untrustedBoundary !== undefined
                ? { untrustedBoundary: config.untrustedBoundary }
                : {}),
              subcommand: 'version',
              args: [],
              cwd: absModuleDir,
              env,
              scratchDir,
              timeoutMs: remVersion,
              maxOutputBytes: effectiveBounds.maxOutputBytes,
            },
            runner,
          );
          recordCmdExit(toolExits, 'go.version', versionCmd);

          if (
            !isAffirmativelyCompleteGoCmd(versionCmd) ||
            versionCmd.ok !== true ||
            (versionCmd.signal !== null && versionCmd.signal !== undefined)
          ) {
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode:
                versionCmd.timedOut === true
                  ? 'execution_timed_out'
                  : versionCmd.outputTruncated === true
                    ? 'output_truncated'
                    : 'execution_interrupted',
              sessionBindingDigest,
              toolExitCode:
                typeof versionCmd.exitCode === 'number' && Number.isInteger(versionCmd.exitCode)
                  ? versionCmd.exitCode
                  : null,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const versionLine = versionCmd.stdout.trim();
          const versionMatch =
            versionCmd.exitCode === 0 ? GO_VERSION_LINE_PATTERN.exec(versionLine) : null;
          if (!versionMatch) {
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              diagnosticCode: 'toolchain_version_mismatch',
              sessionBindingDigest,
              toolExitCode: versionCmd.exitCode,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }
          const observedVersion = versionMatch[1]!;
          const observedGoos = versionMatch[2]!;
          const observedGoarch = versionMatch[3]!;
          if (
            observedVersion !== config.toolchain.goVersion ||
            observedGoos !== config.toolchain.goos ||
            observedGoarch !== config.toolchain.goarch
          ) {
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              diagnosticCode: 'toolchain_version_mismatch',
              observedToolchainVersion: observedVersion,
              sessionBindingDigest,
              toolExitCode: versionCmd.exitCode,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const remTest = remainingDeadlineMs(currentDeadlineAt);
          if (remTest <= 0) {
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              observedToolchainVersion: observedVersion,
              sessionBindingDigest,
              toolExitCode: null,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const testArgs: string[] = [
            ...profile.pinnedFlags,
            `-tags=${profile.buildTags.join(',')}`,
            ...profile.selectedPackages,
          ];

          const testCmd = await runBoundedGoCommand(
            {
              executablePath: config.approvedTool.executablePath,
              approvedTool: config.approvedTool,
              executionBoundary: config.executionBoundary,
              ...(config.untrustedBoundary !== undefined
                ? { untrustedBoundary: config.untrustedBoundary }
                : {}),
              subcommand: 'test',
              args: testArgs,
              cwd: absModuleDir,
              env,
              scratchDir,
              timeoutMs: remTest,
              maxOutputBytes: effectiveBounds.maxOutputBytes,
            },
            runner,
          );
          recordCmdExit(toolExits, 'go.test.live', testCmd);

          const safeStdout = typeof testCmd.stdout === 'string' ? testCmd.stdout : '';
          const prefixSummary = parsePartialTaggedFailures(safeStdout);

          if (!isAffirmativelyCompleteGoCmd(testCmd)) {
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode:
                testCmd.timedOut === true
                  ? 'execution_timed_out'
                  : testCmd.outputTruncated === true
                    ? 'output_truncated'
                    : 'execution_interrupted',
              observedToolchainVersion: observedVersion,
              sessionBindingDigest,
              partialCounts: {
                passed: prefixSummary.passed,
                failed: prefixSummary.failed,
                skipped: prefixSummary.skipped,
              },
              partialFailedCases: prefixSummary.failedCaseKeys,
              partialBuildFailedPackages: prefixSummary.buildFailedPackages,
              observedCaseOutcomes: prefixSummary.observedCaseOutcomes,
              toolExitCode:
                typeof testCmd.exitCode === 'number' && Number.isInteger(testCmd.exitCode)
                  ? testCmd.exitCode
                  : null,
              validatorExitCode: null,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const validation = validateGoTestResults({
            stdout: testCmd.stdout,
            goToolExitCode: testCmd.exitCode,
            goToolSignal: testCmd.signal,
            goToolTimedOut: testCmd.timedOut,
            expectedPackages: config.expectedPackages,
            requiredCases,
            ...(config.approvedSkips !== undefined ? { approvedSkips: config.approvedSkips } : {}),
            requireUncached: true,
            requireExecutedTests: true,
          });
          const validatorExits: GoToolExitStatus[] = [
            { tool: 'go-json-validator', exitCode: validation.validatorExitCode },
          ];

          if (!validation.valid) {
            let diagnosticCode: GoLiveDiagnosticCode = 'validation_failed';
            if (validation.violations.includes('build_failed')) {
              diagnosticCode = 'build_failed';
            } else if (validation.violations.includes('cached_package')) {
              diagnosticCode = 'cached_test_output';
            } else if (validation.violations.includes('failed_case')) {
              diagnosticCode = 'test_failed';
            } else if (validation.violations.includes('go_tool_exit_missing')) {
              diagnosticCode = 'unknown_exit_status';
            }
            const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: validation.outcome,
              reason: validation.reason,
              diagnosticCode,
              observedToolchainVersion: observedVersion,
              sessionBindingDigest,
              validation,
              observedCaseOutcomes: prefixSummary.observedCaseOutcomes,
              toolExitCode: testCmd.exitCode,
              validatorExitCode: validation.validatorExitCode,
              toolExits,
              validatorExits,
            };
            execInner = res;
            return res;
          }

          const res: Omit<InnerTagged, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
            outcome: 'pass',
            reason: 'verified_pass',
            diagnosticCode: 'ok',
            observedToolchainVersion: observedVersion,
            sessionBindingDigest,
            validation,
            observedCaseOutcomes: prefixSummary.observedCaseOutcomes,
            toolExitCode: testCmd.exitCode,
            validatorExitCode: validation.validatorExitCode,
            toolExits,
            validatorExits,
          };
          execInner = res;
          return res;
        },
      });

      // Verify full-lifecycle immutability (before fixture start through after teardown).
      const afterSnapshot = snapshotModuleSourceDigests(absModuleDir);
      const sourceImmutability = verifySourceImmutable(beforeSnapshot, afterSnapshot);
      let manifestInputsImmutable = true;
      try {
        verifyAndObserveModuleDigests(
          canonicalRepoRoot,
          resolvedModule,
          config.moduleDigests,
          options.preparedDepsMetadata,
        );
      } catch {
        manifestInputsImmutable = false;
      }

      lastFixturesCleanedUp = session.fixturesCleanedUp;
      lastHandles = session.handles;
      lastLoopbackIsolated = session.loopbackIsolated;

      if (!sourceImmutability.immutable || !manifestInputsImmutable) {
        const base = execInner ?? session.value;
        const inner: InnerTagged = {
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
          diagnosticCode: 'source_mutated',
          handles: session.handles,
          loopbackIsolated: session.loopbackIsolated,
          fixturesCleanedUp: session.fixturesCleanedUp,
          ...(base?.validation !== undefined ? { validation: base.validation } : {}),
          ...(base?.partialCounts !== undefined ? { partialCounts: base.partialCounts } : {}),
          ...(base?.partialFailedCases !== undefined
            ? { partialFailedCases: base.partialFailedCases }
            : {}),
          ...(base?.observedToolchainVersion !== undefined
            ? { observedToolchainVersion: base.observedToolchainVersion }
            : {}),
          ...(base?.sessionBindingDigest !== undefined
            ? { sessionBindingDigest: base.sessionBindingDigest }
            : {}),
          toolExitCode: base?.toolExitCode ?? null,
          validatorExitCode: 1,
          toolExits: [...(base?.toolExits ?? [])],
          validatorExits: [
            ...(base?.validatorExits ?? []),
            { tool: 'source-immutability', exitCode: 1 },
          ],
          sourceImmutability,
        };
        observedInner = inner;
        return inner;
      }

      if (!session.ok || session.value === undefined) {
        const inner: InnerTagged = {
          outcome: session.failure!.outcome,
          reason: session.failure!.reason,
          diagnosticCode: session.failure!.diagnosticCode,
          handles: session.handles,
          loopbackIsolated: session.loopbackIsolated,
          fixturesCleanedUp: session.fixturesCleanedUp,
          toolExitCode: null,
          validatorExitCode: null,
          toolExits: [],
          validatorExits: [],
          sourceImmutability,
        };
        observedInner = inner;
        return inner;
      }

      const inner: InnerTagged = {
        ...session.value,
        handles: session.handles,
        loopbackIsolated: session.loopbackIsolated,
        fixturesCleanedUp: session.fixturesCleanedUp,
        sourceImmutability,
      };
      observedInner = inner;
      return inner;
    },
  );

  if (!scratchResult.ok) {
    const diag: GoLiveDiagnosticCode =
      scratchResult.diagnosticCode === 'scratch_cleanup_failed'
        ? 'scratch_cleanup_failed'
        : scratchResult.diagnosticCode === 'scratch_inside_checkout'
          ? 'scratch_inside_checkout'
          : 'scratch_unavailable';
    if (observedInner !== undefined) {
      return finalize({
        ...observedInner,
        scratchCleanedUp: scratchResult.cleanedUp,
        cleanupFailure: {
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          diagnosticCode: diag,
        },
      });
    }
    return finalize({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: diag,
      handles: lastHandles,
      loopbackIsolated: lastLoopbackIsolated,
      fixturesCleanedUp: lastFixturesCleanedUp,
      scratchCleanedUp: scratchResult.cleanedUp,
      toolExitCode: null,
      validatorExitCode: null,
      toolExits: [],
      validatorExits: [],
    });
  }

  return finalize({
    ...scratchResult.value,
    scratchCleanedUp: scratchResult.cleanedUp,
  });
}

interface ParsedQuoteOutcome {
  readonly valid: boolean;
  readonly invalidReason?: 'quote_invalid_report' | 'quote_unexpected_case';
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
  readonly cases: readonly LiveQuoteCaseResult[];
}

function validateQuoteRunOutcome(
  raw: unknown,
  expectedCaseIds: readonly string[],
  maxOutputBytes: number,
): ParsedQuoteOutcome {
  if (!isPlainObject(raw)) {
    return {
      valid: false,
      invalidReason: 'quote_invalid_report',
      exitCode: null,
      signal: null,
      timedOut: false,
      outputTruncated: false,
      cases: [],
    };
  }

  const exitCode = raw.exitCode;
  const exitValid =
    exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode));
  const signal = raw.signal;
  const signalValid =
    signal === undefined ||
    signal === null ||
    (typeof signal === 'string' && SAFE_TOKEN_PATTERN.test(signal));
  const timedOut = raw.timedOut;
  const timedOutValid = timedOut === undefined || typeof timedOut === 'boolean';
  const outputTruncatedFlag = raw.outputTruncated;
  const outputTruncatedValid =
    outputTruncatedFlag === undefined || typeof outputTruncatedFlag === 'boolean';

  const stdoutValid = raw.stdout === undefined || typeof raw.stdout === 'string';
  const stderrValid = raw.stderr === undefined || typeof raw.stderr === 'string';
  const stdoutBytes = typeof raw.stdout === 'string' ? Buffer.byteLength(raw.stdout, 'utf8') : 0;
  const stderrBytes = typeof raw.stderr === 'string' ? Buffer.byteLength(raw.stderr, 'utf8') : 0;

  const expectedSet = new Set(expectedCaseIds);
  const seen = new Set<string>();
  const validCases: LiveQuoteCaseResult[] = [];
  let reportInvalid = !stdoutValid || !stderrValid;
  let hasUnexpected = false;
  let totalDetailBytes = 0;

  if (Array.isArray(raw.cases)) {
    for (const entry of raw.cases) {
      if (!isPlainObject(entry)) {
        reportInvalid = true;
        continue;
      }
      const { caseId, passed, skipped, detail } = entry;
      if (typeof detail === 'string') {
        totalDetailBytes += Buffer.byteLength(detail, 'utf8');
      }
      if (
        typeof caseId !== 'string' ||
        !SAFE_TOKEN_PATTERN.test(caseId) ||
        typeof passed !== 'boolean' ||
        (skipped !== undefined && typeof skipped !== 'boolean') ||
        (detail !== undefined && typeof detail !== 'string')
      ) {
        reportInvalid = true;
        continue;
      }
      if (passed === true && skipped === true) {
        reportInvalid = true;
        continue;
      }
      if (seen.has(caseId)) {
        reportInvalid = true;
        continue;
      }
      seen.add(caseId);
      if (!expectedSet.has(caseId)) {
        hasUnexpected = true;
      }
      validCases.push({
        caseId,
        passed,
        ...(skipped !== undefined ? { skipped } : {}),
      });
    }
  } else {
    reportInvalid = true;
  }

  const combinedBytes = stdoutBytes + stderrBytes + totalDetailBytes;
  const outputTruncated = outputTruncatedFlag === true || combinedBytes > maxOutputBytes;

  if (
    !exitValid ||
    !signalValid ||
    !timedOutValid ||
    !outputTruncatedValid ||
    !Array.isArray(raw.cases)
  ) {
    return {
      valid: false,
      invalidReason: 'quote_invalid_report',
      exitCode: exitValid ? (exitCode as number | null) : null,
      signal: signalValid && typeof signal === 'string' ? (signal as NodeJS.Signals) : null,
      timedOut: timedOut === true,
      outputTruncated,
      cases: validCases,
    };
  }

  if (reportInvalid) {
    return {
      valid: false,
      invalidReason: 'quote_invalid_report',
      exitCode: exitCode as number | null,
      signal: typeof signal === 'string' ? (signal as NodeJS.Signals) : null,
      timedOut: timedOut === true,
      outputTruncated,
      cases: validCases,
    };
  }

  if (hasUnexpected) {
    return {
      valid: false,
      invalidReason: 'quote_unexpected_case',
      exitCode: exitCode as number | null,
      signal: typeof signal === 'string' ? (signal as NodeJS.Signals) : null,
      timedOut: timedOut === true,
      outputTruncated,
      cases: validCases,
    };
  }

  return {
    valid: true,
    exitCode: exitCode as number | null,
    signal: typeof signal === 'string' ? (signal as NodeJS.Signals) : null,
    timedOut: timedOut === true,
    outputTruncated,
    cases: validCases,
  };
}

/**
 * Execute the separate G6 live-quote verification check against healthy
 * loopback ephemeral DB, synthetic auth, and local routing fixtures.
 */
export async function runGoLiveQuoteCheck(
  checkInput: VerificationCheckInput,
  config: GoLiveQuoteCheckConfig,
  options: GoLiveQuoteCheckOptions,
): Promise<GoLiveQuoteCheckResult> {
  const effectiveBounds = resolveEffectiveBounds(
    config.resourceBounds,
    config.timeoutMs,
    config.maxOutputBytes,
  );
  const profile = createGoLiveQuoteProfile(config);
  validateCheckInputMatchesManifest(
    checkInput,
    profile.manifest,
    'live_quote',
    options.expectedManifest,
  );

  const canonicalRepoRoot = canonicalizeRepoRoot(config.repoRoot);
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: canonicalRepoRoot,
  });
  const absModuleDir =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  if (!isPathInside(canonicalRepoRoot, absModuleDir)) {
    throw forbidden('moduleRoot escaped repository root');
  }
  verifyAndObserveModuleDigests(
    canonicalRepoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );
  const effectiveCheckoutRoots = buildEffectiveCheckoutRoots(
    canonicalRepoRoot,
    absModuleDir,
    config.checkoutRoots,
  );

  const deadlineAt = performance.now() + effectiveBounds.timeoutMs;

  interface InnerQuote {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoLiveDiagnosticCode;
    handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    loopbackIsolated: boolean;
    fixturesCleanedUp: boolean;
    runnerExitCode: number | null;
    quoteCases: readonly LiveQuoteCaseResult[];
    toolExits: GoToolExitStatus[];
    validatorExits: GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
  }

  const finalize = (params: {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoLiveDiagnosticCode;
    handles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>>;
    loopbackIsolated: boolean;
    fixturesCleanedUp: boolean;
    scratchCleanedUp: boolean;
    runnerExitCode: number | null;
    quoteCases: readonly LiveQuoteCaseResult[];
    toolExits: readonly GoToolExitStatus[];
    validatorExits: readonly GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
    cleanupFailure?: {
      readonly outcome: 'unavailable';
      readonly reason: 'runtime_unavailable';
      readonly diagnosticCode: GoLiveDiagnosticCode;
    };
  }): GoLiveQuoteCheckResult => {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const c of params.quoteCases) {
      if (c.skipped === true) skipped += 1;
      else if (c.passed === true) passed += 1;
      else failed += 1;
    }

    const hasObservedProductFailure = params.outcome === 'assertion_failure' || failed > 0;

    let outcome = params.outcome;
    let reason = params.reason;
    let diagnosticCode = params.diagnosticCode;
    let isRetainedProductFailureOverride = false;

    const cleanupObs: Array<{
      outcome: VerificationOutcome;
      reason: VerificationReason;
      diagnosticCode: GoLiveDiagnosticCode;
    }> = [];
    if (!params.fixturesCleanedUp) {
      cleanupObs.push({
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        diagnosticCode: 'fixture_cleanup_failed',
      });
    }
    if (params.cleanupFailure) {
      cleanupObs.push(params.cleanupFailure);
    }

    if (
      hasObservedProductFailure &&
      (params.outcome === 'unknown' || params.outcome === 'unavailable' || cleanupObs.length > 0)
    ) {
      const agg = aggregateVerificationObservations([
        {
          outcome: 'assertion_failure',
          reason: params.outcome === 'assertion_failure' ? params.reason : 'assertion_failed',
          trusted: true,
          evidenceDigest: sha256Hex('retained-quote-failure'),
        },
        ...(params.outcome === 'unknown' || params.outcome === 'unavailable'
          ? [
              {
                outcome: params.outcome,
                reason: params.reason,
                trusted: true,
                evidenceDigest: sha256Hex(params.diagnosticCode),
              },
            ]
          : []),
        ...cleanupObs.map((c) => ({
          outcome: c.outcome,
          reason: c.reason,
          trusted: true,
          evidenceDigest: sha256Hex(c.diagnosticCode),
        })),
      ]);
      outcome = agg.outcome;
      reason = agg.reason;
      isRetainedProductFailureOverride = agg.isRetainedProductFailure;
      diagnosticCode = params.diagnosticCode;
    } else if (cleanupObs.length > 0 && params.outcome === 'pass') {
      const firstCleanup = cleanupObs[0]!;
      outcome = firstCleanup.outcome;
      reason = firstCleanup.reason;
      diagnosticCode = firstCleanup.diagnosticCode;
    }

    const retainObservedCounts =
      outcome !== 'unavailable' || hasObservedProductFailure || isRetainedProductFailureOverride;
    const counts = retainObservedCounts
      ? { passed, failed, skipped }
      : { passed: 0, failed: 0, skipped: 0 };

    const sourceImmutable = params.sourceImmutability?.immutable !== false;
    const observationDigest = computeQuoteObservationDigest({
      outcome,
      reason,
      diagnosticCode,
      runnerExitCode: params.runnerExitCode,
      quoteCases: params.quoteCases,
      sourceImmutable,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
    });

    const evidence = buildLiveEvidence({
      config,
      profile,
      handles: params.handles,
      loopbackIsolated: params.loopbackIsolated,
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
      diagnosticCode,
      selectedCases: profile.quoteCases,
      counts,
      toolExits: params.toolExits,
      validatorExits: params.validatorExits,
      observationDigest,
    });

    const built = buildGoVerificationResult({
      checkInput,
      outcome,
      reason,
      trusted: true,
      evidence,
      requireValidatorExits: outcome === 'pass',
    });

    const verification: GoVerificationResultBundle =
      isRetainedProductFailureOverride && !built.classification.isRetainedProductFailure
        ? {
            ...built,
            classification: {
              ...built.classification,
              isRetainedProductFailure: true,
              isRetryableUnavailable: false,
              isFailClosed: true,
            },
          }
        : built;

    return {
      verification,
      diagnosticCode,
      runnerExitCode: params.runnerExitCode,
      quoteCases: params.quoteCases,
      ...(params.sourceImmutability !== undefined
        ? { sourceImmutability: params.sourceImmutability }
        : {}),
      fixturesCleanedUp: params.fixturesCleanedUp,
      scratchCleanedUp: params.scratchCleanedUp,
    };
  };

  let lastFixturesCleanedUp = true;
  let lastHandles: Partial<Record<GoLiveFixtureKind, GoLiveFixtureHandle>> = {};
  let lastLoopbackIsolated = true;
  let observedInner: InnerQuote | undefined;

  const scratchResult = await withDisposableScratch<InnerQuote>(
    {
      scratchBaseDir: config.scratchBaseDir,
      checkoutRoots: effectiveCheckoutRoots,
      prefix: 'postbox-go-quote-',
      ...(options.scratchFs !== undefined ? { fs: options.scratchFs } : {}),
    },
    async (scratchDir) => {
      const beforeSnapshot = snapshotModuleSourceDigests(absModuleDir);
      let execInner:
        Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> | undefined;

      const session = await withEphemeralFixtures({
        adapter: options.fixtures,
        scratchDir,
        pinnedFixtureVersions: profile.pinnedFixtureVersions,
        timeoutMs: effectiveBounds.timeoutMs,
        deadlineAt,
        execute: async (fixtures, currentDeadlineAt) => {
          const remQuote = remainingDeadlineMs(currentDeadlineAt);
          if (remQuote <= 0) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              runnerExitCode: null,
              quoteCases: [],
              toolExits: [],
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const quoteSettlement = await runBoundedPromise(remQuote, (signal) =>
            options.quoteRunner.runQuotes({
              scratchDir,
              fixtures,
              quoteCases: profile.quoteCases,
              pinnedFixtureVersions: profile.pinnedFixtureVersions,
              signal,
            }),
          );

          if (quoteSettlement.timedOut) {
            const lateParsed =
              quoteSettlement.value !== undefined
                ? validateQuoteRunOutcome(
                    quoteSettlement.value,
                    profile.quoteCases,
                    effectiveBounds.maxOutputBytes,
                  )
                : undefined;
            const toolExits: GoToolExitStatus[] = [];
            if (lateParsed !== undefined) {
              recordToolExit(
                toolExits,
                'live-quote-runner',
                lateParsed.exitCode,
                lateParsed.signal,
                true,
              );
            }
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'execution_timed_out',
              runnerExitCode: lateParsed?.exitCode ?? null,
              quoteCases: lateParsed?.cases ?? [],
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          if (!quoteSettlement.ok) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              diagnosticCode: 'quote_runner_failed',
              runnerExitCode: null,
              quoteCases: [],
              toolExits: [],
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          const parsed = validateQuoteRunOutcome(
            quoteSettlement.value,
            profile.quoteCases,
            effectiveBounds.maxOutputBytes,
          );
          const toolExits: GoToolExitStatus[] = [];
          recordToolExit(
            toolExits,
            'live-quote-runner',
            parsed.exitCode,
            parsed.signal,
            parsed.timedOut,
          );

          if (parsed.timedOut || parsed.signal !== null || parsed.exitCode === null) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: parsed.timedOut ? 'execution_timed_out' : 'unknown_exit_status',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          if (parsed.outputTruncated) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'output_truncated',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [],
            };
            execInner = res;
            return res;
          }

          if (!parsed.valid) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: parsed.invalidReason ?? 'quote_invalid_report',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [{ tool: 'live-quote-validator', exitCode: 1 }],
            };
            execInner = res;
            return res;
          }

          if (parsed.cases.length === 0) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              diagnosticCode: 'quote_zero_cases',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [{ tool: 'live-quote-validator', exitCode: 1 }],
            };
            execInner = res;
            return res;
          }

          const observedIds = new Set(parsed.cases.map((c) => c.caseId));
          const hasMissing = profile.quoteCases.some((id) => !observedIds.has(id));
          if (hasMissing) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'quote_missing_case',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [{ tool: 'live-quote-validator', exitCode: 1 }],
            };
            execInner = res;
            return res;
          }

          if (parsed.cases.some((c) => c.skipped === true)) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              diagnosticCode: 'quote_skipped_case',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [{ tool: 'live-quote-validator', exitCode: 1 }],
            };
            execInner = res;
            return res;
          }

          if (parsed.exitCode !== 0 || parsed.cases.some((c) => c.passed !== true)) {
            const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              diagnosticCode: 'quote_assertion_failed',
              runnerExitCode: parsed.exitCode,
              quoteCases: parsed.cases,
              toolExits,
              validatorExits: [
                {
                  tool: 'live-quote-validator',
                  exitCode: parsed.cases.some((c) => c.passed !== true) ? 1 : 0,
                },
              ],
            };
            execInner = res;
            return res;
          }

          const res: Omit<InnerQuote, 'handles' | 'loopbackIsolated' | 'fixturesCleanedUp'> = {
            outcome: 'pass',
            reason: 'verified_pass',
            diagnosticCode: 'ok',
            runnerExitCode: parsed.exitCode,
            quoteCases: parsed.cases,
            toolExits,
            validatorExits: [{ tool: 'live-quote-validator', exitCode: 0 }],
          };
          execInner = res;
          return res;
        },
      });

      // Verify full-lifecycle immutability (before fixture start through after teardown).
      const afterSnapshot = snapshotModuleSourceDigests(absModuleDir);
      const sourceImmutability = verifySourceImmutable(beforeSnapshot, afterSnapshot);
      let manifestInputsImmutable = true;
      try {
        verifyAndObserveModuleDigests(
          canonicalRepoRoot,
          resolvedModule,
          config.moduleDigests,
          options.preparedDepsMetadata,
        );
      } catch {
        manifestInputsImmutable = false;
      }

      lastFixturesCleanedUp = session.fixturesCleanedUp;
      lastHandles = session.handles;
      lastLoopbackIsolated = session.loopbackIsolated;

      if (!sourceImmutability.immutable || !manifestInputsImmutable) {
        const base = execInner ?? session.value;
        const inner: InnerQuote = {
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
          diagnosticCode: 'source_mutated',
          handles: session.handles,
          loopbackIsolated: session.loopbackIsolated,
          fixturesCleanedUp: session.fixturesCleanedUp,
          runnerExitCode: base?.runnerExitCode ?? null,
          quoteCases: base?.quoteCases ?? [],
          toolExits: [...(base?.toolExits ?? [])],
          validatorExits: [
            ...(base?.validatorExits ?? []),
            { tool: 'source-immutability', exitCode: 1 },
          ],
          sourceImmutability,
        };
        observedInner = inner;
        return inner;
      }

      if (!session.ok || session.value === undefined) {
        const inner: InnerQuote = {
          outcome: session.failure!.outcome,
          reason: session.failure!.reason,
          diagnosticCode: session.failure!.diagnosticCode,
          handles: session.handles,
          loopbackIsolated: session.loopbackIsolated,
          fixturesCleanedUp: session.fixturesCleanedUp,
          runnerExitCode: null,
          quoteCases: [],
          toolExits: [],
          validatorExits: [],
          sourceImmutability,
        };
        observedInner = inner;
        return inner;
      }

      const inner: InnerQuote = {
        ...session.value,
        handles: session.handles,
        loopbackIsolated: session.loopbackIsolated,
        fixturesCleanedUp: session.fixturesCleanedUp,
        sourceImmutability,
      };
      observedInner = inner;
      return inner;
    },
  );

  if (!scratchResult.ok) {
    const diag: GoLiveDiagnosticCode =
      scratchResult.diagnosticCode === 'scratch_cleanup_failed'
        ? 'scratch_cleanup_failed'
        : scratchResult.diagnosticCode === 'scratch_inside_checkout'
          ? 'scratch_inside_checkout'
          : 'scratch_unavailable';
    if (observedInner !== undefined) {
      return finalize({
        ...observedInner,
        scratchCleanedUp: scratchResult.cleanedUp,
        cleanupFailure: {
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          diagnosticCode: diag,
        },
      });
    }
    return finalize({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: diag,
      handles: lastHandles,
      loopbackIsolated: lastLoopbackIsolated,
      fixturesCleanedUp: lastFixturesCleanedUp,
      scratchCleanedUp: scratchResult.cleanedUp,
      runnerExitCode: null,
      quoteCases: [],
      toolExits: [],
      validatorExits: [],
    });
  }

  return finalize({
    ...scratchResult.value,
    scratchCleanedUp: scratchResult.cleanedUp,
  });
}

function findExecutableOnPath(binaryName: string, pathEnv: string | undefined): string | undefined {
  if (!pathEnv) return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, binaryName);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch {
      // keep scanning
    }
  }
  return undefined;
}

/**
 * Inspect local PATH for optional G6 ephemeral DB (`postgres`) and local
 * routing (`osrm-routed`) binaries without using host container sockets or
 * falling back to external traffic. Reports unmet prerequisites honestly.
 */
export function checkRealLiveServicePrerequisites(options?: {
  readonly pathEnv?: string;
}): RealLiveServicePrerequisitesResult {
  const pathEnv = options?.pathEnv ?? process.env.PATH;
  const postgresPath = findExecutableOnPath('postgres', pathEnv);
  const routingBinaryPath = findExecutableOnPath('osrm-routed', pathEnv);

  const missing: string[] = [];
  if (!postgresPath) missing.push('postgres');
  if (!routingBinaryPath) missing.push('osrm-routed');

  return {
    available: missing.length === 0,
    missing,
    details: {
      ...(postgresPath !== undefined ? { postgresPath } : {}),
      ...(routingBinaryPath !== undefined ? { routingBinaryPath } : {}),
    },
  };
}
