import { createHash, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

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

export const DEFAULT_GO_G5_CORE_CHECK_ID = 'go.g5-business-core';
export const DEFAULT_GO_G5_SELECTED_CHECK_ID = 'go.g5-business-selected';
export const DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID = 'go.g5-business-full-matrix';
export const DEFAULT_GO_G5_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G5_PROBE_REF = 'go-g5-probe';
export const DEFAULT_GO_G5_EXECUTOR_REF = 'go-g5-exec';
export const DEFAULT_GO_G5_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';

const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_COMPONENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SAFE_FIXTURE_TOKEN_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const RESERVED_FIXTURE_VERSION_KEYS: ReadonlySet<string> = new Set([
  'businessMode',
  'fullMatrix',
  'inventoryRef',
  'runnerRef',
  'shardCount',
  'g5ObservationDigest',
]);

const DEFAULT_GO_G5_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 30_000,
  memoryMb: 2_048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_GO_G5_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g5_business_profile',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

export type GoBusinessExecutionMode = 'core' | 'selected_shards' | 'full_matrix';

export type GoBusinessDiagnosticCode =
  | 'ok'
  | 'sandbox_denied'
  | 'scratch_inside_checkout'
  | 'scratch_unavailable'
  | 'inventory_unavailable'
  | 'inventory_exit_nonzero'
  | 'inventory_invalid'
  | 'fixture_version_mismatch'
  | 'empty_shard_selection'
  | 'absent_shard'
  | 'runner_unavailable'
  | 'runner_exit_nonzero'
  | 'missing_scenario_report'
  | 'shard_report_invalid'
  | 'scenario_failed'
  | 'missing_scenario'
  | 'unapproved_skip'
  | 'source_mutated'
  | 'output_truncated'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'unknown_exit_status'
  | 'cleanup_failed';

export interface BusinessShardInventoryEntry {
  readonly shardId: string;
  readonly isCore?: boolean;
  readonly expectedScenarios: readonly string[];
}

export interface BusinessInventoryContext {
  readonly mode: GoBusinessExecutionMode;
  readonly moduleRoot: string;
  readonly scratchDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export type BusinessInventoryResponse =
  | {
      readonly status: 'ok';
      readonly exitCode: number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly timedOut?: boolean;
      readonly reaped: boolean;
      readonly outputTruncated?: boolean;
      readonly spawnErrorCode?: string;
      readonly shards: readonly BusinessShardInventoryEntry[];
      readonly fixtureVersions?: Readonly<Record<string, string>>;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | {
      readonly status: 'unavailable';
      readonly reason?: 'runtime_unavailable' | 'fixture_unavailable' | 'sandbox_denied';
      readonly errorCode?: string;
      readonly message?: string;
      readonly exitCode?: number | null;
      readonly signal?: NodeJS.Signals | null;
      readonly timedOut?: boolean;
      readonly reaped?: boolean;
      readonly fixtureVersions?: Readonly<Record<string, string>>;
    };

export interface BusinessInventoryAdapter {
  readonly inventoryRef: string;
  listInventory(ctx: BusinessInventoryContext): Promise<BusinessInventoryResponse>;
}

export interface BusinessScenarioResult {
  readonly id: string;
  readonly status: 'passed' | 'failed' | 'skipped';
  readonly reason?: string;
  readonly error?: string;
}

export interface BusinessShardRunnerContext {
  readonly mode: GoBusinessExecutionMode;
  readonly shardId: string;
  readonly expectedScenarios: readonly string[];
  readonly approvedSkipIds: readonly string[];
  readonly moduleRoot: string;
  readonly scratchDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

export interface BusinessShardRunResult {
  readonly exitCode: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly reaped: boolean;
  readonly outputTruncated: boolean;
  readonly spawnErrorCode?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly scenarios?: readonly BusinessScenarioResult[];
  readonly report?: {
    readonly valid: boolean;
    readonly reason?: VerificationReason;
    readonly fixtureVersions?: Readonly<Record<string, string>>;
  };
}

export interface BusinessShardRunnerAdapter {
  readonly runnerRef: string;
  runShard(ctx: BusinessShardRunnerContext): Promise<BusinessShardRunResult>;
}

export interface GoBusinessProfileConfig {
  readonly checkId?: string;
  readonly fullMatrixCheckId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network?: ProfileNetworkMode;
  readonly mode: GoBusinessExecutionMode;
  readonly coreShards?: readonly string[];
  readonly selectedShards?: readonly string[];
  readonly inventoryRef: string;
  readonly runnerRef: string;
  readonly approvedSkipIds?: readonly string[];
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly moduleDigests?: GoModuleDigests;
  readonly toolchain: GoToolchainConfig;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoBusinessConfig {
  readonly repoRoot: string;
  readonly checkoutRoots?: readonly string[];
  readonly scratchBaseDir: string;
  readonly checkId?: string;
  readonly fullMatrixCheckId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network?: ProfileNetworkMode;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly mode: GoBusinessExecutionMode;
  readonly coreShards?: readonly string[];
  readonly selectedShards?: readonly string[];
  readonly inventoryRef: string;
  readonly runnerRef: string;
  readonly approvedSkipIds?: readonly string[];
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly moduleDigests: GoModuleDigests;
  readonly toolchain: GoToolchainConfig;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
  readonly inheritedPath?: string;
}

export interface GoBusinessRunOptions {
  readonly inventoryAdapter: BusinessInventoryAdapter;
  readonly runnerAdapter: BusinessShardRunnerAdapter;
  readonly expectedManifest?: ApprovedProfileManifest;
  readonly scratchFs?: GoScratchFs;
  readonly timeoutMs?: number;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
}

export interface GoBusinessScenarioCounts {
  readonly passed: number;
  readonly failed: number;
  readonly approvedSkipped: number;
  readonly unapprovedSkipped: number;
  readonly missing: number;
}

export interface GoBusinessCheckResult {
  readonly mode: GoBusinessExecutionMode;
  readonly fullMatrix: boolean;
  readonly requestedShards: readonly string[];
  readonly executedShards: readonly string[];
  readonly missingShards: readonly string[];
  readonly expectedScenarios: readonly string[];
  readonly passedScenarios: readonly string[];
  readonly failedScenarios: readonly string[];
  readonly approvedSkippedScenarios: readonly string[];
  readonly unapprovedSkippedScenarios: readonly string[];
  readonly missingScenarios: readonly string[];
  readonly counts: GoBusinessScenarioCounts;
  readonly scratchCleanedUp: boolean;
  readonly cleanupFailed: boolean;
  readonly sourceImmutable: boolean;
  readonly observationDigest: string;
  readonly diagnosticCode: GoBusinessDiagnosticCode;
  readonly overall: GoVerificationResultBundle;
}

interface ObservationEntry {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoBusinessDiagnosticCode;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function sortStrings(values: readonly string[]): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function uniqueSorted(values: readonly string[]): string[] {
  return sortStrings([...new Set(values)]);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function assertSafeComponentId(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    CONTROL_CHARS.test(value) ||
    !SAFE_COMPONENT_ID_PATTERN.test(value) ||
    value.includes('..') ||
    value.includes(':')
  ) {
    throw new PostboxError('INVALID_BODY', `${label} must be a safe colon-free identifier token`);
  }
  return value;
}

function assertSafeId(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    CONTROL_CHARS.test(value) ||
    !SAFE_ID_PATTERN.test(value) ||
    value.includes('..')
  ) {
    throw new PostboxError('INVALID_BODY', `${label} must be a safe identifier token`);
  }
  return value;
}

function assertSafeIdList(values: readonly string[] | undefined, label: string): string[] {
  if (values === undefined) {
    return [];
  }
  if (!Array.isArray(values)) {
    throw new PostboxError('INVALID_BODY', `${label} must be an array of safe identifiers`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const clean = assertSafeId(item, label);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return sortStrings(out);
}

function assertFixtureVersions(
  versions: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (versions === undefined) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const key of sortStrings(Object.keys(versions))) {
    if (RESERVED_FIXTURE_VERSION_KEYS.has(key)) {
      throw new PostboxError('FORBIDDEN', `fixtureVersions key "${key}" is reserved by G5 policy`);
    }
    const val = versions[key];
    if (
      typeof key !== 'string' ||
      !SAFE_FIXTURE_TOKEN_PATTERN.test(key) ||
      typeof val !== 'string' ||
      val.length === 0 ||
      !SAFE_FIXTURE_TOKEN_PATTERN.test(val)
    ) {
      throw new PostboxError('INVALID_BODY', `fixtureVersions["${key}"] must be a safe token`);
    }
    out[key] = val;
  }
  return out;
}

function reconcileFixtureVersions(params: {
  readonly pinned: Readonly<Record<string, string>>;
  readonly observed: Record<string, string>;
  readonly incoming: unknown;
}): boolean {
  if (params.incoming === undefined) return true;
  if (!isPlainObject(params.incoming)) return false;
  let ok = true;
  for (const key of sortStrings(Object.keys(params.incoming))) {
    if (RESERVED_FIXTURE_VERSION_KEYS.has(key)) continue;
    const val = params.incoming[key];
    if (
      !SAFE_FIXTURE_TOKEN_PATTERN.test(key) ||
      typeof val !== 'string' ||
      val.length === 0 ||
      !SAFE_FIXTURE_TOKEN_PATTERN.test(val)
    ) {
      ok = false;
      continue;
    }
    if (Object.hasOwn(params.pinned, key) && params.pinned[key] !== val) {
      ok = false;
      continue;
    }
    if (Object.hasOwn(params.observed, key) && params.observed[key] !== val) {
      ok = false;
      continue;
    }
    params.observed[key] = val;
  }
  return ok;
}

function defaultCheckIdForMode(mode: GoBusinessExecutionMode, fullMatrixCheckId?: string): string {
  if (mode === 'full_matrix') {
    return fullMatrixCheckId ?? DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID;
  }
  if (mode === 'selected_shards') {
    return DEFAULT_GO_G5_SELECTED_CHECK_ID;
  }
  return DEFAULT_GO_G5_CORE_CHECK_ID;
}

function looksLikeFullMatrixCheckId(checkId: string): boolean {
  const lower = checkId.toLowerCase();
  return lower.includes('full-matrix') || lower.includes('full_matrix');
}

function validateModeCheckIdSeparation(
  mode: GoBusinessExecutionMode,
  checkId: string,
  fullMatrixCheckId?: string,
): void {
  const resolvedFullMatrixId = fullMatrixCheckId ?? DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID;
  if (mode === 'full_matrix') {
    if (
      checkId === DEFAULT_GO_G5_CORE_CHECK_ID ||
      checkId === DEFAULT_GO_G5_SELECTED_CHECK_ID ||
      (fullMatrixCheckId !== undefined && checkId !== fullMatrixCheckId)
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        `full_matrix mode requires a dedicated checkId distinct from core/selected_shards (got "${checkId}")`,
      );
    }
    return;
  }
  if (checkId === resolvedFullMatrixId || looksLikeFullMatrixCheckId(checkId)) {
    throw new PostboxError(
      'FORBIDDEN',
      `mode "${mode}" cannot satisfy or impersonate full_matrix checkId "${checkId}"`,
    );
  }
}

function isPathInside(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isScratchExcludedFromCheckouts(
  scratchBaseDir: string,
  checkoutRoots: readonly string[],
): boolean {
  const absScratch = resolve(scratchBaseDir);
  let canonicalScratch: string;
  try {
    canonicalScratch = realpathSync(absScratch);
  } catch {
    return false;
  }
  for (const checkoutRoot of checkoutRoots) {
    const absCheckout = resolve(checkoutRoot);
    let canonicalCheckout: string;
    try {
      canonicalCheckout = realpathSync(absCheckout);
    } catch {
      canonicalCheckout = absCheckout;
    }
    if (isPathInside(canonicalCheckout, canonicalScratch)) {
      return false;
    }
  }
  return true;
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
  expected: GoModuleDigests,
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
): void {
  const absModuleRoot =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  if (!isPathInside(canonicalRepoRoot, absModuleRoot)) {
    throw new PostboxError('FORBIDDEN', 'moduleRoot escaped repository root');
  }
  const goMod = readRegularFileNoFollow(canonicalRepoRoot, join(absModuleRoot, 'go.mod'), false)!;
  const goSum = readRegularFileNoFollow(canonicalRepoRoot, join(absModuleRoot, 'go.sum'), true);
  let goWork: string | undefined;
  let goWorkSum: string | undefined;
  if (resolvedModule.workspaceFile !== undefined) {
    const absWork = resolve(canonicalRepoRoot, resolvedModule.workspaceFile);
    if (!isPathInside(canonicalRepoRoot, absWork)) {
      throw new PostboxError('FORBIDDEN', 'workspaceFile escaped repository root');
    }
    goWork = readRegularFileNoFollow(canonicalRepoRoot, absWork, false);
    goWorkSum = readRegularFileNoFollow(canonicalRepoRoot, `${absWork}.sum`, true);
  }
  if (expected.preparedDepsDigest !== undefined && observedPreparedDepsMetadata === undefined) {
    throw new PostboxError(
      'FORBIDDEN',
      'pinned preparedDepsDigest requires an observed preparedDepsMetadata snapshot',
    );
  }
  if (expected.preparedDepsDigest === undefined && observedPreparedDepsMetadata !== undefined) {
    throw new PostboxError(
      'FORBIDDEN',
      'unexpected preparedDepsMetadata supplied without pinned preparedDepsDigest',
    );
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
    throw new PostboxError('FORBIDDEN', 'observed Go module digests do not match pinned manifest');
  }
}

function buildScrubbedBusinessEnv(params: {
  readonly scratchDir: string;
  readonly config: GoBusinessConfig;
  readonly canonicalRepoRoot: string;
  readonly effectiveCheckoutRoots: readonly string[];
  readonly resolvedModule: ResolvedGoModuleWorkspace;
}): Readonly<Record<string, string>> {
  const safePath =
    typeof params.config.inheritedPath === 'string' &&
    params.config.inheritedPath.trim() !== '' &&
    !CONTROL_CHARS.test(params.config.inheritedPath)
      ? params.config.inheritedPath
      : '/usr/local/bin:/usr/bin:/bin';
  const cacheBaseEnv: Record<string, string | undefined> = { PATH: safePath };
  if (typeof process.env.XDG_CACHE_HOME === 'string' && process.env.XDG_CACHE_HOME.trim() !== '') {
    cacheBaseEnv.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
  }
  if (typeof process.env.HOME === 'string' && process.env.HOME.trim() !== '') {
    cacheBaseEnv.HOME = process.env.HOME;
  }
  return buildGoExecutionEnv(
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
      const elapsedNs = process.hrtime.bigint() - startNs;
      const exceeded = elapsedNs >= budgetNs;
      if (!settled) {
        settled = true;
        if (exceeded) controller.abort();
      }
      return { ok: true, value, timedOut: exceeded };
    },
    (error): BoundedSettlement<T> => {
      const elapsedNs = process.hrtime.bigint() - startNs;
      const exceeded = elapsedNs >= budgetNs;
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

function resolveEffectiveResourceBounds(config: GoBusinessConfig): ProfileResourceBounds {
  const base = config.resourceBounds ?? DEFAULT_GO_G5_RESOURCE_BOUNDS;
  if (config.timeoutMs !== undefined && config.timeoutMs > base.timeoutMs) {
    throw new PostboxError(
      'INVALID_BODY',
      'config.timeoutMs exceeds manifest resourceBounds.timeoutMs',
    );
  }
  if (config.maxOutputBytes !== undefined && config.maxOutputBytes > base.maxOutputBytes) {
    throw new PostboxError(
      'INVALID_BODY',
      'config.maxOutputBytes exceeds manifest resourceBounds.maxOutputBytes',
    );
  }
  return {
    ...base,
    timeoutMs: config.timeoutMs ?? base.timeoutMs,
    maxOutputBytes: config.maxOutputBytes ?? base.maxOutputBytes,
  };
}

function isApprovedSkipMatch(
  approvedSkipSet: ReadonlySet<string>,
  shardId: string,
  scenarioId: string,
): boolean {
  if (shardId.includes(':') || scenarioId.includes(':')) {
    return false;
  }
  return approvedSkipSet.has(`${shardId}:${scenarioId}`) || approvedSkipSet.has(scenarioId);
}

function aggregateObservationsWithRetention(
  observations: readonly ObservationEntry[],
  evidenceDigestHint: string,
): {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoBusinessDiagnosticCode;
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

/**
 * Build an approved #79 `ApprovedProfileManifest` for the generic Go G5
 * business suites profile, enforcing strict separation between `'core'`,
 * `'selected_shards'`, and opt-in `'full_matrix'` check IDs.
 */
export function createGoBusinessProfile(config: GoBusinessProfileConfig): ApprovedProfileManifest {
  if (
    config.mode !== 'core' &&
    config.mode !== 'selected_shards' &&
    config.mode !== 'full_matrix'
  ) {
    throw new PostboxError('INVALID_BODY', `invalid Go G5 execution mode: ${String(config.mode)}`);
  }
  const fullMatrixCheckId =
    config.fullMatrixCheckId !== undefined
      ? assertSafeId(config.fullMatrixCheckId, 'fullMatrixCheckId')
      : undefined;
  const checkId = assertSafeId(
    config.checkId ?? defaultCheckIdForMode(config.mode, fullMatrixCheckId),
    'checkId',
  );
  validateModeCheckIdSeparation(config.mode, checkId, fullMatrixCheckId);

  const inventoryRef = assertSafeId(config.inventoryRef, 'inventoryRef');
  const runnerRef = assertSafeId(config.runnerRef, 'runnerRef');
  const coreShards = assertSafeIdList(config.coreShards, 'coreShards');
  const selectedShards = assertSafeIdList(config.selectedShards, 'selectedShards');
  const approvedSkipIds = assertSafeIdList(config.approvedSkipIds, 'approvedSkipIds');

  if (config.mode === 'selected_shards' && selectedShards.length === 0) {
    throw new PostboxError(
      'INVALID_BODY',
      'selectedShards must be non-empty when mode is selected_shards',
    );
  }
  if (config.mode === 'full_matrix' && selectedShards.length > 0) {
    throw new PostboxError(
      'INVALID_BODY',
      'selectedShards must not restrict shards when mode is full_matrix',
    );
  }

  const network: ProfileNetworkMode = config.network ?? 'none';
  if (network !== 'none' && network !== 'loopback_isolated') {
    throw new PostboxError(
      'FORBIDDEN',
      `Go G5 business profile requires network=none or loopback_isolated (got "${network}")`,
    );
  }

  const callerFixtureVersions = assertFixtureVersions(config.fixtureVersions);
  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    mode: config.mode,
    fullMatrix: config.mode === 'full_matrix',
    inventoryRef,
    runnerRef,
    coreShards,
    selectedShards,
    approvedSkipIds,
  };
  if (fullMatrixCheckId !== undefined) {
    extraInputs.fullMatrixCheckId = fullMatrixCheckId;
  }

  return buildGoProfileManifest({
    checkId,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G5_PROFILE_VERSION,
    requiredCapabilities: config.requiredCapabilities ?? ['go', 'business_suites'],
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G5_RESOURCE_BOUNDS,
    network,
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G5_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G5_EXPECTED_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G5_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G5_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: config.toolchain,
    ...(config.moduleDigests !== undefined ? { moduleDigests: config.moduleDigests } : {}),
    fixtureVersions: {
      ...callerFixtureVersions,
      businessMode: config.mode,
      fullMatrix: config.mode === 'full_matrix' ? 'true' : 'false',
      inventoryRef,
      runnerRef,
    },
    extraInputs,
  });
}

/**
 * Derive the canonical pinned `ApprovedProfileManifest` directly from a
 * `GoBusinessConfig` so callers and runners bind identical manifest digests.
 */
export function createGoBusinessProfileFromConfig(
  config: GoBusinessConfig,
): ApprovedProfileManifest {
  return createGoBusinessProfile({
    ...(config.checkId !== undefined ? { checkId: config.checkId } : {}),
    ...(config.fullMatrixCheckId !== undefined
      ? { fullMatrixCheckId: config.fullMatrixCheckId }
      : {}),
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
    ...(config.network !== undefined ? { network: config.network } : {}),
    mode: config.mode,
    ...(config.coreShards !== undefined ? { coreShards: config.coreShards } : {}),
    ...(config.selectedShards !== undefined ? { selectedShards: config.selectedShards } : {}),
    inventoryRef: config.inventoryRef,
    runnerRef: config.runnerRef,
    ...(config.approvedSkipIds !== undefined ? { approvedSkipIds: config.approvedSkipIds } : {}),
    moduleConfig: config.moduleConfig,
    moduleDigests: config.moduleDigests,
    toolchain: config.toolchain,
    ...(config.fixtureVersions !== undefined ? { fixtureVersions: config.fixtureVersions } : {}),
  });
}

const ALLOWED_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  'runtime_unavailable',
  'fixture_unavailable',
  'sandbox_denied',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidExitCode(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value));
}

function isOptionalExitCode(value: unknown): value is number | null | undefined {
  return value === undefined || isValidExitCode(value);
}

function isOptionalSignal(value: unknown): value is NodeJS.Signals | null | undefined {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
  );
}

function isOptionalNonEmptyString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim() !== '');
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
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
      ...(signal !== undefined ? { signal } : {}),
      ...(timedOut !== undefined ? { timedOut } : {}),
    });
  }
}

function buildEvidencePayload(params: {
  readonly config: GoBusinessConfig;
  readonly resolvedModule: ResolvedGoModuleWorkspace;
  readonly moduleDigests: GoModuleDigests;
  readonly selectedCases: readonly string[];
  readonly fixtureVersions: Readonly<Record<string, string>>;
  readonly counts: GoCaseCounts;
  readonly toolExits: readonly GoToolExitStatus[];
  readonly validatorExits: readonly GoToolExitStatus[];
  readonly observationDigest: string;
}): GoEvidencePayload {
  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: params.config.toolchain.goVersion,
    goos: params.config.toolchain.goos,
    goarch: params.config.toolchain.goarch,
    cgoRequired: params.config.toolchain.cgoRequired,
    buildTags: [...params.config.toolchain.buildTags],
    extraFlags: [...params.config.toolchain.extraFlags],
    moduleRoot: params.resolvedModule.moduleRoot,
    workspaceMode: params.resolvedModule.workspaceMode,
    ...(params.resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: params.resolvedModule.workspaceFile }
      : {}),
    moduleDigests: params.moduleDigests,
    selectedPackages: [],
    selectedCases: [...params.selectedCases],
    fixtureVersions: {
      ...params.fixtureVersions,
      businessMode: params.config.mode,
      fullMatrix: params.config.mode === 'full_matrix' ? 'true' : 'false',
      inventoryRef: params.config.inventoryRef,
      runnerRef: params.config.runnerRef,
      g5ObservationDigest: params.observationDigest,
    },
    counts: params.counts,
    toolExits: [...params.toolExits],
    validatorExits: [...params.validatorExits],
  };
}

/**
 * Execute the generic Go G5 business suite verification flow:
 * 1. Validate pinned manifest identity, mode/checkId separation, and adapter refs.
 * 2. Run inventory inside disposable scratch outside immutable checkout with scrubbed env.
 * 3. Validate requested shard existence and non-empty selection.
 * 4. Execute only the requested shards and independently verify exit codes, reports,
 *    expected scenarios, approved vs unapproved skips, and source immutability.
 * 5. Guarantee scratch cleanup (failing closed on cleanup failure).
 */
export async function runGoBusinessCheck(
  input: VerificationCheckInput,
  config: GoBusinessConfig,
  options: GoBusinessRunOptions,
): Promise<GoBusinessCheckResult> {
  if (!conforms(sharedDefinition('VerificationCheckInput'), input)) {
    throw new PostboxError('INVALID_BODY', 'input does not conform to VerificationCheckInput');
  }

  const effectiveBounds = resolveEffectiveResourceBounds(config);
  const derivedManifest = createGoBusinessProfileFromConfig(config);
  const manifest = options.expectedManifest ?? derivedManifest;
  validateApprovedProfileManifest(manifest);

  if (
    manifest.profileDigest !== derivedManifest.profileDigest ||
    manifest.inputsDigest !== derivedManifest.inputsDigest
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'expectedManifest does not match Go G5 business configuration',
    );
  }
  if (
    input.checkId !== manifest.checkId ||
    input.profileVersion !== manifest.profileVersion ||
    input.profileDigest !== manifest.profileDigest
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'VerificationCheckInput identity does not match pinned G5 business manifest',
    );
  }
  validateModeCheckIdSeparation(config.mode, input.checkId, config.fullMatrixCheckId);

  if (options.inventoryAdapter.inventoryRef !== config.inventoryRef) {
    throw new PostboxError(
      'FORBIDDEN',
      'inventoryAdapter.inventoryRef does not match pinned manifest inventoryRef',
    );
  }
  if (options.runnerAdapter.runnerRef !== config.runnerRef) {
    throw new PostboxError(
      'FORBIDDEN',
      'runnerAdapter.runnerRef does not match pinned manifest runnerRef',
    );
  }

  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1)
  ) {
    throw new PostboxError('INVALID_BODY', 'options.timeoutMs must be a finite positive number');
  }
  if (options.timeoutMs !== undefined && options.timeoutMs > effectiveBounds.timeoutMs) {
    throw new PostboxError(
      'INVALID_BODY',
      'options.timeoutMs cannot exceed pinned manifest timeoutMs bound',
    );
  }
  const commandTimeoutMs = options.timeoutMs ?? effectiveBounds.timeoutMs;

  if (!isAbsolute(config.repoRoot)) {
    throw new PostboxError('INVALID_BODY', 'config.repoRoot must be an absolute path');
  }
  const canonicalRepoRoot = realpathSync(resolve(config.repoRoot));
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig);
  const absModuleRoot =
    resolvedModule.moduleRoot === '.'
      ? canonicalRepoRoot
      : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
  if (!isPathInside(canonicalRepoRoot, absModuleRoot)) {
    throw new PostboxError('FORBIDDEN', 'moduleRoot escaped repository root');
  }
  verifyAndObserveModuleDigests(
    canonicalRepoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );

  const rawCheckoutRoots = config.checkoutRoots ?? [];
  const effectiveCheckoutRoots = uniqueSorted([
    canonicalRepoRoot,
    absModuleRoot,
    ...rawCheckoutRoots.map((root) => {
      const abs = resolve(root);
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    }),
  ]);
  const approvedSkipIds = assertSafeIdList(config.approvedSkipIds, 'approvedSkipIds');
  const approvedSkipSet = new Set(approvedSkipIds);
  const configuredCoreShards = assertSafeIdList(config.coreShards, 'coreShards');
  const configuredSelectedShards = assertSafeIdList(config.selectedShards, 'selectedShards');
  const pinnedFixtureVersions: Readonly<Record<string, string>> = assertFixtureVersions(
    config.fixtureVersions,
  );
  const observedFixtureVersions: Record<string, string> = {};
  const fixtureVersionsByShard: Record<string, Record<string, string>> = {};

  const toolExits: GoToolExitStatus[] = [];
  const validatorExits: GoToolExitStatus[] = [];
  const observations: ObservationEntry[] = [];
  const requestedShards: string[] = [];
  const executedShards: string[] = [];
  const missingShards: string[] = [];
  const expectedScenarios: string[] = [];
  const passedScenarios: string[] = [];
  const failedScenarios: string[] = [];
  const approvedSkippedScenarios: string[] = [];
  const unapprovedSkippedScenarios: string[] = [];
  const missingScenarios: string[] = [];
  let sourceImmutable = true;

  const startTimeMs = performance.now();
  const deadlineMs = startTimeMs + commandTimeoutMs;
  const remainingMs = (): number => Math.floor(deadlineMs - performance.now());

  const finalizeResult = (params: {
    readonly scratchCleanedUp: boolean;
    readonly cleanupFailed: boolean;
  }): GoBusinessCheckResult => {
    const counts: GoBusinessScenarioCounts = {
      passed: passedScenarios.length,
      failed: failedScenarios.length,
      approvedSkipped: approvedSkippedScenarios.length,
      unapprovedSkipped: unapprovedSkippedScenarios.length,
      missing: missingScenarios.length,
    };
    const mergedFixtureVersions: Record<string, string> = {
      ...observedFixtureVersions,
      ...pinnedFixtureVersions,
      shardCount: String(executedShards.length),
    };
    const observationDigest = sha256Hex(
      JSON.stringify({
        mode: config.mode,
        fullMatrix: config.mode === 'full_matrix',
        requestedShards: uniqueSorted(requestedShards),
        executedShards: uniqueSorted(executedShards),
        missingShards: uniqueSorted(missingShards),
        expectedScenarios: uniqueSorted(expectedScenarios),
        passedScenarios: uniqueSorted(passedScenarios),
        failedScenarios: uniqueSorted(failedScenarios),
        approvedSkippedScenarios: uniqueSorted(approvedSkippedScenarios),
        unapprovedSkippedScenarios: uniqueSorted(unapprovedSkippedScenarios),
        missingScenarios: uniqueSorted(missingScenarios),
        pinnedFixtureVersions,
        observedFixtureVersions,
        fixtureVersionsByShard,
        counts,
        scratchCleanedUp: params.scratchCleanedUp,
        cleanupFailed: params.cleanupFailed,
        sourceImmutable,
        toolExits,
        validatorExits,
      }),
    );

    const agg = aggregateObservationsWithRetention(observations, observationDigest);
    const totalEvidenceFailed = counts.failed + counts.unapprovedSkipped + counts.missing;
    const effectiveCounts: GoCaseCounts =
      params.cleanupFailed && !agg.isRetainedProductFailure
        ? { passed: 0, failed: 0, skipped: 0 }
        : {
            passed: counts.passed,
            failed: totalEvidenceFailed,
            skipped: counts.approvedSkipped,
          };

    let verification = buildGoVerificationResult({
      checkInput: input,
      outcome: agg.outcome,
      reason: agg.reason,
      trusted: true,
      requireValidatorExits: agg.outcome === 'pass',
      evidence: buildEvidencePayload({
        config,
        resolvedModule,
        moduleDigests: config.moduleDigests,
        selectedCases: uniqueSorted(expectedScenarios),
        fixtureVersions: mergedFixtureVersions,
        counts: effectiveCounts,
        toolExits,
        validatorExits,
        observationDigest,
      }),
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
      mode: config.mode,
      fullMatrix: config.mode === 'full_matrix',
      requestedShards: [...requestedShards],
      executedShards: [...executedShards],
      missingShards: [...missingShards],
      expectedScenarios: uniqueSorted(expectedScenarios),
      passedScenarios: uniqueSorted(passedScenarios),
      failedScenarios: uniqueSorted(failedScenarios),
      approvedSkippedScenarios: uniqueSorted(approvedSkippedScenarios),
      unapprovedSkippedScenarios: uniqueSorted(unapprovedSkippedScenarios),
      missingScenarios: uniqueSorted(missingScenarios),
      counts,
      scratchCleanedUp: params.scratchCleanedUp,
      cleanupFailed: params.cleanupFailed,
      sourceImmutable,
      observationDigest,
      diagnosticCode: agg.diagnosticCode,
      overall: verification,
    };
  };

  if (!isScratchExcludedFromCheckouts(config.scratchBaseDir, effectiveCheckoutRoots)) {
    observations.push({
      outcome: 'unavailable',
      reason: 'sandbox_denied',
      diagnosticCode: 'scratch_inside_checkout',
    });
    return finalizeResult({ scratchCleanedUp: true, cleanupFailed: false });
  }

  const beforeSnap = snapshotModuleSourceDigests(absModuleRoot);

  const scratchRes = await withDisposableScratch(
    {
      scratchBaseDir: config.scratchBaseDir,
      checkoutRoots: effectiveCheckoutRoots,
      fs: options.scratchFs,
    },
    async (scratchDir) => {
      try {
        const env = buildScrubbedBusinessEnv({
          scratchDir,
          config,
          canonicalRepoRoot,
          effectiveCheckoutRoots,
          resolvedModule,
        });

        let executionIncomplete = false;

        // Phase 1: Bounded inventory resolution.
        const invBudget = remainingMs();
        if (invBudget <= 0) {
          executionIncomplete = true;
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        const invSettlement = await runBoundedPromise(invBudget, (signal) =>
          options.inventoryAdapter.listInventory({
            mode: config.mode,
            moduleRoot: absModuleRoot,
            scratchDir,
            env,
            timeoutMs: invBudget,
            maxOutputBytes: effectiveBounds.maxOutputBytes,
            signal,
          }),
        );
        const invBudgetExceeded = invSettlement.timedOut || remainingMs() <= 0;
        if (invBudgetExceeded) {
          executionIncomplete = true;
          if (invSettlement.value !== undefined) {
            const rawLateInv: unknown = invSettlement.value;
            if (!isPlainObject(rawLateInv)) {
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'inventory_invalid',
              });
            } else {
              const lateInvExitCode: number | null | undefined = isOptionalExitCode(
                rawLateInv.exitCode,
              )
                ? rawLateInv.exitCode
                : undefined;
              const lateInvSignal: NodeJS.Signals | null | undefined = isOptionalSignal(
                rawLateInv.signal,
              )
                ? rawLateInv.signal
                : undefined;
              const lateInvFixtureOk = reconcileFixtureVersions({
                pinned: pinnedFixtureVersions,
                observed: observedFixtureVersions,
                incoming: rawLateInv.fixtureVersions,
              });
              recordToolExit(
                toolExits,
                'go:business-inventory',
                lateInvExitCode ?? null,
                lateInvSignal,
                true,
              );
              const lateInvEnvelopeInvalid =
                (rawLateInv.status !== 'ok' && rawLateInv.status !== 'unavailable') ||
                !isOptionalExitCode(rawLateInv.exitCode) ||
                !isOptionalSignal(rawLateInv.signal) ||
                !isOptionalBoolean(rawLateInv.timedOut) ||
                !isOptionalBoolean(rawLateInv.reaped) ||
                !isOptionalBoolean(rawLateInv.outputTruncated) ||
                !isOptionalString(rawLateInv.stdout) ||
                !isOptionalString(rawLateInv.stderr) ||
                !isOptionalNonEmptyString(rawLateInv.spawnErrorCode);
              if (lateInvEnvelopeInvalid) {
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'contract_or_output_mismatch',
                  diagnosticCode: 'inventory_invalid',
                });
              }
              if (typeof lateInvExitCode === 'number' && lateInvExitCode !== 0) {
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'contract_or_output_mismatch',
                  diagnosticCode: 'inventory_exit_nonzero',
                });
              }
              if (!lateInvFixtureOk) {
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'contract_or_output_mismatch',
                  diagnosticCode: 'fixture_version_mismatch',
                });
              }
            }
          }
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'execution_timed_out',
            diagnosticCode: 'execution_timed_out',
          });
          return;
        }
        if (!invSettlement.ok || invSettlement.value === undefined) {
          executionIncomplete = true;
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            diagnosticCode: 'inventory_unavailable',
          });
          return;
        }
        const rawInv: unknown = invSettlement.value;
        if (!isPlainObject(rawInv)) {
          executionIncomplete = true;
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_invalid',
          });
          return;
        }

        if (rawInv.status === 'unavailable') {
          executionIncomplete = true;
          const unavailExitCode: number | null | undefined = isOptionalExitCode(rawInv.exitCode)
            ? rawInv.exitCode
            : undefined;
          const unavailSignal: NodeJS.Signals | null | undefined = isOptionalSignal(rawInv.signal)
            ? rawInv.signal
            : undefined;
          const unavailTimedOut: boolean | undefined = isOptionalBoolean(rawInv.timedOut)
            ? rawInv.timedOut
            : undefined;
          const unavailFixtureOk = reconcileFixtureVersions({
            pinned: pinnedFixtureVersions,
            observed: observedFixtureVersions,
            incoming: rawInv.fixtureVersions,
          });
          recordToolExit(
            toolExits,
            'go:business-inventory',
            unavailExitCode ?? null,
            unavailSignal,
            unavailTimedOut,
          );
          const unavailEnvelopeInvalid =
            !isOptionalExitCode(rawInv.exitCode) ||
            !isOptionalSignal(rawInv.signal) ||
            !isOptionalBoolean(rawInv.timedOut) ||
            !isOptionalBoolean(rawInv.reaped) ||
            !isOptionalNonEmptyString(rawInv.errorCode) ||
            (rawInv.reason !== undefined &&
              (typeof rawInv.reason !== 'string' ||
                !ALLOWED_UNAVAILABLE_REASONS.has(rawInv.reason)));
          if (unavailEnvelopeInvalid) {
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'inventory_invalid',
            });
          }
          if (!unavailFixtureOk) {
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'fixture_version_mismatch',
            });
          }
          const unavailReason: VerificationReason =
            typeof rawInv.reason === 'string' && ALLOWED_UNAVAILABLE_REASONS.has(rawInv.reason)
              ? (rawInv.reason as VerificationReason)
              : 'runtime_unavailable';
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unavailable',
            reason: unavailReason,
            diagnosticCode: 'inventory_unavailable',
          });
          return;
        }

        const invReapedValid = typeof rawInv.reaped === 'boolean';
        const invReapedTrue = rawInv.reaped === true;
        const invExitValid = isValidExitCode(rawInv.exitCode);
        const invExitCode: number | null = isValidExitCode(rawInv.exitCode)
          ? rawInv.exitCode
          : null;
        const invSignalValid = isOptionalSignal(rawInv.signal);
        const invSignal: NodeJS.Signals | null = isOptionalSignal(rawInv.signal)
          ? (rawInv.signal ?? null)
          : null;
        const invTimedOutValid = isOptionalBoolean(rawInv.timedOut);
        const invTimedOut = rawInv.timedOut === true;
        const invTruncatedValid = isOptionalBoolean(rawInv.outputTruncated);
        const invOutputTruncated = rawInv.outputTruncated === true;
        const invStdoutValid = isOptionalString(rawInv.stdout);
        const invStdout = typeof rawInv.stdout === 'string' ? rawInv.stdout : '';
        const invStderrValid = isOptionalString(rawInv.stderr);
        const invStderr = typeof rawInv.stderr === 'string' ? rawInv.stderr : '';
        const invSpawnErrValid = isOptionalNonEmptyString(rawInv.spawnErrorCode);
        const invSpawnErrorCode: string | undefined = isOptionalNonEmptyString(
          rawInv.spawnErrorCode,
        )
          ? rawInv.spawnErrorCode
          : undefined;
        const invEnvelopeInvalid =
          !invReapedValid ||
          !invExitValid ||
          !invSignalValid ||
          !invTimedOutValid ||
          !invTruncatedValid ||
          !invStdoutValid ||
          !invStderrValid ||
          !invSpawnErrValid;

        const invFixtureOk = reconcileFixtureVersions({
          pinned: pinnedFixtureVersions,
          observed: observedFixtureVersions,
          incoming: rawInv.fixtureVersions,
        });
        recordToolExit(
          toolExits,
          'go:business-inventory',
          invExitCode,
          invSignal,
          isOptionalBoolean(rawInv.timedOut) ? rawInv.timedOut : undefined,
        );

        const retainInvAffirmativeFailures = (): void => {
          if (rawInv.status !== 'ok') {
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'inventory_invalid',
            });
          }
          if (typeof invExitCode === 'number' && invExitCode !== 0) {
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'inventory_exit_nonzero',
            });
          }
          if (!invFixtureOk) {
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'fixture_version_mismatch',
            });
          }
        };

        if (invEnvelopeInvalid) {
          executionIncomplete = true;
          retainInvAffirmativeFailures();
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_invalid',
          });
          return;
        }

        const invOutputBytes =
          Buffer.byteLength(invStdout, 'utf8') + Buffer.byteLength(invStderr, 'utf8');
        const invTruncated = invOutputTruncated || invOutputBytes > effectiveBounds.maxOutputBytes;
        const invHasSignalInterruption = invExitCode === null && invSignal !== null;

        if (
          !invReapedTrue ||
          invTimedOut ||
          invSpawnErrorCode !== undefined ||
          invHasSignalInterruption
        ) {
          executionIncomplete = true;
          retainInvAffirmativeFailures();
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          const reason: VerificationReason = !invReapedTrue
            ? 'execution_interrupted'
            : invTimedOut
              ? 'execution_timed_out'
              : invHasSignalInterruption
                ? 'execution_interrupted'
                : invSpawnErrorCode === 'EACCES' || invSpawnErrorCode === 'EPERM'
                  ? 'sandbox_denied'
                  : 'runtime_unavailable';
          const diagnosticCode: GoBusinessDiagnosticCode = !invReapedTrue
            ? 'execution_interrupted'
            : invTimedOut
              ? 'execution_timed_out'
              : invHasSignalInterruption
                ? 'execution_interrupted'
                : 'inventory_unavailable';
          observations.push({ outcome: 'unavailable', reason, diagnosticCode });
          return;
        }

        if (invTruncated) {
          executionIncomplete = true;
          retainInvAffirmativeFailures();
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'missing_evidence',
            diagnosticCode: 'output_truncated',
          });
          return;
        }

        if (invExitCode === null && invSignal === null) {
          executionIncomplete = true;
          retainInvAffirmativeFailures();
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'unknown',
            reason: 'unknown_outcome',
            diagnosticCode: 'unknown_exit_status',
          });
          return;
        }

        if (rawInv.status !== 'ok') {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_invalid',
          });
          return;
        }

        if (invExitCode !== 0) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_exit_nonzero',
          });
          return;
        }

        if (!invFixtureOk) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'fixture_version_mismatch',
          });
          return;
        }

        if (!Array.isArray(rawInv.shards)) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_invalid',
          });
          return;
        }

        const inventoryByShard = new Map<string, BusinessShardInventoryEntry>();
        let inventoryValid = true;
        for (const entry of rawInv.shards as readonly unknown[]) {
          try {
            if (!isPlainObject(entry)) {
              inventoryValid = false;
              break;
            }
            if (entry.isCore !== undefined && typeof entry.isCore !== 'boolean') {
              inventoryValid = false;
              break;
            }
            const shardId = assertSafeComponentId(entry.shardId as string, 'inventory shardId');
            if (inventoryByShard.has(shardId)) {
              inventoryValid = false;
              break;
            }
            if (!Array.isArray(entry.expectedScenarios)) {
              inventoryValid = false;
              break;
            }
            const cleanExpected: string[] = [];
            const seenScenarios = new Set<string>();
            for (const scenarioId of entry.expectedScenarios) {
              const cleanScenario = assertSafeComponentId(
                scenarioId as string,
                'inventory scenarioId',
              );
              if (seenScenarios.has(cleanScenario)) {
                inventoryValid = false;
                break;
              }
              seenScenarios.add(cleanScenario);
              cleanExpected.push(cleanScenario);
            }
            if (!inventoryValid) break;
            inventoryByShard.set(shardId, {
              shardId,
              ...(entry.isCore !== undefined ? { isCore: entry.isCore } : {}),
              expectedScenarios: cleanExpected,
            });
          } catch {
            inventoryValid = false;
            break;
          }
        }
        if (!inventoryValid) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'inventory_invalid',
          });
          return;
        }

        // Phase 2: Resolve requested shards strictly for the active mode.
        let targetShardIds: string[];
        if (config.mode === 'full_matrix') {
          targetShardIds = [...inventoryByShard.keys()];
        } else if (config.mode === 'selected_shards') {
          targetShardIds = [...configuredSelectedShards];
        } else if (configuredCoreShards.length > 0) {
          targetShardIds = [...configuredCoreShards];
        } else {
          targetShardIds = [];
          for (const entry of inventoryByShard.values()) {
            if (entry.isCore === true) {
              targetShardIds.push(entry.shardId);
            }
          }
        }

        requestedShards.push(...targetShardIds);

        if (targetShardIds.length === 0) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'empty_shard_selection',
          });
          return;
        }

        for (const shardId of targetShardIds) {
          if (!inventoryByShard.has(shardId)) {
            missingShards.push(shardId);
          }
        }
        if (missingShards.length > 0) {
          validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
          observations.push({
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: 'absent_shard',
          });
          return;
        }

        // Require non-empty expectedScenarios on every requested shard.
        for (const shardId of targetShardIds) {
          const entry = inventoryByShard.get(shardId)!;
          if (entry.expectedScenarios.length === 0) {
            validatorExits.push({ tool: 'validator:business-inventory', exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'inventory_invalid',
            });
            return;
          }
        }

        validatorExits.push({ tool: 'validator:business-inventory', exitCode: 0 });

        // Phase 3: Execute only the resolved target shards with monotonic deadline.
        for (const shardId of targetShardIds) {
          const entry = inventoryByShard.get(shardId)!;
          const expectedForShard = entry.expectedScenarios;
          for (const s of expectedForShard) {
            expectedScenarios.push(`${shardId}:${s}`);
          }

          const shardBudget = remainingMs();
          if (shardBudget <= 0) {
            executionIncomplete = true;
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unavailable',
              reason: 'execution_timed_out',
              diagnosticCode: 'execution_timed_out',
            });
            break;
          }

          const shardSettlement = await runBoundedPromise(shardBudget, (signal) =>
            options.runnerAdapter.runShard({
              mode: config.mode,
              shardId,
              expectedScenarios: [...expectedForShard],
              approvedSkipIds: [...approvedSkipIds],
              moduleRoot: absModuleRoot,
              scratchDir,
              env,
              timeoutMs: shardBudget,
              maxOutputBytes: effectiveBounds.maxOutputBytes,
              signal,
            }),
          );

          executedShards.push(shardId);
          const shardBudgetExceeded = shardSettlement.timedOut || remainingMs() <= 0;
          if (
            !shardBudgetExceeded &&
            (!shardSettlement.ok || shardSettlement.value === undefined)
          ) {
            executionIncomplete = true;
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              diagnosticCode: 'runner_unavailable',
            });
            break;
          }
          if (shardBudgetExceeded && shardSettlement.value === undefined) {
            executionIncomplete = true;
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unavailable',
              reason: 'execution_timed_out',
              diagnosticCode: 'execution_timed_out',
            });
            break;
          }

          const rawRun: unknown = shardSettlement.value;
          if (!isPlainObject(rawRun)) {
            executionIncomplete = true;
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'shard_report_invalid',
            });
            if (shardBudgetExceeded) {
              observations.push({
                outcome: 'unavailable',
                reason: 'execution_timed_out',
                diagnosticCode: 'execution_timed_out',
              });
            }
            break;
          }

          const runReapedValid = typeof rawRun.reaped === 'boolean';
          const runReapedTrue = rawRun.reaped === true;
          const runTimedOutValid = typeof rawRun.timedOut === 'boolean';
          const runTimedOut = rawRun.timedOut === true;
          const runTruncatedValid = typeof rawRun.outputTruncated === 'boolean';
          const runOutputTruncated = rawRun.outputTruncated === true;
          const runExitValid = isValidExitCode(rawRun.exitCode);
          const runExitCode: number | null = isValidExitCode(rawRun.exitCode)
            ? rawRun.exitCode
            : null;
          const runSignalValid = isOptionalSignal(rawRun.signal);
          const runSignal: NodeJS.Signals | null = isOptionalSignal(rawRun.signal)
            ? (rawRun.signal ?? null)
            : null;
          const runStdoutValid = typeof rawRun.stdout === 'string';
          const runStdout = typeof rawRun.stdout === 'string' ? rawRun.stdout : '';
          const runStderrValid = typeof rawRun.stderr === 'string';
          const runStderr = typeof rawRun.stderr === 'string' ? rawRun.stderr : '';
          const runSpawnErrValid = isOptionalNonEmptyString(rawRun.spawnErrorCode);
          const runSpawnErrorCode: string | undefined = isOptionalNonEmptyString(
            rawRun.spawnErrorCode,
          )
            ? rawRun.spawnErrorCode
            : undefined;
          const runEnvelopeInvalid =
            !runReapedValid ||
            !runTimedOutValid ||
            !runTruncatedValid ||
            !runExitValid ||
            !runSignalValid ||
            !runStdoutValid ||
            !runStderrValid ||
            !runSpawnErrValid;

          const shardOutputBytes =
            Buffer.byteLength(runStdout, 'utf8') + Buffer.byteLength(runStderr, 'utf8');
          const effectiveTruncated =
            runOutputTruncated || shardOutputBytes > effectiveBounds.maxOutputBytes;
          const reportObj = isPlainObject(rawRun.report) ? rawRun.report : undefined;

          if (reportObj !== undefined && reportObj.fixtureVersions !== undefined) {
            const perShard: Record<string, string> = {};
            const okPerShard = reconcileFixtureVersions({
              pinned: pinnedFixtureVersions,
              observed: perShard,
              incoming: reportObj.fixtureVersions,
            });
            fixtureVersionsByShard[shardId] = perShard;
            const okGlobal = reconcileFixtureVersions({
              pinned: pinnedFixtureVersions,
              observed: observedFixtureVersions,
              incoming: reportObj.fixtureVersions,
            });
            if (!okPerShard || !okGlobal) {
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'fixture_version_mismatch',
              });
            }
          }

          recordToolExit(
            toolExits,
            `go:business-shard:${shardId}`,
            runExitCode,
            runSignal,
            runTimedOut || shardBudgetExceeded ? true : undefined,
          );

          let shardFailed = false;
          const processScenarios = (
            scenarios: unknown,
            checkMissingExpected: boolean,
            creditPassed = true,
          ): void => {
            if (scenarios === undefined || scenarios === null) return;
            if (!Array.isArray(scenarios)) {
              shardFailed = true;
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'shard_report_invalid',
              });
              return;
            }
            const byScenario = new Map<string, BusinessScenarioResult[]>();
            let hasMalformed = false;

            for (const s of scenarios) {
              if (
                !isPlainObject(s) ||
                typeof s.id !== 'string' ||
                (s.status !== 'passed' && s.status !== 'failed' && s.status !== 'skipped')
              ) {
                hasMalformed = true;
                continue;
              }
              const list = byScenario.get(s.id) ?? [];
              list.push(s as unknown as BusinessScenarioResult);
              byScenario.set(s.id, list);
            }

            if (hasMalformed) {
              shardFailed = true;
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'shard_report_invalid',
              });
            }

            const validlyReportedIds = new Set<string>();
            for (const [scenarioId, entries] of byScenario.entries()) {
              validlyReportedIds.add(scenarioId);
              const qualified = `${shardId}:${scenarioId}`;
              const hasFailed = entries.some((e) => e.status === 'failed');
              const hasSkipped = entries.some((e) => e.status === 'skipped');
              const hasPassed = entries.some((e) => e.status === 'passed');

              if (hasFailed) {
                shardFailed = true;
                failedScenarios.push(qualified);
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'assertion_failed',
                  diagnosticCode: 'scenario_failed',
                });
                continue;
              }
              if (hasSkipped && hasPassed) {
                shardFailed = true;
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'contract_or_output_mismatch',
                  diagnosticCode: 'shard_report_invalid',
                });
                continue;
              }
              if (hasSkipped) {
                if (isApprovedSkipMatch(approvedSkipSet, shardId, scenarioId)) {
                  approvedSkippedScenarios.push(qualified);
                } else {
                  shardFailed = true;
                  unapprovedSkippedScenarios.push(qualified);
                  observations.push({
                    outcome: 'assertion_failure',
                    reason: 'contract_or_output_mismatch',
                    diagnosticCode: 'unapproved_skip',
                  });
                }
                continue;
              }
              if (hasPassed && creditPassed) {
                passedScenarios.push(qualified);
              }
            }

            if (checkMissingExpected) {
              for (const expectedId of expectedForShard) {
                if (!validlyReportedIds.has(expectedId)) {
                  shardFailed = true;
                  missingScenarios.push(`${shardId}:${expectedId}`);
                  observations.push({
                    outcome: 'assertion_failure',
                    reason: 'contract_or_output_mismatch',
                    diagnosticCode: 'missing_scenario',
                  });
                }
              }
            }
          };

          const retainAffirmativeFailures = (): void => {
            if (rawRun.report !== undefined) {
              if (reportObj === undefined || typeof reportObj.valid !== 'boolean') {
                shardFailed = true;
                observations.push({
                  outcome: 'assertion_failure',
                  reason: 'contract_or_output_mismatch',
                  diagnosticCode: 'shard_report_invalid',
                });
              } else if (reportObj.valid === false) {
                shardFailed = true;
                observations.push({
                  outcome: 'assertion_failure',
                  reason:
                    typeof reportObj.reason === 'string'
                      ? (reportObj.reason as VerificationReason)
                      : 'assertion_failed',
                  diagnosticCode: 'shard_report_invalid',
                });
              }
            }
            if (typeof runExitCode === 'number' && runExitCode !== 0) {
              shardFailed = true;
              observations.push({
                outcome: 'assertion_failure',
                reason:
                  failedScenarios.length > 0 ? 'assertion_failed' : 'build_or_validation_failed',
                diagnosticCode:
                  failedScenarios.length > 0 ? 'scenario_failed' : 'runner_exit_nonzero',
              });
            }
          };

          if (shardBudgetExceeded) {
            executionIncomplete = true;
            // Late settlement: retain affirmative failures ONLY, never credit late pass.
            processScenarios(rawRun.scenarios, false, false);
            retainAffirmativeFailures();
            if (runEnvelopeInvalid) {
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'shard_report_invalid',
              });
            }
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unavailable',
              reason: 'execution_timed_out',
              diagnosticCode: 'execution_timed_out',
            });
            break;
          }

          if (runEnvelopeInvalid) {
            executionIncomplete = true;
            // Malformed envelope: retain affirmative failures ONLY, never credit pass or continue dispatch.
            processScenarios(rawRun.scenarios, false, false);
            retainAffirmativeFailures();
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'shard_report_invalid',
            });
            break;
          }

          const hasSignalInterruption = runExitCode === null && runSignal !== null;
          const isIncomplete =
            !runReapedTrue ||
            runTimedOut ||
            runSpawnErrorCode !== undefined ||
            hasSignalInterruption;

          if (isIncomplete) {
            executionIncomplete = true;
            // Partial observation ONLY: retain affirmative product failures, NEVER infer missing_scenario.
            processScenarios(rawRun.scenarios, false, false);
            retainAffirmativeFailures();
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            const reason: VerificationReason = !runReapedTrue
              ? 'execution_interrupted'
              : runTimedOut
                ? 'execution_timed_out'
                : hasSignalInterruption
                  ? 'execution_interrupted'
                  : runSpawnErrorCode === 'EACCES' || runSpawnErrorCode === 'EPERM'
                    ? 'sandbox_denied'
                    : 'runtime_unavailable';
            const diagnosticCode: GoBusinessDiagnosticCode = !runReapedTrue
              ? 'execution_interrupted'
              : runTimedOut
                ? 'execution_timed_out'
                : hasSignalInterruption
                  ? 'execution_interrupted'
                  : 'runner_unavailable';
            observations.push({ outcome: 'unavailable', reason, diagnosticCode });
            break;
          }

          if (effectiveTruncated) {
            executionIncomplete = true;
            processScenarios(rawRun.scenarios, false);
            retainAffirmativeFailures();
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unknown',
              reason: 'missing_evidence',
              diagnosticCode: 'output_truncated',
            });
            continue;
          }

          if (runExitCode === null && runSignal === null) {
            executionIncomplete = true;
            processScenarios(rawRun.scenarios, false);
            retainAffirmativeFailures();
            validatorExits.push({ tool: `validator:business-shard:${shardId}`, exitCode: 1 });
            observations.push({
              outcome: 'unknown',
              reason: 'unknown_outcome',
              diagnosticCode: 'unknown_exit_status',
            });
            continue;
          }

          // Complete run: validate full expected-vs-actual scenarios, report, and independent exit.
          processScenarios(rawRun.scenarios, true);

          if (rawRun.scenarios === undefined || rawRun.scenarios === null) {
            shardFailed = true;
            observations.push({
              outcome: 'unknown',
              reason: 'missing_evidence',
              diagnosticCode: 'missing_scenario_report',
            });
          }

          retainAffirmativeFailures();

          validatorExits.push({
            tool: `validator:business-shard:${shardId}`,
            exitCode: shardFailed ? 1 : 0,
          });
        }

        // Verify every pinned fixtureVersion key was affirmatively observed for completed runs only.
        if (!executionIncomplete) {
          for (const pinnedKey of sortStrings(Object.keys(pinnedFixtureVersions))) {
            if (observedFixtureVersions[pinnedKey] !== pinnedFixtureVersions[pinnedKey]) {
              validatorExits.push({ tool: 'validator:business-fixture-versions', exitCode: 1 });
              observations.push({
                outcome: 'assertion_failure',
                reason: 'contract_or_output_mismatch',
                diagnosticCode: 'fixture_version_mismatch',
              });
              break;
            }
          }
        }
      } finally {
        let goSourcesImmutable = true;
        try {
          const afterSnap = snapshotModuleSourceDigests(absModuleRoot);
          goSourcesImmutable = verifySourceImmutable(beforeSnap, afterSnap).immutable;
        } catch {
          goSourcesImmutable = false;
        }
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
        if (!goSourcesImmutable || !manifestInputsImmutable) {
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
  const cleanupFailed = !scratchCleanedUp || !scratchRes.ok;
  if (cleanupFailed) {
    validatorExits.push({ tool: 'validator:cleanup', exitCode: 1 });
    observations.push({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: 'cleanup_failed',
    });
  }

  return finalizeResult({ scratchCleanedUp, cleanupFailed });
}
