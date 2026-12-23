import { createHash, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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
import { checkRealGoHostPrerequisites, type RealGoHostPrerequisites } from './g1-readiness';
import {
  GO_LIST_INVENTORY_FORMAT,
  buildGoExecutionEnv,
  runBoundedGoCommand,
  snapshotModuleSourceDigests,
  verifySourceImmutable,
  withDisposableScratch,
  type GoApprovedSubcommand,
  type GoApprovedToolBinding,
  type GoBoundedCommandResult,
  type GoExecRunner,
  type GoExecutionBoundaryMode,
  type GoModuleSourceSnapshot,
  type GoScratchFs,
} from './go-exec';
import {
  parseGoTestJson,
  validateGoTestResults,
  type GoApprovedSkip,
  type GoExpectedCase,
  type GoTestValidationResult,
} from './go-json-validator';
import {
  buildGoProfileManifest,
  buildGoVerificationResult,
  computeGoModuleDigests,
  resolveApprovedGoModuleRoot,
} from './policy';
import {
  planGoModuleChecks,
  validateGoPackageSelection,
  type GoApprovedModuleRule,
  type GoModuleCheckPlan,
  type GoSelectionTriggerReason,
} from './selection';
import type {
  GoCaseCounts,
  GoEvidencePayload,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationResultBundle,
  GoWorkspaceMode,
  ResolvedGoModuleWorkspace,
} from './types';

export const DEFAULT_GO_G2_CHECK_ID = 'go.g2-candidate';
export const DEFAULT_GO_G2_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G2_PROBE_REF = 'go-g2-probe';
export const DEFAULT_GO_G2_EXECUTOR_REF = 'go-g2-exec';
export const DEFAULT_GO_G2_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';
export const GO_G2_REAL_SMOKE_ENV = 'POSTBOX_GO_PACK_REAL_SMOKE';

const MAX_WARM_CACHE_REPEATS = 5;
const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const GO_VERSION_LINE_PATTERN = /^go version (go\S+) (\S+)\/(\S+)$/;

const RESERVED_OBSERVATION_KEY = 'g2ObservationDigest';
const RESERVED_AGGREGATE_OBSERVATION_KEY = 'g2AggregateObservationDigest';
const RESERVED_DIGESTS_OBSERVED_KEY = 'g2ModuleDigestsObserved';
const RESERVED_FIXTURE_VERSION_KEYS: ReadonlySet<string> = new Set([
  RESERVED_OBSERVATION_KEY,
  RESERVED_AGGREGATE_OBSERVATION_KEY,
  RESERVED_DIGESTS_OBSERVED_KEY,
]);

const DEFAULT_GO_G2_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 30_000,
  memoryMb: 2_048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_GO_G2_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g2_candidate',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

const UNOBSERVED_GO_MOD_DIGEST = '0'.repeat(64);
const UNOBSERVED_MODULE_DIGESTS: GoModuleDigests = Object.freeze({
  goModDigest: UNOBSERVED_GO_MOD_DIGEST,
  combinedDigest: sha256Hex(canonicalJson({ goModDigest: UNOBSERVED_GO_MOD_DIGEST })),
});

export type GoCandidateDiagnosticCode =
  | 'ok'
  | 'no_go_changes'
  | 'invalid_config'
  | 'selection_invalid'
  | 'empty_selection'
  | 'empty_test_packages'
  | 'list_inventory_invalid'
  | 'toolchain_unavailable'
  | 'toolchain_mismatch'
  | 'cache_denied'
  | 'scratch_unavailable'
  | 'scratch_inside_checkout'
  | 'scratch_cleanup_failed'
  | 'vet_failed'
  | 'build_failed'
  | 'list_failed'
  | 'test_failed'
  | 'validation_failed'
  | 'cached_test_output'
  | 'source_mutated'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'output_truncated'
  | 'unknown_exit_status';

export interface GoCandidateModuleConfig extends GoApprovedModuleRule {
  readonly buildTargets: readonly string[];
  readonly approvedPackageMap?: Readonly<Record<string, readonly string[]>>;
  readonly requiredCases?: readonly GoExpectedCase[];
  readonly approvedSkips?: readonly GoApprovedSkip[];
  readonly buildTags?: readonly string[];
  readonly moduleDigests?: GoModuleDigests;
}

export interface GoCandidateProfileConfig {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network: ProfileNetworkMode;
  readonly executionBoundary?: GoExecutionBoundaryMode;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly modules?: readonly GoCandidateModuleConfig[];
  readonly rootSharedPaths?: readonly string[];
  readonly toolchain: GoToolchainConfig;
  readonly moduleDigests?: GoModuleDigests;
  readonly selectedPackages?: readonly string[];
  readonly selectedCases?: readonly string[];
  readonly buildTargets?: readonly string[];
  readonly repeatWarmCacheRuns?: number;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoCandidateConfig {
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
  readonly approvedTool: GoApprovedToolBinding;
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly untrustedBoundary?: boolean;
  readonly toolchain: GoToolchainConfig;
  readonly modules: readonly GoCandidateModuleConfig[];
  readonly rootSharedPaths?: readonly string[];
  readonly preparedModuleCachePath?: string;
  readonly xdgCacheHome?: string;
  readonly cCompilerPath?: string;
  readonly inheritedPath?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly repeatWarmCacheRuns?: number;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoCandidateRunOptions {
  readonly changedPaths: readonly string[];
  readonly manifest?: ApprovedProfileManifest;
  readonly manifestDigest?: string;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
  readonly preparedDepsMetadataByModule?: Readonly<
    Record<string, Readonly<Record<string, NormalizedProfileInputValue>>>
  >;
  readonly runner?: GoExecRunner;
  readonly scratchFs?: GoScratchFs;
  readonly repeatWarmCacheRuns?: number;
  readonly timeoutMs?: number;
}

export interface GoCandidateTestRunRecord {
  readonly runIndex: number;
  readonly testResult: GoBoundedCommandResult;
  readonly validation: GoTestValidationResult;
  readonly recoveredPrefixValidation?: GoTestValidationResult;
}

export interface GoCandidateModuleResult {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly selectedPackages: readonly string[];
  readonly broadened: boolean;
  readonly triggerReasons: readonly GoSelectionTriggerReason[];
  readonly expectedTestPackages: readonly string[];
  readonly buildTargets: readonly string[];
  readonly builtBinaries: readonly string[];
  readonly versionResult?: GoBoundedCommandResult;
  readonly vetResult?: GoBoundedCommandResult;
  readonly buildResults: readonly GoBoundedCommandResult[];
  readonly listResult?: GoBoundedCommandResult;
  readonly testRuns: readonly GoCandidateTestRunRecord[];
  readonly sourceImmutable: boolean;
  readonly scratchCleanedUp: boolean;
  readonly observationDigest: string;
  readonly diagnosticCode: GoCandidateDiagnosticCode;
  readonly verification: GoVerificationResultBundle;
}

export interface GoCandidateCheckResult {
  readonly status: 'completed' | 'no_go_changes' | 'selection_invalid' | 'unavailable';
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly isolationVerified: boolean;
  readonly moduleResults: readonly GoCandidateModuleResult[];
  readonly overall: GoVerificationResultBundle;
  readonly observationDigest: string;
  readonly diagnosticCode: GoCandidateDiagnosticCode;
}

interface ModuleObservationEntry {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoCandidateDiagnosticCode;
}

interface StrictInventoryParseResult {
  readonly ok: boolean;
  readonly packages: readonly string[];
  readonly error?: string;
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

function sortStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateRepeatCount(raw: number | undefined): number {
  if (raw === undefined) return 1;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > MAX_WARM_CACHE_REPEATS
  ) {
    throw new PostboxError(
      'INVALID_BODY',
      `repeatWarmCacheRuns must be an integer between 1 and ${MAX_WARM_CACHE_REPEATS}`,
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
        `fixtureVersions must not supply reserved key ${reserved}`,
      );
    }
  }
  return fixtureVersions;
}

function deriveBinaryName(target: string, index: number, seen: Set<string>): string {
  const rawBase = target === '.' || target === './...' ? 'module-bin' : basename(target);
  const cleaned = rawBase.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+/, '') || 'app';
  const candidate = seen.has(cleaned) ? `${cleaned}-${index}` : cleaned;
  seen.add(candidate);
  return candidate;
}

function canonicalizeRepoRoot(repoRoot: string): string {
  if (
    typeof repoRoot !== 'string' ||
    repoRoot.trim() === '' ||
    !isAbsolute(repoRoot) ||
    CONTROL_CHARS.test(repoRoot)
  ) {
    throw new PostboxError('INVALID_BODY', 'repoRoot must be a valid absolute path');
  }
  if (repoRoot.replace(/\\/g, '/').split('/').includes('..')) {
    throw new PostboxError('INVALID_BODY', 'repoRoot must not contain parent traversal segments');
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
      CONTROL_CHARS.test(entry)
    ) {
      throw new PostboxError('INVALID_BODY', 'checkoutRoots entries must be valid absolute paths');
    }
    if (entry.replace(/\\/g, '/').split('/').includes('..')) {
      throw new PostboxError(
        'INVALID_BODY',
        'checkoutRoots entries must not contain parent traversal segments',
      );
    }
    resolved.push(resolve(entry));
  }
  // Always include the canonical actual repository root in scratch/cache exclusions.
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
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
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

  if (pinned?.preparedDepsDigest !== undefined && observedPreparedDepsMetadata === undefined) {
    throw new PostboxError(
      'FORBIDDEN',
      'pinned preparedDepsDigest requires an observed preparedDepsMetadata snapshot',
    );
  }
  if (pinned?.preparedDepsDigest === undefined && observedPreparedDepsMetadata !== undefined) {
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
        'Go module, workspace, or prepared dependency inventory does not match pinned digests',
      );
    }
  }
  return actual;
}

function tryObserveFallbackModuleDigests(
  canonicalRepoRoot: string | undefined,
  moduleCfg: GoCandidateModuleConfig,
  approvedModuleRoots: readonly string[],
  approvedWorkspaceFiles: readonly string[],
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
): { readonly digests: GoModuleDigests; readonly observed: boolean } {
  if (canonicalRepoRoot === undefined) {
    return { digests: UNOBSERVED_MODULE_DIGESTS, observed: false };
  }
  try {
    const resolvedModule = resolveApprovedGoModuleRoot(
      {
        moduleRoot: moduleCfg.moduleRoot,
        workspaceMode: moduleCfg.workspaceMode,
        ...(moduleCfg.workspaceFile !== undefined
          ? { workspaceFile: moduleCfg.workspaceFile }
          : {}),
        approvedModuleRoots,
        ...(approvedWorkspaceFiles.length > 0 ? { approvedWorkspaceFiles } : {}),
      },
      { repoRoot: canonicalRepoRoot },
    );
    const digests = verifyAndObserveModuleDigests(
      canonicalRepoRoot,
      resolvedModule,
      undefined,
      observedPreparedDepsMetadata,
    );
    return { digests, observed: true };
  } catch {
    return { digests: UNOBSERVED_MODULE_DIGESTS, observed: false };
  }
}

function resolvePreparedDepsMetadataForModule(
  options: GoCandidateRunOptions,
  moduleRoot: string,
  moduleCount: number,
): Readonly<Record<string, NormalizedProfileInputValue>> | undefined {
  if (
    options.preparedDepsMetadataByModule !== undefined &&
    Object.hasOwn(options.preparedDepsMetadataByModule, moduleRoot)
  ) {
    return options.preparedDepsMetadataByModule[moduleRoot];
  }
  if (moduleCount === 1) {
    return options.preparedDepsMetadata;
  }
  return undefined;
}

function validateToolchainFlagPins(toolchain: GoToolchainConfig): void {
  const hasP1 = toolchain.extraFlags.includes('-p=1');
  const hasP2 = toolchain.extraFlags.includes('-p=2');
  if (hasP1 && hasP2) {
    throw new PostboxError(
      'INVALID_BODY',
      'toolchain.extraFlags cannot contain both -p=1 and -p=2',
    );
  }
  if (toolchain.extraFlags.includes('-race')) {
    throw new PostboxError(
      'FORBIDDEN',
      'toolchain.extraFlags -race is unsupported in base G2 candidate gate (use G3 race profile)',
    );
  }
}

function resolveEffectiveModuleBuildTags(
  toolchainTags: readonly string[],
  moduleTags: readonly string[] | undefined,
): readonly string[] {
  if (moduleTags === undefined) {
    return sortStrings(toolchainTags);
  }
  const moduleTagSet = new Set(moduleTags);
  for (const tag of toolchainTags) {
    if (!moduleTagSet.has(tag)) {
      throw new PostboxError(
        'FORBIDDEN',
        `module.buildTags cannot drop pinned toolchain build tag: ${tag}`,
      );
    }
  }
  return sortStrings([...toolchainTags, ...moduleTags]);
}

function buildSubcommandFlagArgs(
  subcommand: GoApprovedSubcommand,
  effectiveBuildTags: readonly string[],
  extraFlags: readonly string[],
): string[] {
  const args: string[] = [];
  if (effectiveBuildTags.length > 0 && subcommand !== 'version' && subcommand !== 'env') {
    args.push(`-tags=${effectiveBuildTags.join(',')}`);
  }
  const hasP1 = extraFlags.includes('-p=1');
  const hasP2 = extraFlags.includes('-p=2');
  if (subcommand === 'vet') {
    if (hasP1) args.push('-p=1');
    else if (hasP2) args.push('-p=2');
    if (extraFlags.includes('-v')) args.push('-v');
    return args;
  }
  if (subcommand === 'build') {
    if (hasP1) args.push('-p=1');
    else if (hasP2) args.push('-p=2');
    if (extraFlags.includes('-trimpath')) args.push('-trimpath');
    if (extraFlags.includes('-v')) args.push('-v');
    return args;
  }
  if (subcommand === 'list') {
    if (hasP1) args.push('-p=1');
    else if (hasP2) args.push('-p=2');
    return args;
  }
  if (subcommand === 'test') {
    if (hasP1) args.push('-p=1');
    else if (hasP2) args.push('-p=2');
    if (extraFlags.includes('-trimpath')) args.push('-trimpath');
    if (extraFlags.includes('-short')) args.push('-short');
    if (extraFlags.includes('-v')) args.push('-v');
    args.push('-json');
    return args;
  }
  return args;
}

function normalizeApprovedPackageMap(
  map: Readonly<Record<string, readonly string[]>>,
): Record<string, readonly string[]> {
  const sorted: Record<string, readonly string[]> = {};
  for (const key of Object.keys(map).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sorted[key] = sortStrings(map[key]!);
  }
  return sorted;
}

function getModuleRelativePath(moduleRoot: string, repoRelPath: string): string | null {
  if (moduleRoot === '.') return repoRelPath;
  if (repoRelPath === moduleRoot) return '';
  const prefix = `${moduleRoot}/`;
  if (repoRelPath.startsWith(prefix)) {
    return repoRelPath.slice(prefix.length);
  }
  return null;
}

function enforceApprovedPackageResolverPlans(
  plans: readonly GoModuleCheckPlan[],
  moduleMap: ReadonlyMap<string, GoCandidateModuleConfig>,
): readonly GoModuleCheckPlan[] {
  return plans.map((plan) => {
    const moduleCfg = moduleMap.get(plan.moduleRoot);
    if (!moduleCfg || plan.broadened || moduleCfg.packageResolver === undefined) {
      return plan;
    }
    const pinnedMap = moduleCfg.approvedPackageMap;
    const broadenPlan = (): GoModuleCheckPlan => ({
      ...plan,
      selectedPackages: sortStrings(moduleCfg.gatePackages),
      broadened: true,
      triggerReasons: sortStrings([
        ...plan.triggerReasons,
        'unresolvable_path',
      ]) as GoSelectionTriggerReason[],
    });
    if (!pinnedMap || plan.matchedPaths.length === 0) {
      return broadenPlan();
    }
    const requiredPinned = new Set<string>();
    for (const matchedPath of plan.matchedPaths) {
      const moduleRelPath = getModuleRelativePath(plan.moduleRoot, matchedPath);
      if (moduleRelPath === null || !Object.hasOwn(pinnedMap, moduleRelPath)) {
        return broadenPlan();
      }
      const entry = pinnedMap[moduleRelPath];
      const validated = validateGoPackageSelection(entry);
      if (!validated.valid) {
        return broadenPlan();
      }
      for (const pkg of validated.packages) {
        requiredPinned.add(pkg);
      }
    }
    const selectedSet = new Set(plan.selectedPackages);
    for (const pkg of requiredPinned) {
      if (!selectedSet.has(pkg)) {
        return broadenPlan();
      }
    }
    return plan;
  });
}

function normalizeModulesForManifest(
  modules: readonly GoCandidateModuleConfig[],
): readonly NormalizedProfileInputValue[] {
  return [...modules]
    .sort((a, b) => (a.moduleRoot < b.moduleRoot ? -1 : a.moduleRoot > b.moduleRoot ? 1 : 0))
    .map((m) => ({
      moduleRoot: m.moduleRoot,
      workspaceMode: m.workspaceMode,
      ...(m.workspaceFile !== undefined ? { workspaceFile: m.workspaceFile } : {}),
      gatePackages: sortStrings(m.gatePackages),
      ...(m.sharedPaths !== undefined ? { sharedPaths: sortStrings(m.sharedPaths) } : {}),
      ...(m.fixturePaths !== undefined ? { fixturePaths: sortStrings(m.fixturePaths) } : {}),
      ...(m.packageResolver !== undefined ? { packageResolverPinned: true } : {}),
      ...(m.approvedPackageMap !== undefined
        ? { approvedPackageMap: normalizeApprovedPackageMap(m.approvedPackageMap) }
        : {}),
      buildTargets: sortStrings(m.buildTargets),
      ...(m.requiredCases !== undefined
        ? {
            requiredCases: sortStrings(m.requiredCases.map((c) => `${c.package}::${c.test}`)),
          }
        : {}),
      ...(m.approvedSkips !== undefined
        ? {
            approvedSkips: [...m.approvedSkips]
              .map((s) => ({
                package: s.package,
                ...(s.test !== undefined ? { test: s.test } : {}),
                reason: s.reason,
              }))
              .sort((a, b) => {
                const ka = `${a.package}::${a.test ?? ''}::${a.reason}`;
                const kb = `${b.package}::${b.test ?? ''}::${b.reason}`;
                return ka < kb ? -1 : ka > kb ? 1 : 0;
              }),
          }
        : {}),
      ...(m.buildTags !== undefined ? { buildTags: sortStrings(m.buildTags) } : {}),
      ...(m.moduleDigests !== undefined ? { moduleDigests: { ...m.moduleDigests } } : {}),
    }));
}

function resolveEffectiveResourceBounds(config: GoCandidateConfig): ProfileResourceBounds {
  const base = config.resourceBounds ?? DEFAULT_GO_G2_RESOURCE_BOUNDS;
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

function formatSelectedCases(requiredCases: readonly GoExpectedCase[] | undefined): string[] {
  if (!requiredCases || requiredCases.length === 0) return [];
  return requiredCases.map((entry) => `${entry.package}::${entry.test}`);
}

function isInterruptedOrTruncatedTestResult(result: GoBoundedCommandResult): boolean {
  return result.timedOut || !result.reaped || result.outputTruncated || result.signal !== null;
}

function getValidJsonPrefixForDamagedStream(stdout: string): {
  readonly prefix?: string;
  readonly parseError?: string;
} {
  const parsed = parseGoTestJson(stdout);
  if (parsed.ok) {
    return {};
  }
  if (parsed.lineNumber <= 1) {
    return { parseError: parsed.errorCode };
  }
  const prefix = stdout
    .replace(/\r\n/g, '\n')
    .split('\n')
    .slice(0, parsed.lineNumber - 1)
    .join('\n');
  if (prefix.trim().length === 0) {
    return { parseError: parsed.errorCode };
  }
  return { prefix, parseError: parsed.errorCode };
}

function recoverDamagedTestPrefixValidation(
  testResult: GoBoundedCommandResult,
  fullValidation: GoTestValidationResult,
  validationInput: {
    readonly expectedPackages: readonly string[];
    readonly requiredCases?: readonly GoExpectedCase[];
    readonly approvedSkips?: readonly GoApprovedSkip[];
  },
): GoTestValidationResult | undefined {
  if (fullValidation.parseError === undefined || !isInterruptedOrTruncatedTestResult(testResult)) {
    return undefined;
  }
  const { prefix } = getValidJsonPrefixForDamagedStream(testResult.stdout);
  if (prefix === undefined) {
    return undefined;
  }
  const prefixValidation = validateGoTestResults({
    stdout: prefix,
    goToolExitCode: testResult.exitCode,
    goToolSignal: testResult.signal,
    goToolTimedOut: testResult.timedOut,
    expectedPackages: validationInput.expectedPackages,
    ...(validationInput.requiredCases !== undefined
      ? { requiredCases: validationInput.requiredCases }
      : {}),
    ...(validationInput.approvedSkips !== undefined
      ? { approvedSkips: validationInput.approvedSkips }
      : {}),
    requireUncached: true,
    requireExecutedTests: true,
  });
  return prefixValidation.parseError === undefined ? prefixValidation : undefined;
}

function extractExecutedCasesForDigest(
  stdout: string,
  allowPrefixRecovery = false,
): {
  readonly executedCases: readonly {
    readonly package: string;
    readonly test: string;
    readonly action: string;
  }[];
  readonly parseError?: string;
} {
  let parsed = parseGoTestJson(stdout);
  let parseError: string | undefined;
  if (!parsed.ok) {
    parseError = parsed.errorCode;
    if (!allowPrefixRecovery) {
      return { executedCases: [], parseError };
    }
    const { prefix } = getValidJsonPrefixForDamagedStream(stdout);
    if (prefix === undefined) {
      return { executedCases: [], parseError };
    }
    const prefixParsed = parseGoTestJson(prefix);
    if (!prefixParsed.ok) {
      return { executedCases: [], parseError };
    }
    parsed = prefixParsed;
  }
  const caseStatus = new Map<string, { package: string; test: string; action: string }>();
  for (const event of parsed.events) {
    if (!('Package' in event)) continue;
    if (event.Test === undefined) continue;
    const key = `${event.Package}\u0000${event.Test}`;
    const current = caseStatus.get(key);
    if (!current) {
      caseStatus.set(key, {
        package: event.Package,
        test: event.Test,
        action:
          event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip'
            ? event.Action
            : 'incomplete',
      });
    } else if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') {
      current.action = event.Action;
    }
  }
  const executedCases = [...caseStatus.values()].sort((a, b) => {
    if (a.package !== b.package) return a.package < b.package ? -1 : 1;
    return a.test < b.test ? -1 : a.test > b.test ? 1 : 0;
  });
  return { executedCases, ...(parseError !== undefined ? { parseError } : {}) };
}

function summarizeCommandForDigest(result: GoBoundedCommandResult | undefined): unknown {
  if (result === undefined) return null;
  return {
    subcommand: result.subcommand,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    reaped: result.reaped,
    outputTruncated: result.outputTruncated,
    ok: result.ok,
    diagnosticCode: result.diagnosticCode,
  };
}

function computeModuleObservationDigest(params: {
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly isolationVerified: boolean;
  readonly manifestProfileDigest: string;
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly moduleDigests: GoModuleDigests | null;
  readonly selectedPackages: readonly string[];
  readonly broadened: boolean;
  readonly triggerReasons: readonly GoSelectionTriggerReason[];
  readonly effectiveBuildTags: readonly string[];
  readonly effectiveExtraFlags: readonly string[];
  readonly buildTargets: readonly string[];
  readonly expectedTestPackages: readonly string[];
  readonly repeatWarmCacheRuns: number;
  readonly versionResult?: GoBoundedCommandResult;
  readonly vetResult?: GoBoundedCommandResult;
  readonly buildResults: readonly GoBoundedCommandResult[];
  readonly listResult?: GoBoundedCommandResult;
  readonly testRuns: readonly GoCandidateTestRunRecord[];
  readonly sourceImmutable: boolean;
  readonly scratchCleanedUp: boolean;
  readonly diagnosticCode: GoCandidateDiagnosticCode;
}): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: 'go-g2-observation/v1',
      executionBoundary: params.executionBoundary,
      isolationVerified: params.isolationVerified,
      manifestProfileDigest: params.manifestProfileDigest,
      moduleRoot: params.moduleRoot,
      workspaceMode: params.workspaceMode,
      ...(params.workspaceFile !== undefined ? { workspaceFile: params.workspaceFile } : {}),
      moduleDigests: params.moduleDigests,
      selectedPackages: sortStrings(params.selectedPackages),
      broadened: params.broadened,
      triggerReasons: sortStrings(params.triggerReasons),
      effectiveBuildTags: sortStrings(params.effectiveBuildTags),
      effectiveExtraFlags: [...params.effectiveExtraFlags],
      buildTargets: sortStrings(params.buildTargets),
      expectedTestPackages: sortStrings(params.expectedTestPackages),
      repeatWarmCacheRuns: params.repeatWarmCacheRuns,
      versionStatus: summarizeCommandForDigest(params.versionResult),
      vetStatus: summarizeCommandForDigest(params.vetResult),
      buildStatuses: params.buildResults.map((res, idx) => ({
        target: params.buildTargets[idx] ?? `target-${idx}`,
        status: summarizeCommandForDigest(res),
      })),
      listStatus: summarizeCommandForDigest(params.listResult),
      testRuns: params.testRuns.map((run) => {
        const allowPrefixRecovery =
          run.validation.parseError !== undefined &&
          isInterruptedOrTruncatedTestResult(run.testResult);
        const extracted = extractExecutedCasesForDigest(run.testResult.stdout, allowPrefixRecovery);
        const evidenceValidation = run.recoveredPrefixValidation ?? run.validation;
        return {
          runIndex: run.runIndex,
          goToolExitCode: run.testResult.exitCode,
          goToolSignal: run.testResult.signal,
          goToolTimedOut: run.testResult.timedOut,
          goToolReaped: run.testResult.reaped,
          outputTruncated: run.testResult.outputTruncated,
          validatorExitCode: run.validation.validatorExitCode,
          valid: run.validation.valid,
          outcome: run.validation.outcome,
          reason: run.validation.reason,
          counts: evidenceValidation.counts,
          packageSummaries: [...run.validation.packageSummaries].sort((a, b) =>
            a.package < b.package ? -1 : a.package > b.package ? 1 : 0,
          ),
          executedCases: extracted.executedCases,
          ...(extracted.parseError !== undefined ? { parseError: extracted.parseError } : {}),
          ...(run.recoveredPrefixValidation !== undefined ? { prefixRecovered: true } : {}),
          missingPackages: sortStrings(run.validation.missingPackages),
          missingCases: [...run.validation.missingCases]
            .map((c) => `${c.package}::${c.test}`)
            .sort(),
          unapprovedSkips: [...run.validation.unapprovedSkips]
            .map((c) => (c.test !== undefined ? `${c.package}::${c.test}` : c.package))
            .sort(),
          failedCases: [...evidenceValidation.failedCases]
            .map((c) => (c.test !== undefined ? `${c.package}::${c.test}` : c.package))
            .sort(),
          buildFailedPackages: sortStrings(evidenceValidation.buildFailedPackages),
          cachedPackages: sortStrings(run.validation.cachedPackages),
          violations: sortStrings(run.validation.violations),
        };
      }),
      sourceImmutable: params.sourceImmutable,
      scratchCleanedUp: params.scratchCleanedUp,
      diagnosticCode: params.diagnosticCode,
    }),
  );
}

function computeAggregateObservationDigest(params: {
  readonly executionBoundary: GoExecutionBoundaryMode;
  readonly isolationVerified: boolean;
  readonly manifestProfileDigest: string;
  readonly moduleResults: readonly GoCandidateModuleResult[];
}): string {
  return sha256Hex(
    canonicalJson({
      schemaVersion: 'go-g2-aggregate-observation/v1',
      executionBoundary: params.executionBoundary,
      isolationVerified: params.isolationVerified,
      manifestProfileDigest: params.manifestProfileDigest,
      modules: [...params.moduleResults]
        .sort((a, b) => (a.moduleRoot < b.moduleRoot ? -1 : a.moduleRoot > b.moduleRoot ? 1 : 0))
        .map((m) => ({
          moduleRoot: m.moduleRoot,
          workspaceMode: m.workspaceMode,
          ...(m.workspaceFile !== undefined ? { workspaceFile: m.workspaceFile } : {}),
          moduleDigests: m.verification.evidence.moduleDigests,
          observationDigest: m.observationDigest,
          moduleEvidenceDigest: m.verification.evidenceDigest,
          outcome: m.verification.result.outcome,
          reason: m.verification.result.reason,
          diagnosticCode: m.diagnosticCode,
        })),
    }),
  );
}

function buildEvidencePayload(
  config: GoCandidateConfig,
  moduleRoot: string,
  workspaceMode: GoWorkspaceMode,
  selectedPackages: readonly string[],
  selectedCases: readonly string[],
  toolExits: readonly GoToolExitStatus[],
  validatorExits: readonly GoToolExitStatus[],
  counts: GoCaseCounts,
  moduleDigests: GoModuleDigests,
  extraFixtureVersions: Readonly<Record<string, string>>,
  workspaceFile?: string,
  effectiveBuildTags?: readonly string[],
): GoEvidencePayload {
  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: config.toolchain.goVersion,
    goos: config.toolchain.goos,
    goarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    buildTags: [...(effectiveBuildTags ?? config.toolchain.buildTags)],
    extraFlags: [...config.toolchain.extraFlags],
    moduleRoot,
    workspaceMode,
    ...(workspaceFile !== undefined ? { workspaceFile } : {}),
    moduleDigests,
    selectedPackages: [...selectedPackages],
    selectedCases: [...selectedCases],
    fixtureVersions: { ...(config.fixtureVersions ?? {}), ...extraFixtureVersions },
    counts,
    toolExits: [...toolExits],
    validatorExits: [...validatorExits],
  };
}

function pushObservedToolExit(
  toolExits: GoToolExitStatus[],
  tool: string,
  result: GoBoundedCommandResult,
): void {
  // Never fabricate a numeric exit code when the tool exit was not observed (exitCode === null).
  if (result.exitCode === null) return;
  toolExits.push({
    tool,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
  });
}

function isCommandUnavailable(result: GoBoundedCommandResult): {
  unavailable: boolean;
  reason: VerificationReason;
  diagnosticCode: GoCandidateDiagnosticCode;
} {
  if (!result.reaped) {
    return {
      unavailable: true,
      reason: 'execution_interrupted',
      diagnosticCode: 'execution_interrupted',
    };
  }
  if (result.timedOut) {
    return {
      unavailable: true,
      reason: 'execution_timed_out',
      diagnosticCode: 'execution_timed_out',
    };
  }
  if (result.diagnosticCode === 'spawn_error') {
    const reason: VerificationReason =
      result.spawnErrorCode === 'EACCES' || result.spawnErrorCode === 'EPERM'
        ? 'sandbox_denied'
        : 'runtime_unavailable';
    return {
      unavailable: true,
      reason,
      diagnosticCode: 'toolchain_unavailable',
    };
  }
  return { unavailable: false, reason: 'verified_pass', diagnosticCode: 'ok' };
}

function recordNonTestCommandObservations(
  observations: ModuleObservationEntry[],
  result: GoBoundedCommandResult,
  failureDiagnostic: GoCandidateDiagnosticCode,
): void {
  const unavail = isCommandUnavailable(result);
  if (unavail.unavailable) {
    if (result.exitCode !== null && result.exitCode !== 0) {
      observations.push({
        outcome: 'assertion_failure',
        reason: 'build_or_validation_failed',
        diagnosticCode: failureDiagnostic,
      });
    }
    observations.push({
      outcome: 'unavailable',
      reason: unavail.reason,
      diagnosticCode: unavail.diagnosticCode,
    });
    return;
  }
  if (result.outputTruncated) {
    if (result.exitCode !== null && result.exitCode !== 0) {
      observations.push({
        outcome: 'assertion_failure',
        reason: 'build_or_validation_failed',
        diagnosticCode: failureDiagnostic,
      });
    }
    observations.push({
      outcome: 'unknown',
      reason: 'missing_evidence',
      diagnosticCode: 'output_truncated',
    });
    return;
  }
  if (result.exitCode === null && result.signal === null) {
    observations.push({
      outcome: 'unknown',
      reason: 'unknown_outcome',
      diagnosticCode: 'unknown_exit_status',
    });
    return;
  }
  if (!result.ok) {
    observations.push({
      outcome: 'assertion_failure',
      reason: 'build_or_validation_failed',
      diagnosticCode: failureDiagnostic,
    });
  }
}

function recordVersionCommandObservations(
  observations: ModuleObservationEntry[],
  validatorExits: GoToolExitStatus[],
  result: GoBoundedCommandResult,
  toolchain: GoToolchainConfig,
): boolean {
  const unavail = isCommandUnavailable(result);
  if (unavail.unavailable) {
    observations.push({
      outcome: 'unavailable',
      reason: unavail.reason,
      diagnosticCode: unavail.diagnosticCode,
    });
    return true;
  }
  if (result.outputTruncated) {
    observations.push({
      outcome: 'unknown',
      reason: 'missing_evidence',
      diagnosticCode: 'output_truncated',
    });
    return true;
  }
  if (!result.ok || result.exitCode !== 0) {
    observations.push({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: 'toolchain_unavailable',
    });
    return true;
  }
  const match = GO_VERSION_LINE_PATTERN.exec(result.stdout.trim());
  if (
    !match ||
    match[1] !== toolchain.goVersion ||
    match[2] !== toolchain.goos ||
    match[3] !== toolchain.goarch
  ) {
    validatorExits.push({ tool: 'validator:go-version', exitCode: 1 });
    observations.push({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: 'toolchain_mismatch',
    });
    return true;
  }
  validatorExits.push({ tool: 'validator:go-version', exitCode: 0 });
  return false;
}

function isPreinstalledGoAvailable(executablePath: string): boolean {
  try {
    const st = statSync(executablePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function aggregateObservationsWithRetention(
  observations: readonly ModuleObservationEntry[],
  evidenceDigestHint: string,
): {
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly diagnosticCode: GoCandidateDiagnosticCode;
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

function buildRetainedVerificationResult(
  params: Parameters<typeof buildGoVerificationResult>[0],
  retainedProductFailure: boolean,
): GoVerificationResultBundle {
  const bundle = buildGoVerificationResult(params);
  if (retainedProductFailure && !bundle.classification.isRetainedProductFailure) {
    return {
      ...bundle,
      classification: {
        ...bundle.classification,
        isRetainedProductFailure: true,
        isRetryableUnavailable: false,
        isFailClosed: true,
      },
    };
  }
  return bundle;
}

/**
 * Re-use G1 prerequisite discovery to detect real host Go toolchain and
 * shared cache base without creating private caches or setting `GOCACHE`.
 */
export function discoverRealGoG2Prerequisites(): RealGoHostPrerequisites {
  return checkRealGoHostPrerequisites();
}

/**
 * Build an approved #79 `ApprovedProfileManifest` for the generic Go G2
 * focused candidate gate (`network: 'none'`, read-only input, disposable
 * scratch outside checkout, pinned module/toolchain/flags/targets/bounds).
 */
export function createGoCandidateProfile(
  config: GoCandidateProfileConfig,
): ApprovedProfileManifest {
  if (config.network !== 'none') {
    throw new PostboxError('FORBIDDEN', 'Go candidate gate profile requires network=none');
  }
  assertFixtureVersions(config.fixtureVersions);
  validateToolchainFlagPins(config.toolchain);

  const executionBoundary: GoExecutionBoundaryMode =
    config.executionBoundary ?? 'in_boundary_runner';
  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    executionBoundary,
  };
  if (config.buildTargets !== undefined) {
    if (config.buildTargets.length > 0) {
      const validated = validateGoPackageSelection(config.buildTargets);
      if (!validated.valid) {
        throw new PostboxError('INVALID_BODY', 'buildTargets contains an invalid package selector');
      }
      extraInputs.buildTargets = [...validated.packages];
    } else {
      extraInputs.buildTargets = [];
    }
  }
  if (config.repeatWarmCacheRuns !== undefined) {
    extraInputs.repeatWarmCacheRuns = validateRepeatCount(config.repeatWarmCacheRuns);
  }
  if (config.rootSharedPaths !== undefined && config.rootSharedPaths.length > 0) {
    extraInputs.rootSharedPaths = sortStrings(config.rootSharedPaths);
  }
  if (config.modules !== undefined && config.modules.length > 0) {
    extraInputs.modules = normalizeModulesForManifest(config.modules);
  }

  return buildGoProfileManifest({
    checkId: config.checkId ?? DEFAULT_GO_G2_CHECK_ID,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G2_PROFILE_VERSION,
    requiredCapabilities: config.requiredCapabilities ?? ['go', 'offline_build'],
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G2_RESOURCE_BOUNDS,
    network: config.network,
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G2_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G2_EXPECTED_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G2_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G2_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: config.toolchain,
    ...(config.moduleDigests !== undefined ? { moduleDigests: config.moduleDigests } : {}),
    ...(config.selectedPackages !== undefined ? { selectedPackages: config.selectedPackages } : {}),
    ...(config.selectedCases !== undefined ? { selectedCases: config.selectedCases } : {}),
    ...(config.fixtureVersions !== undefined ? { fixtureVersions: config.fixtureVersions } : {}),
    extraInputs,
  });
}

/**
 * Derive the canonical pinned `ApprovedProfileManifest` directly from a
 * `GoCandidateConfig` so callers and runners bind identical manifest digests.
 */
export function createGoCandidateProfileFromConfig(
  config: GoCandidateConfig,
): ApprovedProfileManifest {
  if (!Array.isArray(config.modules) || config.modules.length === 0) {
    throw new PostboxError('INVALID_BODY', 'config.modules must be a non-empty array');
  }
  const seenRoots = new Set<string>();
  for (const mod of config.modules) {
    if (seenRoots.has(mod.moduleRoot)) {
      throw new PostboxError('INVALID_BODY', `duplicate moduleRoot in config: ${mod.moduleRoot}`);
    }
    seenRoots.add(mod.moduleRoot);
    resolveEffectiveModuleBuildTags(config.toolchain.buildTags, mod.buildTags);
    if (mod.buildTargets.length > 0) {
      const checked = validateGoPackageSelection(mod.buildTargets);
      if (!checked.valid) {
        throw new PostboxError('INVALID_BODY', 'buildTargets contains an invalid package selector');
      }
    }
  }
  const primary = config.modules[0]!;
  const approvedModuleRoots = config.modules.map((m) => m.moduleRoot);
  const approvedWorkspaceFiles = config.modules
    .map((m) => m.workspaceFile)
    .filter((f): f is string => f !== undefined);
  const resourceBounds = resolveEffectiveResourceBounds(config);
  const pinnedRepeats = validateRepeatCount(config.repeatWarmCacheRuns);

  return createGoCandidateProfile({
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
    resourceBounds,
    network: 'none',
    executionBoundary: config.executionBoundary,
    moduleConfig: {
      moduleRoot: primary.moduleRoot,
      workspaceMode: primary.workspaceMode,
      ...(primary.workspaceFile !== undefined ? { workspaceFile: primary.workspaceFile } : {}),
      approvedModuleRoots,
      ...(approvedWorkspaceFiles.length > 0 ? { approvedWorkspaceFiles } : {}),
    },
    modules: config.modules,
    ...(config.rootSharedPaths !== undefined ? { rootSharedPaths: config.rootSharedPaths } : {}),
    toolchain: config.toolchain,
    ...(primary.moduleDigests !== undefined ? { moduleDigests: primary.moduleDigests } : {}),
    buildTargets: sortStrings(config.modules.flatMap((m) => m.buildTargets)),
    repeatWarmCacheRuns: pinnedRepeats,
    ...(config.fixtureVersions !== undefined ? { fixtureVersions: config.fixtureVersions } : {}),
  });
}

function isValidFileListField(raw: string): boolean {
  if (raw.length === 0) return true;
  if (CONTROL_CHARS.test(raw)) return false;
  const parts = raw.split(',');
  return parts.every((entry) => entry.length > 0 && entry.trim() === entry && !/\s/.test(entry));
}

function parseGoListInventoryTestPackagesStrict(stdout: string): StrictInventoryParseResult {
  if (typeof stdout !== 'string') {
    return { ok: false, packages: [], error: 'inventory stdout must be a string' };
  }
  const testPackages = new Set<string>();
  const seenImportPaths = new Set<string>();
  const lines = stdout.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const parts = line.split('\t');
    if (parts.length !== 6) {
      return {
        ok: false,
        packages: [],
        error: `corrupt go list inventory row at line ${i + 1}: expected 6 tab-separated fields`,
      };
    }
    const [importPath, pkgName, dir, goFiles, testGoFiles, xTestGoFiles] = parts as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (
      importPath.length === 0 ||
      importPath.trim() !== importPath ||
      /\s/.test(importPath) ||
      CONTROL_CHARS.test(importPath)
    ) {
      return {
        ok: false,
        packages: [],
        error: `invalid import path at line ${i + 1}`,
      };
    }
    if (pkgName.length === 0 || pkgName.trim() !== pkgName || CONTROL_CHARS.test(pkgName)) {
      return {
        ok: false,
        packages: [],
        error: `invalid package name at line ${i + 1}`,
      };
    }
    if (dir.length === 0 || dir.trim() !== dir || CONTROL_CHARS.test(dir)) {
      return {
        ok: false,
        packages: [],
        error: `invalid package directory at line ${i + 1}`,
      };
    }
    if (
      !isValidFileListField(goFiles) ||
      !isValidFileListField(testGoFiles) ||
      !isValidFileListField(xTestGoFiles)
    ) {
      return {
        ok: false,
        packages: [],
        error: `invalid file list field at line ${i + 1}`,
      };
    }
    if (seenImportPaths.has(importPath)) {
      return {
        ok: false,
        packages: [],
        error: `duplicate go list inventory entry at line ${i + 1}`,
      };
    }
    seenImportPaths.add(importPath);
    if (testGoFiles.length > 0 || xTestGoFiles.length > 0) {
      testPackages.add(importPath);
    }
  }
  return {
    ok: true,
    packages: [...testPackages].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/**
 * Parse lines produced by `go list -f GO_LIST_INVENTORY_FORMAT` and return
 * sorted unique import paths for packages containing `TestGoFiles` or
 * `XTestGoFiles`. Fails closed on any corrupt or ambiguous nonblank row.
 */
export function parseGoListInventoryTestPackages(stdout: string): readonly string[] {
  const parsed = parseGoListInventoryTestPackagesStrict(stdout);
  if (!parsed.ok) {
    throw new PostboxError('INVALID_BODY', parsed.error ?? 'corrupt go list inventory output');
  }
  return parsed.packages;
}

/**
 * Execute the focused Go G2 candidate gate across affected approved modules
 * (one independent run per module). Verifies manifest identity, selection,
 * immutable sources & parent workspaces, `go vet`, explicit
 * `go build -o <scratch>/bin/...`, strict `go list` inventory,
 * `go test -count=1 -mod=readonly -buildvcs=false -json` (optionally repeated
 * against the same warm cache), independent JSON & exit code validation,
 * disposable scratch cleanup, and canonical A2 observation binding.
 */
export async function runGoCandidateCheck(
  input: VerificationCheckInput,
  config: GoCandidateConfig,
  options: GoCandidateRunOptions,
): Promise<GoCandidateCheckResult> {
  if (!conforms(sharedDefinition('VerificationCheckInput'), input)) {
    throw new PostboxError(
      'INVALID_BODY',
      'checkInput does not conform to VerificationCheckInput schema',
    );
  }
  if (input.stage !== 'work' || input.target.kind !== 'candidate') {
    throw new PostboxError(
      'FORBIDDEN',
      'Go G2 candidate check requires stage=work and target.kind=candidate',
    );
  }
  if (!Array.isArray(config.modules) || config.modules.length === 0) {
    throw new PostboxError('INVALID_BODY', 'config.modules must be a non-empty array');
  }
  if (
    config.executionBoundary !== 'in_boundary_runner' &&
    config.executionBoundary !== 'trusted_host_synthetic_only'
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'executionBoundary must be in_boundary_runner or trusted_host_synthetic_only',
    );
  }
  if (
    config.executionBoundary === 'trusted_host_synthetic_only' &&
    config.untrustedBoundary === true
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'trusted_host_synthetic_only is forbidden in untrusted boundaries',
    );
  }
  if (
    config.approvedTool.expectedGoVersion !== undefined &&
    config.approvedTool.expectedGoVersion !== config.toolchain.goVersion
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'approvedTool.expectedGoVersion does not match toolchain.goVersion',
    );
  }

  const pinnedRepeatRuns = validateRepeatCount(config.repeatWarmCacheRuns);
  const requestedRepeatRuns = validateRepeatCount(options.repeatWarmCacheRuns ?? pinnedRepeatRuns);
  if (requestedRepeatRuns < pinnedRepeatRuns) {
    throw new PostboxError(
      'FORBIDDEN',
      'options.repeatWarmCacheRuns cannot weaken pinned config.repeatWarmCacheRuns',
    );
  }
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

  // Build and verify approved G2 manifest identity before any dispatch.
  const manifest = createGoCandidateProfileFromConfig(config);
  if (options.manifest !== undefined) {
    const validated = validateApprovedProfileManifest(options.manifest);
    if (
      validated.checkId !== manifest.checkId ||
      validated.profileVersion !== manifest.profileVersion ||
      validated.inputsDigest !== manifest.inputsDigest ||
      validated.profileDigest !== manifest.profileDigest
    ) {
      throw new PostboxError('FORBIDDEN', 'manifest does not match approved Go G2 profile');
    }
  }
  if (options.manifestDigest !== undefined) {
    if (
      !SHA256_HEX_PATTERN.test(options.manifestDigest) ||
      !digestsEqual(options.manifestDigest, manifest.profileDigest)
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'manifestDigest pin does not match approved Go G2 profile',
      );
    }
  }
  if (
    input.checkId !== manifest.checkId ||
    input.profileVersion !== manifest.profileVersion ||
    !digestsEqual(input.profileDigest, manifest.profileDigest)
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'checkInput identity does not match approved Go G2 profile manifest',
    );
  }

  const canonicalRepoRoot = canonicalizeRepoRoot(config.repoRoot);
  const effectiveCheckoutRoots = buildEffectiveCheckoutRoots(
    canonicalRepoRoot,
    config.checkoutRoots,
  );
  const approvedModuleRoots = config.modules.map((m) => m.moduleRoot);
  const approvedWorkspaceFiles = config.modules
    .map((m) => m.workspaceFile)
    .filter((f): f is string => f !== undefined);
  const isolationVerified = false;
  const moduleMap = new Map(config.modules.map((m) => [m.moduleRoot, m]));

  const buildEarlyFallback = (
    status: GoCandidateCheckResult['status'],
    outcome: VerificationOutcome,
    reason: VerificationReason,
    diagnosticCode: GoCandidateDiagnosticCode,
    fallbackModule: GoCandidateModuleConfig,
    validatorExits: readonly GoToolExitStatus[] = [],
  ): GoCandidateCheckResult => {
    const observed = tryObserveFallbackModuleDigests(
      canonicalRepoRoot,
      fallbackModule,
      approvedModuleRoots,
      approvedWorkspaceFiles,
      resolvePreparedDepsMetadataForModule(
        options,
        fallbackModule.moduleRoot,
        config.modules.length,
      ),
    );
    const observationDigest = computeModuleObservationDigest({
      executionBoundary: config.executionBoundary,
      isolationVerified,
      manifestProfileDigest: manifest.profileDigest,
      moduleRoot: fallbackModule.moduleRoot,
      workspaceMode: fallbackModule.workspaceMode,
      ...(fallbackModule.workspaceFile !== undefined
        ? { workspaceFile: fallbackModule.workspaceFile }
        : {}),
      moduleDigests: observed.observed ? observed.digests : null,
      selectedPackages: [],
      broadened: false,
      triggerReasons: [],
      effectiveBuildTags: resolveEffectiveModuleBuildTags(
        config.toolchain.buildTags,
        fallbackModule.buildTags,
      ),
      effectiveExtraFlags: config.toolchain.extraFlags,
      buildTargets: fallbackModule.buildTargets,
      expectedTestPackages: [],
      repeatWarmCacheRuns: requestedRepeatRuns,
      buildResults: [],
      testRuns: [],
      sourceImmutable: true,
      scratchCleanedUp: true,
      diagnosticCode,
    });
    const overall = buildGoVerificationResult({
      checkInput: input,
      outcome,
      reason,
      trusted: true,
      requireValidatorExits: false,
      evidence: buildEvidencePayload(
        config,
        fallbackModule.moduleRoot,
        fallbackModule.workspaceMode,
        [],
        [],
        [],
        validatorExits,
        { passed: 0, failed: 0, skipped: 0 },
        observed.digests,
        {
          [RESERVED_OBSERVATION_KEY]: observationDigest,
          [RESERVED_DIGESTS_OBSERVED_KEY]: observed.observed ? 'true' : 'false',
        },
        fallbackModule.workspaceFile,
        resolveEffectiveModuleBuildTags(config.toolchain.buildTags, fallbackModule.buildTags),
      ),
    });
    return {
      status,
      executionBoundary: config.executionBoundary,
      isolationVerified,
      moduleResults: [],
      overall,
      observationDigest,
      diagnosticCode,
    };
  };

  // 1. Resolve selection BEFORE checking tool availability so unrelated changes stay no_go_changes.
  const selection = planGoModuleChecks(
    {
      approvedModules: config.modules,
      ...(config.rootSharedPaths !== undefined ? { rootSharedPaths: config.rootSharedPaths } : {}),
    },
    options.changedPaths,
  );

  if (selection.status === 'no_go_changes') {
    return buildEarlyFallback(
      'no_go_changes',
      'unavailable',
      'input_unavailable',
      'no_go_changes',
      config.modules[0]!,
    );
  }

  if (selection.status === 'selection_invalid' || selection.plans.length === 0) {
    const diag: GoCandidateDiagnosticCode =
      selection.diagnosticCode === 'empty_selection' ? 'empty_selection' : 'selection_invalid';
    return buildEarlyFallback(
      'selection_invalid',
      'assertion_failure',
      'contract_or_output_mismatch',
      diag,
      config.modules[0]!,
      [{ tool: 'validator:selection', exitCode: 1 }],
    );
  }

  const primarySelectedModule = moduleMap.get(selection.plans[0]!.moduleRoot) ?? config.modules[0]!;

  // 2. Distinguish missing preinstalled Go binary (`unavailable`) from `assertion_failure`.
  if (!isPreinstalledGoAvailable(config.approvedTool.executablePath)) {
    return buildEarlyFallback(
      'unavailable',
      'unavailable',
      'runtime_unavailable',
      'toolchain_unavailable',
      primarySelectedModule,
    );
  }

  // 3. Enforce canonical actual repoRoot exclusion from scratchBaseDir before creating scratch or dispatching.
  if (!isScratchExcludedFromCheckouts(config.scratchBaseDir, effectiveCheckoutRoots)) {
    return buildEarlyFallback(
      'unavailable',
      'unavailable',
      'sandbox_denied',
      'scratch_inside_checkout',
      primarySelectedModule,
    );
  }

  const effectivePlans = enforceApprovedPackageResolverPlans(selection.plans, moduleMap);

  // 4. Verify all affected module pins and baseline all source snapshots before launching any commands.
  const verifiedInitialDigests = new Map<string, GoModuleDigests>();
  const resolvedModules = new Map<string, ResolvedGoModuleWorkspace>();
  const absModuleRoots = new Map<string, string>();
  const initialSourceSnapshots = new Map<string, GoModuleSourceSnapshot>();
  for (const plan of effectivePlans) {
    const moduleCfg = moduleMap.get(plan.moduleRoot)!;
    const resolvedModule = resolveApprovedGoModuleRoot(
      {
        moduleRoot: plan.moduleRoot,
        workspaceMode: plan.workspaceMode,
        ...(plan.workspaceFile !== undefined ? { workspaceFile: plan.workspaceFile } : {}),
        approvedModuleRoots,
        ...(approvedWorkspaceFiles.length > 0 ? { approvedWorkspaceFiles } : {}),
      },
      { repoRoot: canonicalRepoRoot },
    );
    resolvedModules.set(plan.moduleRoot, resolvedModule);
    const absModuleRoot =
      resolvedModule.moduleRoot === '.'
        ? canonicalRepoRoot
        : resolve(canonicalRepoRoot, resolvedModule.moduleRoot);
    absModuleRoots.set(plan.moduleRoot, absModuleRoot);
    const observedPrepared = resolvePreparedDepsMetadataForModule(
      options,
      resolvedModule.moduleRoot,
      config.modules.length,
    );
    const initialDigests = verifyAndObserveModuleDigests(
      canonicalRepoRoot,
      resolvedModule,
      moduleCfg.moduleDigests,
      observedPrepared,
    );
    verifiedInitialDigests.set(plan.moduleRoot, initialDigests);
    initialSourceSnapshots.set(plan.moduleRoot, snapshotModuleSourceDigests(absModuleRoot));
  }

  interface ModuleRunDraft {
    readonly plan: GoModuleCheckPlan;
    readonly moduleCfg: GoCandidateModuleConfig;
    readonly resolvedModule: ResolvedGoModuleWorkspace;
    readonly absModuleRoot: string;
    readonly moduleDigests: GoModuleDigests;
    readonly observedPrepared: Readonly<Record<string, NormalizedProfileInputValue>> | undefined;
    readonly effectiveBuildTags: readonly string[];
    readonly selectedPackages: readonly string[];
    readonly toolExits: GoToolExitStatus[];
    readonly validatorExits: GoToolExitStatus[];
    readonly buildResults: GoBoundedCommandResult[];
    readonly builtBinaries: string[];
    readonly testRuns: GoCandidateTestRunRecord[];
    readonly observations: ModuleObservationEntry[];
    readonly versionResult?: GoBoundedCommandResult;
    readonly vetResult?: GoBoundedCommandResult;
    readonly listResult?: GoBoundedCommandResult;
    readonly expectedTestPackages: readonly string[];
    readonly counts: GoCaseCounts;
    readonly scratchCleanedUp: boolean;
    readonly requireValidatorExits: boolean;
    sourceImmutable: boolean;
    sourceMutatedRecorded: boolean;
  }

  const moduleDrafts: ModuleRunDraft[] = [];

  for (const plan of effectivePlans) {
    const moduleCfg = moduleMap.get(plan.moduleRoot)!;
    const resolvedModule = resolvedModules.get(plan.moduleRoot)!;
    const absModuleRoot = absModuleRoots.get(plan.moduleRoot)!;
    const moduleDigests = verifiedInitialDigests.get(plan.moduleRoot)!;
    const initialSourceSnap = initialSourceSnapshots.get(plan.moduleRoot)!;
    const observedPrepared = resolvePreparedDepsMetadataForModule(
      options,
      resolvedModule.moduleRoot,
      config.modules.length,
    );
    const effectiveBuildTags = resolveEffectiveModuleBuildTags(
      config.toolchain.buildTags,
      moduleCfg.buildTags,
    );

    const selectedPkgValidation = validateGoPackageSelection(plan.selectedPackages);
    if (!selectedPkgValidation.valid) {
      moduleDrafts.push({
        plan,
        moduleCfg,
        resolvedModule,
        absModuleRoot,
        moduleDigests,
        observedPrepared,
        effectiveBuildTags,
        selectedPackages: [],
        toolExits: [],
        validatorExits: [{ tool: 'validator:selection', exitCode: 1 }],
        buildResults: [],
        builtBinaries: [],
        testRuns: [],
        observations: [
          {
            outcome: 'assertion_failure',
            reason: 'contract_or_output_mismatch',
            diagnosticCode: selectedPkgValidation.diagnosticCode,
          },
        ],
        expectedTestPackages: [],
        counts: { passed: 0, failed: 0, skipped: 0 },
        scratchCleanedUp: true,
        requireValidatorExits: false,
        sourceImmutable: true,
        sourceMutatedRecorded: false,
      });
      continue;
    }

    const toolExits: GoToolExitStatus[] = [];
    const validatorExits: GoToolExitStatus[] = [];
    const buildResults: GoBoundedCommandResult[] = [];
    const builtBinaries: string[] = [];
    const testRuns: GoCandidateTestRunRecord[] = [];
    const observations: ModuleObservationEntry[] = [];
    let versionResult: GoBoundedCommandResult | undefined;
    let vetResult: GoBoundedCommandResult | undefined;
    let listResult: GoBoundedCommandResult | undefined;
    let expectedTestPackages: readonly string[] = [];
    let sourceImmutable = true;
    let sourceMutatedRecorded = false;
    let totalPassed = 0;
    let totalFailed = 0;
    let totalSkipped = 0;

    const scratchRes = await withDisposableScratch(
      {
        scratchBaseDir: config.scratchBaseDir,
        checkoutRoots: effectiveCheckoutRoots,
        fs: options.scratchFs,
      },
      async (scratchDir) => {
        let env: Readonly<Record<string, string>>;
        try {
          env = buildGoExecutionEnv(
            {
              workspaceMode: resolvedModule.workspaceMode,
              ...(resolvedModule.workspaceFile !== undefined
                ? {
                    workspaceFile: resolvedModule.workspaceFile,
                    approvedWorkspaceFiles,
                    repoRoot: canonicalRepoRoot,
                  }
                : {}),
              checkoutRoots: effectiveCheckoutRoots,
              cgoRequired: config.toolchain.cgoRequired,
              goos: config.toolchain.goos,
              goarch: config.toolchain.goarch,
              ...(config.cCompilerPath !== undefined
                ? { cCompilerPath: config.cCompilerPath }
                : {}),
              ...(config.preparedModuleCachePath !== undefined
                ? { preparedModuleCachePath: config.preparedModuleCachePath }
                : {}),
              ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
              ...(config.inheritedPath !== undefined
                ? { inheritedPath: config.inheritedPath }
                : {}),
              ...(config.baseEnv !== undefined ? { baseEnv: config.baseEnv } : {}),
              cachePolicy: config.toolchain.cachePolicy,
            },
            scratchDir,
          );
        } catch {
          observations.push({
            outcome: 'unavailable',
            reason: 'sandbox_denied',
            diagnosticCode: 'cache_denied',
          });
          return;
        }

        try {
          // 0. Always verify actual go version and target match pinned toolchain inside the runner.
          versionResult = await runBoundedGoCommand(
            {
              executablePath: config.approvedTool.executablePath,
              approvedTool: config.approvedTool,
              executionBoundary: config.executionBoundary,
              ...(config.untrustedBoundary !== undefined
                ? { untrustedBoundary: config.untrustedBoundary }
                : {}),
              subcommand: 'version',
              args: [],
              cwd: absModuleRoot,
              env,
              scratchDir,
              timeoutMs: commandTimeoutMs,
              maxOutputBytes: commandMaxOutputBytes,
            },
            options.runner,
          );
          pushObservedToolExit(toolExits, 'go:version', versionResult);
          if (
            recordVersionCommandObservations(
              observations,
              validatorExits,
              versionResult,
              config.toolchain,
            )
          ) {
            return;
          }

          // 1. go vet
          const vetFlagArgs = buildSubcommandFlagArgs(
            'vet',
            effectiveBuildTags,
            config.toolchain.extraFlags,
          );
          vetResult = await runBoundedGoCommand(
            {
              executablePath: config.approvedTool.executablePath,
              approvedTool: config.approvedTool,
              executionBoundary: config.executionBoundary,
              ...(config.untrustedBoundary !== undefined
                ? { untrustedBoundary: config.untrustedBoundary }
                : {}),
              subcommand: 'vet',
              args: [...vetFlagArgs, ...selectedPkgValidation.packages],
              cwd: absModuleRoot,
              env,
              scratchDir,
              timeoutMs: commandTimeoutMs,
              maxOutputBytes: commandMaxOutputBytes,
            },
            options.runner,
          );
          pushObservedToolExit(toolExits, 'go:vet', vetResult);
          if (!vetResult.ok || vetResult.exitCode === null) {
            recordNonTestCommandObservations(observations, vetResult, 'vet_failed');
            return;
          }

          // 2. go build each configured target strictly into disposable scratch
          if (moduleCfg.buildTargets.length > 0) {
            const binDir = join(scratchDir, 'bin');
            mkdirSync(binDir, { recursive: true, mode: 0o700 });
            const seenNames = new Set<string>();
            const buildFlagArgs = buildSubcommandFlagArgs(
              'build',
              effectiveBuildTags,
              config.toolchain.extraFlags,
            );
            for (let i = 0; i < moduleCfg.buildTargets.length; i += 1) {
              const target = moduleCfg.buildTargets[i]!;
              const outPath = join(binDir, deriveBinaryName(target, i, seenNames));
              const buildRes = await runBoundedGoCommand(
                {
                  executablePath: config.approvedTool.executablePath,
                  approvedTool: config.approvedTool,
                  executionBoundary: config.executionBoundary,
                  ...(config.untrustedBoundary !== undefined
                    ? { untrustedBoundary: config.untrustedBoundary }
                    : {}),
                  subcommand: 'build',
                  args: [...buildFlagArgs, `-o=${outPath}`, target],
                  cwd: absModuleRoot,
                  env,
                  scratchDir,
                  timeoutMs: commandTimeoutMs,
                  maxOutputBytes: commandMaxOutputBytes,
                },
                options.runner,
              );
              buildResults.push(buildRes);
              pushObservedToolExit(toolExits, `go:build:${target}`, buildRes);
              if (!buildRes.ok || buildRes.exitCode === null) {
                recordNonTestCommandObservations(observations, buildRes, 'build_failed');
                return;
              }
              builtBinaries.push(outPath);
            }
          }

          // 3. go list expected test packages via approved fixed inventory template
          const listFlagArgs = buildSubcommandFlagArgs(
            'list',
            effectiveBuildTags,
            config.toolchain.extraFlags,
          );
          listResult = await runBoundedGoCommand(
            {
              executablePath: config.approvedTool.executablePath,
              approvedTool: config.approvedTool,
              executionBoundary: config.executionBoundary,
              ...(config.untrustedBoundary !== undefined
                ? { untrustedBoundary: config.untrustedBoundary }
                : {}),
              subcommand: 'list',
              args: [
                ...listFlagArgs,
                '-f',
                GO_LIST_INVENTORY_FORMAT,
                ...selectedPkgValidation.packages,
              ],
              cwd: absModuleRoot,
              env,
              scratchDir,
              timeoutMs: commandTimeoutMs,
              maxOutputBytes: commandMaxOutputBytes,
            },
            options.runner,
          );
          pushObservedToolExit(toolExits, 'go:list', listResult);
          if (!listResult.ok || listResult.exitCode === null) {
            recordNonTestCommandObservations(observations, listResult, 'list_failed');
            return;
          }

          const inventory = parseGoListInventoryTestPackagesStrict(listResult.stdout);
          if (!inventory.ok) {
            validatorExits.push({ tool: 'validator:go-list-inventory', exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'list_inventory_invalid',
            });
            return;
          }
          expectedTestPackages = inventory.packages;
          if (expectedTestPackages.length === 0) {
            validatorExits.push({ tool: 'validator:go-list-inventory', exitCode: 1 });
            observations.push({
              outcome: 'assertion_failure',
              reason: 'contract_or_output_mismatch',
              diagnosticCode: 'empty_test_packages',
            });
            return;
          }
          validatorExits.push({ tool: 'validator:go-list-inventory', exitCode: 0 });

          // 4. go test -json (repeated requestedRepeatRuns times against the same warm cache)
          const testFlagArgs = buildSubcommandFlagArgs(
            'test',
            effectiveBuildTags,
            config.toolchain.extraFlags,
          );
          for (let runIdx = 1; runIdx <= requestedRepeatRuns; runIdx += 1) {
            const runLabel = requestedRepeatRuns > 1 ? `-run-${runIdx}` : '';
            const testResult = await runBoundedGoCommand(
              {
                executablePath: config.approvedTool.executablePath,
                approvedTool: config.approvedTool,
                executionBoundary: config.executionBoundary,
                ...(config.untrustedBoundary !== undefined
                  ? { untrustedBoundary: config.untrustedBoundary }
                  : {}),
                subcommand: 'test',
                args: [...testFlagArgs, ...expectedTestPackages],
                cwd: absModuleRoot,
                env,
                scratchDir,
                timeoutMs: commandTimeoutMs,
                maxOutputBytes: commandMaxOutputBytes,
              },
              options.runner,
            );

            const validation = validateGoTestResults({
              stdout: testResult.stdout,
              goToolExitCode: testResult.exitCode,
              goToolSignal: testResult.signal,
              goToolTimedOut: testResult.timedOut,
              expectedPackages: expectedTestPackages,
              ...(moduleCfg.requiredCases !== undefined
                ? { requiredCases: moduleCfg.requiredCases }
                : {}),
              ...(moduleCfg.approvedSkips !== undefined
                ? { approvedSkips: moduleCfg.approvedSkips }
                : {}),
              requireUncached: true,
              requireExecutedTests: true,
            });

            const recoveredPrefixValidation = recoverDamagedTestPrefixValidation(
              testResult,
              validation,
              {
                expectedPackages: expectedTestPackages,
                ...(moduleCfg.requiredCases !== undefined
                  ? { requiredCases: moduleCfg.requiredCases }
                  : {}),
                ...(moduleCfg.approvedSkips !== undefined
                  ? { approvedSkips: moduleCfg.approvedSkips }
                  : {}),
              },
            );
            const evidenceValidation = recoveredPrefixValidation ?? validation;

            testRuns.push({
              runIndex: runIdx,
              testResult,
              validation,
              ...(recoveredPrefixValidation !== undefined ? { recoveredPrefixValidation } : {}),
            });
            pushObservedToolExit(toolExits, `go:test${runLabel}`, testResult);
            validatorExits.push({
              tool: `validator:go-test-json${runLabel}`,
              exitCode: validation.validatorExitCode,
            });

            const hasObservedBuildFailure =
              evidenceValidation.buildFailedPackages.length > 0 ||
              evidenceValidation.violations.includes('build_failed');
            const hasObservedCaseFailure =
              evidenceValidation.counts.failed > 0 ||
              evidenceValidation.failedCases.length > 0 ||
              evidenceValidation.violations.includes('failed_case');

            // On a damaged prefix with no observed product failure, keep evidence.counts zeroed
            // so policy.ts does not convert a clean timeout/interruption into mixed_observations
            // due to partial passing counts. Full prefix details remain bound in observationDigest.
            if (
              recoveredPrefixValidation === undefined ||
              hasObservedBuildFailure ||
              hasObservedCaseFailure
            ) {
              totalPassed += evidenceValidation.counts.passed;
              totalFailed += evidenceValidation.counts.failed;
              totalSkipped += evidenceValidation.counts.skipped;
            }
            const hasObservedProductFailure =
              hasObservedBuildFailure ||
              hasObservedCaseFailure ||
              (testResult.exitCode !== null && testResult.exitCode !== 0);
            const productFailureReason: VerificationReason = hasObservedBuildFailure
              ? 'build_or_validation_failed'
              : hasObservedCaseFailure
                ? 'assertion_failed'
                : validation.outcome === 'assertion_failure'
                  ? validation.reason
                  : 'assertion_failed';

            const unavail = isCommandUnavailable(testResult);
            if (unavail.unavailable) {
              if (hasObservedProductFailure) {
                observations.push({
                  outcome: 'assertion_failure',
                  reason: productFailureReason,
                  diagnosticCode: 'test_failed',
                });
              }
              observations.push({
                outcome: 'unavailable',
                reason: unavail.reason,
                diagnosticCode: unavail.diagnosticCode,
              });
              return;
            }

            if (testResult.outputTruncated) {
              if (hasObservedProductFailure) {
                observations.push({
                  outcome: 'assertion_failure',
                  reason: productFailureReason,
                  diagnosticCode: 'test_failed',
                });
              }
              observations.push({
                outcome: 'unknown',
                reason: 'missing_evidence',
                diagnosticCode: 'output_truncated',
              });
              return;
            }

            if (
              !testResult.ok ||
              !validation.valid ||
              testResult.exitCode !== 0 ||
              validation.validatorExitCode !== 0
            ) {
              const diag: GoCandidateDiagnosticCode =
                validation.cachedPackages.length > 0
                  ? 'cached_test_output'
                  : testResult.exitCode === null && testResult.signal === null
                    ? 'unknown_exit_status'
                    : testResult.exitCode !== 0
                      ? 'test_failed'
                      : 'validation_failed';
              observations.push({
                outcome: validation.outcome,
                reason: validation.reason,
                diagnosticCode: diag,
              });
              return;
            }
          }
        } finally {
          const afterSnap = snapshotModuleSourceDigests(absModuleRoot);
          const immutability = verifySourceImmutable(initialSourceSnap, afterSnap);
          let manifestInputsImmutable = true;
          try {
            verifyAndObserveModuleDigests(
              canonicalRepoRoot,
              resolvedModule,
              moduleDigests,
              observedPrepared,
            );
          } catch {
            manifestInputsImmutable = false;
          }
          if (!immutability.immutable || !manifestInputsImmutable) {
            sourceImmutable = false;
            sourceMutatedRecorded = true;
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
    if (!scratchRes.ok) {
      if (!scratchCleanedUp) {
        validatorExits.push({ tool: 'validator:scratch-cleanup', exitCode: 1 });
      }
      observations.push({
        outcome: 'unavailable',
        reason: scratchRes.reason,
        diagnosticCode: scratchRes.diagnosticCode,
      });
    }

    moduleDrafts.push({
      plan,
      moduleCfg,
      resolvedModule,
      absModuleRoot,
      moduleDigests,
      observedPrepared,
      effectiveBuildTags,
      selectedPackages: selectedPkgValidation.packages,
      toolExits,
      validatorExits,
      buildResults,
      builtBinaries,
      testRuns,
      observations,
      ...(versionResult !== undefined ? { versionResult } : {}),
      ...(vetResult !== undefined ? { vetResult } : {}),
      ...(listResult !== undefined ? { listResult } : {}),
      expectedTestPackages,
      counts: {
        passed: totalPassed,
        failed: totalFailed,
        skipped: totalSkipped,
      },
      scratchCleanedUp,
      requireValidatorExits: true,
      sourceImmutable,
      sourceMutatedRecorded,
    });
  }

  // 5. Recheck ALL affected module sources and metadata after the final dispatch/cleanup before finalizing any pass.
  const moduleResults: GoCandidateModuleResult[] = [];
  for (const draft of moduleDrafts) {
    const finalSnap = snapshotModuleSourceDigests(draft.absModuleRoot);
    const finalImmutability = verifySourceImmutable(
      initialSourceSnapshots.get(draft.plan.moduleRoot)!,
      finalSnap,
    );
    let finalManifestInputsImmutable = true;
    try {
      verifyAndObserveModuleDigests(
        canonicalRepoRoot,
        draft.resolvedModule,
        draft.moduleDigests,
        draft.observedPrepared,
      );
    } catch {
      finalManifestInputsImmutable = false;
    }
    if (!finalImmutability.immutable || !finalManifestInputsImmutable) {
      draft.sourceImmutable = false;
      if (!draft.sourceMutatedRecorded) {
        draft.sourceMutatedRecorded = true;
        draft.validatorExits.push({ tool: 'validator:source-immutable', exitCode: 1 });
        draft.observations.push({
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
          diagnosticCode: 'source_mutated',
        });
      }
    }

    const aggPreliminary = aggregateObservationsWithRetention(draft.observations, 'a'.repeat(64));
    const observationDigest = computeModuleObservationDigest({
      executionBoundary: config.executionBoundary,
      isolationVerified,
      manifestProfileDigest: manifest.profileDigest,
      moduleRoot: draft.resolvedModule.moduleRoot,
      workspaceMode: draft.resolvedModule.workspaceMode,
      ...(draft.resolvedModule.workspaceFile !== undefined
        ? { workspaceFile: draft.resolvedModule.workspaceFile }
        : {}),
      moduleDigests: draft.moduleDigests,
      selectedPackages: draft.selectedPackages,
      broadened: draft.plan.broadened,
      triggerReasons: draft.plan.triggerReasons,
      effectiveBuildTags: draft.effectiveBuildTags,
      effectiveExtraFlags: config.toolchain.extraFlags,
      buildTargets: draft.moduleCfg.buildTargets,
      expectedTestPackages: draft.expectedTestPackages,
      repeatWarmCacheRuns: requestedRepeatRuns,
      ...(draft.versionResult !== undefined ? { versionResult: draft.versionResult } : {}),
      ...(draft.vetResult !== undefined ? { vetResult: draft.vetResult } : {}),
      buildResults: draft.buildResults,
      ...(draft.listResult !== undefined ? { listResult: draft.listResult } : {}),
      testRuns: draft.testRuns,
      sourceImmutable: draft.sourceImmutable,
      scratchCleanedUp: draft.scratchCleanedUp,
      diagnosticCode: aggPreliminary.diagnosticCode,
    });

    const verification = buildRetainedVerificationResult(
      {
        checkInput: input,
        outcome: aggPreliminary.outcome,
        reason: aggPreliminary.reason,
        trusted: true,
        requireValidatorExits: draft.requireValidatorExits,
        evidence: buildEvidencePayload(
          config,
          draft.resolvedModule.moduleRoot,
          draft.resolvedModule.workspaceMode,
          draft.selectedPackages,
          formatSelectedCases(draft.moduleCfg.requiredCases),
          draft.toolExits,
          draft.validatorExits,
          draft.counts,
          draft.moduleDigests,
          {
            [RESERVED_OBSERVATION_KEY]: observationDigest,
            [RESERVED_DIGESTS_OBSERVED_KEY]: 'true',
          },
          draft.resolvedModule.workspaceFile,
          draft.effectiveBuildTags,
        ),
      },
      aggPreliminary.isRetainedProductFailure,
    );

    moduleResults.push({
      moduleRoot: draft.resolvedModule.moduleRoot,
      workspaceMode: draft.resolvedModule.workspaceMode,
      ...(draft.resolvedModule.workspaceFile !== undefined
        ? { workspaceFile: draft.resolvedModule.workspaceFile }
        : {}),
      selectedPackages: draft.selectedPackages,
      broadened: draft.plan.broadened,
      triggerReasons: draft.plan.triggerReasons,
      expectedTestPackages: draft.expectedTestPackages,
      buildTargets: [...draft.moduleCfg.buildTargets],
      builtBinaries: draft.builtBinaries,
      ...(draft.versionResult !== undefined ? { versionResult: draft.versionResult } : {}),
      ...(draft.vetResult !== undefined ? { vetResult: draft.vetResult } : {}),
      buildResults: draft.buildResults,
      ...(draft.listResult !== undefined ? { listResult: draft.listResult } : {}),
      testRuns: draft.testRuns,
      sourceImmutable: draft.sourceImmutable,
      scratchCleanedUp: draft.scratchCleanedUp,
      observationDigest,
      diagnosticCode: aggPreliminary.diagnosticCode,
      verification,
    });
  }

  // Aggregate per-module outcomes into one overall A2-bound VerificationCheckResult.
  const overallObservationDigest = computeAggregateObservationDigest({
    executionBoundary: config.executionBoundary,
    isolationVerified,
    manifestProfileDigest: manifest.profileDigest,
    moduleResults,
  });

  const overall =
    moduleResults.length === 1
      ? moduleResults[0]!.verification
      : (() => {
          const aggregated = aggregateVerificationObservations(
            moduleResults.map((m) => ({
              outcome: m.verification.result.outcome,
              reason: m.verification.result.reason,
              trusted: true,
              evidenceDigest: m.verification.evidenceDigest,
            })),
          );
          const hasRetainedProductFailure =
            aggregated.isRetainedProductFailure ||
            moduleResults.some((m) => m.verification.classification.isRetainedProductFailure);
          const mergedCounts: GoCaseCounts = moduleResults.reduce(
            (acc, m) => ({
              passed: acc.passed + m.verification.evidence.counts.passed,
              failed: acc.failed + m.verification.evidence.counts.failed,
              skipped: acc.skipped + m.verification.evidence.counts.skipped,
            }),
            { passed: 0, failed: 0, skipped: 0 },
          );
          const mergedToolExits = moduleResults.flatMap((m) => m.verification.evidence.toolExits);
          const mergedValidatorExits = moduleResults.flatMap(
            (m) => m.verification.evidence.validatorExits,
          );
          const mergedPackages = sortStrings(
            moduleResults.flatMap((m) => m.verification.evidence.selectedPackages),
          );
          const mergedCases = sortStrings(
            moduleResults.flatMap((m) => m.verification.evidence.selectedCases),
          );
          const mergedBuildTags = sortStrings(
            moduleResults.flatMap((m) => m.verification.evidence.buildTags),
          );

          return buildRetainedVerificationResult(
            {
              checkInput: input,
              outcome: aggregated.outcome,
              reason: aggregated.reason,
              trusted: true,
              evidence: buildEvidencePayload(
                config,
                moduleResults[0]!.moduleRoot,
                moduleResults[0]!.workspaceMode,
                mergedPackages,
                mergedCases,
                mergedToolExits,
                mergedValidatorExits,
                mergedCounts,
                moduleResults[0]!.verification.evidence.moduleDigests,
                {
                  [RESERVED_AGGREGATE_OBSERVATION_KEY]: overallObservationDigest,
                  [RESERVED_DIGESTS_OBSERVED_KEY]: 'true',
                },
                moduleResults[0]!.workspaceFile,
                mergedBuildTags,
              ),
            },
            hasRetainedProductFailure,
          );
        })();

  const failingModule = moduleResults.find((m) => m.diagnosticCode !== 'ok');
  return {
    status: 'completed',
    executionBoundary: config.executionBoundary,
    isolationVerified,
    moduleResults,
    overall,
    observationDigest: overallObservationDigest,
    diagnosticCode: failingModule?.diagnosticCode ?? 'ok',
  };
}
