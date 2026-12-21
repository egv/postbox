import { execFileSync } from 'node:child_process';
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
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';

import {
  loadApprovedProfileManifest,
  probeVerificationProfile,
  resolveCheckReadinessStatus,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type CheckReadinessResolution,
  type LoadManifestOptions,
  type NormalizedProfileInputValue,
  type ProfileExpectedEvidence,
  type ProfileNetworkMode,
  type ProfileProbeResult,
  type ProfileResourceBounds,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { PostboxError } from '../../src/domain/errors';
import type { VerificationCheckInput } from '../../src/domain/shared';
import {
  isPassVerificationReason,
  isUnavailableVerificationReason,
  isUnknownVerificationReason,
} from '../../src/domain/verification';
import {
  buildGoProfileManifest,
  buildGoVerificationResult,
  computeGoModuleDigests,
  resolveApprovedGoModuleRoot,
  validateGoCachePolicy,
} from './policy';
import {
  GO_PROBE_OFFLINE_ENV,
  createGoPackSandboxBoundary,
  createGoProcessRunner,
  runGoReadinessProbe,
  type GoPackSandboxBoundaryOptions,
  type GoProbeCommandRunner,
  type GoProbeDiagnosticCode,
  type GoProbeFs,
  type GoProbeResult,
  type GoReadinessProbeConfig,
} from './probe-runner';
import type {
  GoCachePolicyMode,
  GoEvidencePayload,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationResultBundle,
  GoWorkspaceMode,
  ResolvedGoModuleWorkspace,
  ValidatedGoCachePolicy,
} from './types';

export const DEFAULT_GO_G1_CHECK_ID = 'go.g1-readiness';
export const DEFAULT_GO_G1_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G1_PROBE_REF = 'go-g1-probe';
export const DEFAULT_GO_G1_EXECUTOR_REF = 'go-g1-exec';
export const DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';
export const GO_G1_REAL_SMOKE_ENV = 'POSTBOX_GO_PACK_REAL_SMOKE';

export type GoPreparedDependencyMode = 'readonly_cache' | 'vendor';

const DEFAULT_GO_G1_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 15_000,
  memoryMb: 1_024,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 32 * 1024,
};

const DEFAULT_GO_G1_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g1_readiness',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

const GO_VERSION_LINE_PATTERN = /^go version (go\S+) (\S+)\/(\S+)$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DISCOVERY_TIMEOUT_MS = 5_000;
const DISCOVERY_MAX_BUFFER_BYTES = 32 * 1024;
const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const RESERVED_FIXTURE_VERSION_KEY = 'probeEvidenceDigest';

export interface GoReadinessProfileConfig {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly sandboxBoundaryId?: string;
  readonly probeExecutablePath: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: ProfileResourceBounds;
  readonly network: ProfileNetworkMode;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly repoRoot: string;
  readonly goPath: string;
  readonly toolchain: GoToolchainConfig;
  readonly cCompilerPath?: string;
  readonly dependencyMode: GoPreparedDependencyMode;
  readonly preparedModuleCachePath?: string;
  readonly xdgCacheHome?: string;
  readonly selectedPackages: readonly string[];
  readonly fixtureVersions?: Readonly<Record<string, string>>;
  readonly moduleDigests: GoModuleDigests;
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly inheritedPath?: string;
}

export interface GoReadinessProfileBundle {
  readonly manifest: ApprovedProfileManifest;
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly catalog: ReadonlyMap<string, ApprovedProfileManifest>;
  readonly resolvedModule: ResolvedGoModuleWorkspace;
  readonly cachePolicy: ValidatedGoCachePolicy;
  readonly loadManifest: (
    manifestDir: string,
    fileName: string,
    options?: LoadManifestOptions,
  ) => ApprovedProfileManifest;
}

export interface GoReadinessEvidence {
  readonly schemaVersion: 'go-g1-readiness/v1';
  readonly toolchainVersion: string;
  readonly goos: string;
  readonly goarch: string;
  readonly cgoRequired: boolean;
  readonly cacheMode: GoCachePolicyMode;
  readonly dependencyMode: GoPreparedDependencyMode;
  readonly selectedPackages: readonly string[];
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly moduleDigests: GoModuleDigests;
  readonly probeEvidenceDigest?: string;
  readonly diagnosticCode?: GoProbeDiagnosticCode;
}

export interface GoReadinessCheckOptions {
  readonly checkInput: VerificationCheckInput;
  readonly manifest?: ApprovedProfileManifest;
  readonly manifestDigest?: string;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
  readonly delegateBoundary?: ApprovedSandboxBoundary;
  readonly boundaryOptions?: GoPackSandboxBoundaryOptions;
  readonly ttlMs?: number;
  readonly now?: () => Date;
  readonly cleanupScratch?: (scratchDir: string) => void;
}

export interface GoReadinessCheckResult {
  readonly profileResult: ProfileProbeResult;
  readonly readiness: CheckReadinessResolution;
  readonly probeResult?: GoProbeResult;
  readonly verification: GoVerificationResultBundle;
  readonly readinessEvidence: GoReadinessEvidence;
}

export interface GoLocalSyntheticSmokeOptions {
  readonly runner?: GoProbeCommandRunner;
  readonly fs?: GoProbeFs;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
}

export interface GoLocalSyntheticSmokeResult {
  readonly mode: 'trusted_local_synthetic_smoke';
  readonly isolationVerified: false;
  readonly offer: undefined;
  readonly probeResult: GoProbeResult;
  readonly readinessEvidence: GoReadinessEvidence;
}

export interface RealGoHostPrerequisiteDetails {
  readonly goPath?: string;
  readonly goVersion?: string;
  readonly goos?: string;
  readonly goarch?: string;
  readonly sharedCacheDir?: string;
  readonly xdgCacheHome?: string;
  readonly goModCache?: string;
  readonly cCompilerPath?: string;
}

export interface RealGoHostPrerequisites {
  readonly available: boolean;
  readonly missing: readonly string[];
  readonly details: RealGoHostPrerequisiteDetails;
}

export interface CheckRealGoHostPrerequisitesOptions {
  readonly inheritedPath?: string;
  readonly requireCgoCompiler?: boolean;
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isExecutableFile(candidate: string): boolean {
  try {
    const resolved = realpathSync(candidate);
    const st = statSync(resolved);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch (err) {
    if (isErrno(err)) {
      return false;
    }
    return false;
  }
}

function findExecutableOnPath(
  pathEnv: string | undefined,
  names: readonly string[],
): string | undefined {
  if (!pathEnv) return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) {
        return realpathSync(candidate);
      }
    }
  }
  return undefined;
}

function buildScrubbedDiscoveryEnv(inheritedPath?: string): Record<string, string> {
  const env: Record<string, string> = {
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GOTOOLCHAIN: GO_PROBE_OFFLINE_ENV.GOTOOLCHAIN,
    GOPROXY: GO_PROBE_OFFLINE_ENV.GOPROXY,
    GOSUMDB: GO_PROBE_OFFLINE_ENV.GOSUMDB,
    GOMAXPROCS: GO_PROBE_OFFLINE_ENV.GOMAXPROCS,
  };
  const pathValue = inheritedPath ?? process.env.PATH;
  if (pathValue) env.PATH = pathValue;
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.XDG_CACHE_HOME) env.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
  // Leave GOCACHE strictly unset for trusted local synthetic Go checks.
  return env;
}

function runBoundedReadOnly(
  executablePath: string,
  args: readonly string[],
  env: Record<string, string>,
): string | undefined {
  try {
    return execFileSync(executablePath, args, {
      encoding: 'utf8',
      env,
      timeout: DISCOVERY_TIMEOUT_MS,
      maxBuffer: DISCOVERY_MAX_BUFFER_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Inspect local host prerequisites for opt-in trusted local synthetic Go smoke
 * tests using bounded scrubbed discovery (`GOCACHE` unset, `GOMAXPROCS=2`,
 * offline env) without hardcoded machine paths or silent passing fallbacks.
 */
export function checkRealGoHostPrerequisites(
  options: CheckRealGoHostPrerequisitesOptions = {},
): RealGoHostPrerequisites {
  const missing: string[] = [];
  const pathEnv = options.inheritedPath ?? process.env.PATH;
  const discoveryEnv = buildScrubbedDiscoveryEnv(pathEnv);

  const goPath = findExecutableOnPath(pathEnv, ['go']);
  let goVersion: string | undefined;
  let goos: string | undefined;
  let goarch: string | undefined;
  let sharedCacheDir: string | undefined;
  let xdgCacheHome: string | undefined;
  let goModCache: string | undefined;

  if (!goPath) {
    missing.push('go_binary');
  } else {
    const versionLine = runBoundedReadOnly(goPath, ['version'], discoveryEnv);
    const match = versionLine ? GO_VERSION_LINE_PATTERN.exec(versionLine) : null;
    if (!match) {
      missing.push('go_version');
    } else {
      [, goVersion, goos, goarch] = match;
    }

    const cacheDir = runBoundedReadOnly(goPath, ['env', 'GOCACHE'], discoveryEnv);
    if (!cacheDir) {
      missing.push('go_shared_cache');
    } else {
      sharedCacheDir = cacheDir;
      xdgCacheHome = dirname(cacheDir);
    }

    const modCacheDir = runBoundedReadOnly(goPath, ['env', 'GOMODCACHE'], discoveryEnv);
    if (!modCacheDir) {
      missing.push('go_mod_cache');
    } else {
      goModCache = modCacheDir;
    }
  }

  let cCompilerPath: string | undefined;
  if (options.requireCgoCompiler) {
    cCompilerPath = findExecutableOnPath(pathEnv, ['cc', 'gcc', 'clang']);
    if (!cCompilerPath) {
      missing.push('c_compiler');
    }
  }

  return {
    available: missing.length === 0,
    missing,
    details: {
      ...(goPath !== undefined ? { goPath } : {}),
      ...(goVersion !== undefined ? { goVersion } : {}),
      ...(goos !== undefined ? { goos } : {}),
      ...(goarch !== undefined ? { goarch } : {}),
      ...(sharedCacheDir !== undefined ? { sharedCacheDir } : {}),
      ...(xdgCacheHome !== undefined ? { xdgCacheHome } : {}),
      ...(goModCache !== undefined ? { goModCache } : {}),
      ...(cCompilerPath !== undefined ? { cCompilerPath } : {}),
    },
  };
}

function assertDependencyMode(mode: unknown): GoPreparedDependencyMode {
  if (mode !== 'readonly_cache' && mode !== 'vendor') {
    throw new PostboxError(
      'INVALID_BODY',
      'G1 readiness requires explicit prepared dependencyMode (readonly_cache or vendor)',
    );
  }
  return mode;
}

function assertSelectedPackages(selected: unknown): readonly string[] {
  if (!Array.isArray(selected) || selected.length === 0) {
    throw new PostboxError(
      'INVALID_BODY',
      'G1 readiness requires explicit non-empty selectedPackages',
    );
  }
  return selected as readonly string[];
}

function assertFixtureVersions(
  fixtureVersions: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  if (!fixtureVersions) return {};
  if (Object.hasOwn(fixtureVersions, RESERVED_FIXTURE_VERSION_KEY)) {
    throw new PostboxError(
      'INVALID_BODY',
      `fixtureVersions must not supply reserved key ${RESERVED_FIXTURE_VERSION_KEY}`,
    );
  }
  return fixtureVersions;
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
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function computeActualModuleDigests(
  repoRoot: string,
  resolvedModule: ResolvedGoModuleWorkspace,
  pinned: GoModuleDigests,
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
): GoModuleDigests {
  let canonicalRepoRoot: string;
  try {
    canonicalRepoRoot = realpathSync(repoRoot);
  } catch {
    throw new PostboxError('FORBIDDEN', 'repoRoot is inaccessible');
  }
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

  if (pinned.preparedDepsDigest !== undefined && observedPreparedDepsMetadata === undefined) {
    throw new PostboxError(
      'FORBIDDEN',
      'pinned preparedDepsDigest requires an observed preparedDepsMetadata snapshot',
    );
  }
  if (pinned.preparedDepsDigest === undefined && observedPreparedDepsMetadata !== undefined) {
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
    actual.goModDigest !== pinned.goModDigest ||
    actual.goSumDigest !== pinned.goSumDigest ||
    actual.goWorkDigest !== pinned.goWorkDigest ||
    actual.goWorkSumDigest !== pinned.goWorkSumDigest ||
    actual.preparedDepsDigest !== pinned.preparedDepsDigest ||
    actual.combinedDigest !== pinned.combinedDigest
  ) {
    throw new PostboxError(
      'FORBIDDEN',
      'Go module, workspace, or prepared dependency inventory changed since manifest pinning',
    );
  }
  return pinned;
}

function resolveAbsoluteModulePaths(
  config: GoReadinessProfileConfig,
  resolvedModule: ResolvedGoModuleWorkspace,
): Pick<
  GoReadinessProbeConfig,
  'moduleRoot' | 'approvedModuleRoots' | 'workspaceFile' | 'approvedWorkspaceFiles'
> {
  const toAbs = (relPath: string): string =>
    relPath === '.' ? config.repoRoot : join(config.repoRoot, relPath);

  const absModuleRoot = toAbs(resolvedModule.moduleRoot);
  const absApprovedModuleRoots = config.moduleConfig.approvedModuleRoots.map(toAbs);
  const absWorkspaceFile =
    resolvedModule.workspaceFile !== undefined ? toAbs(resolvedModule.workspaceFile) : undefined;
  const absApprovedWorkspaceFiles = config.moduleConfig.approvedWorkspaceFiles?.map(toAbs);

  return {
    moduleRoot: absModuleRoot,
    approvedModuleRoots: absApprovedModuleRoots,
    ...(absWorkspaceFile !== undefined ? { workspaceFile: absWorkspaceFile } : {}),
    ...(absApprovedWorkspaceFiles !== undefined
      ? { approvedWorkspaceFiles: absApprovedWorkspaceFiles }
      : {}),
  };
}

function buildProbeConfig(
  config: GoReadinessProfileConfig,
  resolvedModule: ResolvedGoModuleWorkspace,
  cachePolicy: ValidatedGoCachePolicy,
  dependencyMode: GoPreparedDependencyMode,
  selectedPackages: readonly string[],
): GoReadinessProbeConfig {
  const absPaths = resolveAbsoluteModulePaths(config, resolvedModule);
  return {
    goPath: config.goPath,
    expectedGoVersion: config.toolchain.goVersion,
    expectedGoos: config.toolchain.goos,
    expectedGoarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    ...(config.cCompilerPath !== undefined ? { cCompilerPath: config.cCompilerPath } : {}),
    network: config.network,
    cacheMode: cachePolicy.mode,
    ...(cachePolicy.verifierCacheDir !== undefined
      ? { persistentCacheDir: cachePolicy.verifierCacheDir }
      : {}),
    ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
    scratchBaseDir: config.scratchBaseDir,
    checkoutRoots: config.checkoutRoots,
    dependencyMode,
    workspaceMode: resolvedModule.workspaceMode,
    ...absPaths,
    selectedPackages,
    buildTags: config.toolchain.buildTags,
    ...(config.preparedModuleCachePath !== undefined
      ? { preparedModuleCachePath: config.preparedModuleCachePath }
      : {}),
    timeoutMs:
      config.timeoutMs ??
      config.resourceBounds?.timeoutMs ??
      DEFAULT_GO_G1_RESOURCE_BOUNDS.timeoutMs,
    maxOutputBytes:
      config.maxOutputBytes ??
      config.resourceBounds?.maxOutputBytes ??
      DEFAULT_GO_G1_RESOURCE_BOUNDS.maxOutputBytes,
    ...(config.inheritedPath !== undefined ? { inheritedPath: config.inheritedPath } : {}),
  };
}

interface ObservedBoundaryCapture {
  launchOutcome?: SandboxLaunchOutcome;
  wireProbeResult?: GoProbeResult;
  wireEvidenceDigest?: string;
}

function parseSanitizedWireObservation(stdout: string): {
  probeResult?: GoProbeResult;
  evidenceDigest?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.ready !== 'boolean' ||
    typeof rec.evidenceDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(rec.evidenceDigest)
  ) {
    return {};
  }
  const digest = rec.evidenceDigest;
  if (rec.ready) {
    if (rec.outcome !== 'pass' || !isPassVerificationReason(rec.reason)) {
      return {};
    }
    return {
      evidenceDigest: digest,
      probeResult: {
        ready: true,
        outcome: 'pass',
        reason: rec.reason,
        evidenceDigest: digest,
      },
    };
  }
  if (rec.outcome === 'unavailable' && isUnavailableVerificationReason(rec.reason)) {
    return {
      evidenceDigest: digest,
      probeResult: {
        ready: false,
        outcome: 'unavailable',
        reason: rec.reason,
        evidenceDigest: digest,
      },
    };
  }
  if (rec.outcome === 'unknown' && isUnknownVerificationReason(rec.reason)) {
    return {
      evidenceDigest: digest,
      probeResult: {
        ready: false,
        outcome: 'unknown',
        reason: rec.reason,
        evidenceDigest: digest,
      },
    };
  }
  return {};
}

function wrapBoundaryForObservation(
  boundary: ApprovedSandboxBoundary,
  capture: ObservedBoundaryCapture,
): ApprovedSandboxBoundary {
  return {
    id: boundary.id,
    supportsNetworkModes: boundary.supportsNetworkModes,
    enforcesReadOnlyInput: boundary.enforcesReadOnlyInput,
    enforcesDisposableScratchOutsideCheckout: boundary.enforcesDisposableScratchOutsideCheckout,
    enforcesNoGitMetadata: boundary.enforcesNoGitMetadata,
    enforcesNoHostCredentials: boundary.enforcesNoHostCredentials,
    maxMemoryMb: boundary.maxMemoryMb,
    maxCpus: boundary.maxCpus,
    maxPidsLimit: boundary.maxPidsLimit,
    maxOutputBytes: boundary.maxOutputBytes,
    async runBounded(spec: SandboxLaunchSpec): Promise<SandboxLaunchOutcome> {
      const outcome = await boundary.runBounded(spec);
      capture.launchOutcome = outcome;
      if (
        outcome.kind === 'exited' &&
        !outcome.outputTruncated &&
        !outcome.timedOut &&
        outcome.reaped &&
        outcome.exitCode === 0 &&
        outcome.signal === null
      ) {
        const parsed = parseSanitizedWireObservation(outcome.stdout);
        if (parsed.probeResult === undefined || parsed.evidenceDigest === undefined) {
          // Drop invalid/incomplete/freeform wire output so #79 cannot turn it into a ready offer or leak text.
          return { ...outcome, stdout: '' };
        }
        capture.wireEvidenceDigest = parsed.evidenceDigest;
        capture.wireProbeResult = parsed.probeResult;
        return { ...outcome, stdout: JSON.stringify(parsed.probeResult) };
      }
      return outcome;
    },
  };
}

/**
 * Build the approved G1 Go readiness `ApprovedProfileManifest`, trusted
 * `ApprovedProbeHandlerRegistry`, catalog map, and `#79` manifest loader helper.
 *
 * Requires explicit prepared `dependencyMode`, `selectedPackages`, and pinned
 * `moduleDigests` (no silent fallback to `'none'` or constant fake digests).
 */
export function createGoReadinessProfile(
  config: GoReadinessProfileConfig,
  boundaryOptions: GoPackSandboxBoundaryOptions = {},
): GoReadinessProfileBundle {
  const dependencyMode = assertDependencyMode(config.dependencyMode);
  const selectedPackages = assertSelectedPackages(config.selectedPackages);
  assertFixtureVersions(config.fixtureVersions);

  if (config.moduleDigests === undefined) {
    throw new PostboxError('INVALID_BODY', 'G1 readiness requires explicit pinned moduleDigests');
  }

  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig);
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);

  const checkId = config.checkId ?? DEFAULT_GO_G1_CHECK_ID;
  const profileVersion = config.profileVersion ?? DEFAULT_GO_G1_PROFILE_VERSION;
  const probeRef = config.probeRef ?? DEFAULT_GO_G1_PROBE_REF;
  const executorRef = config.executorRef ?? DEFAULT_GO_G1_EXECUTOR_REF;
  const sandboxBoundaryId = config.sandboxBoundaryId ?? DEFAULT_GO_G1_SANDBOX_BOUNDARY_ID;
  const resourceBounds: ProfileResourceBounds = {
    ...(config.resourceBounds ?? DEFAULT_GO_G1_RESOURCE_BOUNDS),
  };
  const requiredCapabilities = config.requiredCapabilities ?? [
    'go-toolchain',
    'offline-build',
    ...(config.toolchain.cgoRequired ? ['cgo'] : []),
  ];

  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    dependencyMode,
    ...(dependencyMode === 'readonly_cache' && config.preparedModuleCachePath !== undefined
      ? { preparedModuleCachePath: config.preparedModuleCachePath }
      : {}),
  };

  const manifest = buildGoProfileManifest({
    checkId,
    profileVersion,
    requiredCapabilities,
    resourceBounds,
    network: config.network,
    sandboxBoundary: sandboxBoundaryId,
    expectedEvidence: DEFAULT_GO_G1_EXPECTED_EVIDENCE,
    probeRef,
    executorRef,
    moduleConfig: config.moduleConfig,
    toolchain: config.toolchain,
    moduleDigests: config.moduleDigests,
    selectedPackages,
    ...(config.fixtureVersions !== undefined ? { fixtureVersions: config.fixtureVersions } : {}),
    extraInputs,
  });

  const canPropagatePersistentCache =
    boundaryOptions.runner !== undefined || boundaryOptions.delegateBoundary !== undefined;
  const boundary = createGoPackSandboxBoundary(sandboxBoundaryId, {
    checkoutRoots: config.checkoutRoots,
    maxMemoryMb: resourceBounds.memoryMb,
    maxCpus: resourceBounds.cpus,
    maxPidsLimit: resourceBounds.pidsLimit,
    maxOutputBytes: resourceBounds.maxOutputBytes,
    ...boundaryOptions,
    ...(canPropagatePersistentCache && cachePolicy.verifierCacheDir !== undefined
      ? { allowedPersistentCacheDir: cachePolicy.verifierCacheDir }
      : {}),
  });

  const registry: ApprovedProbeHandlerRegistry = {
    probes: {
      [probeRef]: {
        executablePath: config.probeExecutablePath,
        args: [],
      },
    },
    executors: new Set([executorRef]),
    sandboxBoundaries: {
      [sandboxBoundaryId]: boundary,
    },
  };

  const catalog = new Map<string, ApprovedProfileManifest>([[manifest.checkId, manifest]]);

  return {
    manifest,
    registry,
    catalog,
    resolvedModule,
    cachePolicy,
    loadManifest: (manifestDir: string, fileName: string, options?: LoadManifestOptions) =>
      loadApprovedProfileManifest(manifestDir, fileName, {
        ...options,
        registry: options?.registry ?? registry,
      }),
  };
}

/**
 * Execute the G1 Go readiness check strictly through the `#79` enforcing sandbox
 * boundary (`delegateBoundary` or default Linux cgroup+bwrap boundary). Never
 * falls back to running host Go directly and never invents A2 identities, exits,
 * or wire digests.
 */
export async function runGoReadinessCheck(
  config: GoReadinessProfileConfig,
  options: GoReadinessCheckOptions,
): Promise<GoReadinessCheckResult> {
  const dependencyMode = assertDependencyMode(config.dependencyMode);
  const selectedPackages = assertSelectedPackages(config.selectedPackages);
  const baseFixtureVersions = assertFixtureVersions(config.fixtureVersions);

  if (options?.checkInput === undefined) {
    throw new PostboxError('INVALID_BODY', 'G1 readiness requires caller-provided A2 checkInput');
  }
  if (!conforms(sharedDefinition('VerificationCheckInput'), options.checkInput)) {
    throw new PostboxError('INVALID_BODY', 'checkInput does not conform to VerificationCheckInput');
  }

  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: config.repoRoot,
  });
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);

  // Verify pinned digests against actual module/workspace files on disk before launch.
  computeActualModuleDigests(
    config.repoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );

  const effectiveBoundaryOptions: GoPackSandboxBoundaryOptions = {
    ...options.boundaryOptions,
    ...(options.delegateBoundary !== undefined
      ? { delegateBoundary: options.delegateBoundary }
      : {}),
  };

  const profile = createGoReadinessProfile(config, effectiveBoundaryOptions);
  if (options.manifest !== undefined) {
    const validated = validateApprovedProfileManifest(options.manifest, profile.registry);
    if (
      validated.profileDigest !== profile.manifest.profileDigest ||
      validated.inputsDigest !== profile.manifest.inputsDigest ||
      validated.checkId !== profile.manifest.checkId
    ) {
      throw new PostboxError('FORBIDDEN', 'manifest digest does not match approved Go profile');
    }
  }
  if (options.manifestDigest !== undefined) {
    if (
      !SHA256_HEX_PATTERN.test(options.manifestDigest) ||
      options.manifestDigest !== profile.manifest.profileDigest
    ) {
      throw new PostboxError('FORBIDDEN', 'manifestDigest pin does not match approved Go profile');
    }
  }

  if (
    options.checkInput.checkId !== profile.manifest.checkId ||
    options.checkInput.profileVersion !== profile.manifest.profileVersion ||
    options.checkInput.profileDigest !== profile.manifest.profileDigest
  ) {
    throw new PostboxError(
      'INVALID_BODY',
      'checkInput does not match approved Go profile manifest',
    );
  }

  const capture: ObservedBoundaryCapture = {};
  const boundaryId = profile.manifest.isolation.sandboxBoundary;
  const approvedBoundary = profile.registry.sandboxBoundaries[boundaryId]!;
  const observingRegistry: ApprovedProbeHandlerRegistry = {
    ...profile.registry,
    sandboxBoundaries: {
      ...profile.registry.sandboxBoundaries,
      [boundaryId]: wrapBoundaryForObservation(approvedBoundary, capture),
    },
  };

  const nowFn = options.now ?? (() => new Date());
  const rawProfileResult = await probeVerificationProfile(profile.manifest, observingRegistry, {
    scratchBaseDir: config.scratchBaseDir,
    checkoutRoots: config.checkoutRoots,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    now: nowFn,
    ...(options.cleanupScratch !== undefined ? { cleanupScratch: options.cleanupScratch } : {}),
  });

  // Resolve readiness using a fresh post-probe timestamp so expired offers fail closed.
  const completionDate = nowFn();
  const probeResults = new Map<string, ProfileProbeResult>([
    [profile.manifest.checkId, rawProfileResult],
  ]);
  const readiness = resolveCheckReadinessStatus(
    profile.manifest.checkId,
    profile.catalog,
    probeResults,
    { now: completionDate },
  );

  // Re-verify module/workspace/prepared-dependency pins were not mutated during the probe.
  let mutatedDuringProbe = false;
  try {
    computeActualModuleDigests(
      config.repoRoot,
      resolvedModule,
      config.moduleDigests,
      options.preparedDepsMetadata,
    );
  } catch {
    mutatedDuringProbe = true;
  }

  const isPass =
    rawProfileResult.status === 'ready' &&
    readiness.status === 'ready' &&
    !mutatedDuringProbe &&
    capture.wireEvidenceDigest !== undefined &&
    capture.wireProbeResult?.ready === true &&
    capture.wireProbeResult.outcome === 'pass' &&
    capture.wireProbeResult.reason === 'verified_pass';

  // Derive outward readiness symmetrically from the final validated observation so offer surfaces never contradict.
  const finalReadiness: CheckReadinessResolution = isPass
    ? readiness
    : readiness.status === 'ready'
      ? {
          status: 'temporarily_unavailable',
          checkId: profile.manifest.checkId,
          reason: mutatedDuringProbe
            ? 'input_unavailable'
            : rawProfileResult.reason === 'verified_pass'
              ? 'profile_unavailable'
              : rawProfileResult.reason,
          waitable: true,
          failClosed: true,
        }
      : readiness;

  // Never expose an expired, mutated, or rejected offer as usable.
  const profileResult: ProfileProbeResult = isPass
    ? rawProfileResult
    : {
        status: 'unready',
        checkId: rawProfileResult.checkId,
        profileVersion: rawProfileResult.profileVersion,
        profileDigest: rawProfileResult.profileDigest,
        inputsDigest: rawProfileResult.inputsDigest,
        requiredCapabilities: rawProfileResult.requiredCapabilities,
        probedAt: rawProfileResult.probedAt,
        outcome: rawProfileResult.outcome === 'pass' ? 'unavailable' : rawProfileResult.outcome,
        reason:
          finalReadiness.status === 'temporarily_unavailable'
            ? finalReadiness.reason
            : rawProfileResult.reason === 'verified_pass'
              ? 'profile_unavailable'
              : rawProfileResult.reason,
        ...(rawProfileResult.diagnosticCode !== undefined
          ? { diagnosticCode: rawProfileResult.diagnosticCode }
          : {}),
        isFailClosed: true,
      };

  const toolExits: GoToolExitStatus[] =
    capture.launchOutcome !== undefined && capture.launchOutcome.kind === 'exited'
      ? [
          {
            tool: profile.manifest.probeRef,
            exitCode: capture.launchOutcome.exitCode ?? -1,
            signal: capture.launchOutcome.signal,
            timedOut: capture.launchOutcome.timedOut,
          },
        ]
      : [];

  const fixtureVersions: Record<string, string> = {
    ...baseFixtureVersions,
    ...(capture.wireEvidenceDigest !== undefined
      ? { [RESERVED_FIXTURE_VERSION_KEY]: capture.wireEvidenceDigest }
      : {}),
  };

  const evidencePayload: GoEvidencePayload = {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: config.toolchain.goVersion,
    goos: config.toolchain.goos,
    goarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    buildTags: config.toolchain.buildTags,
    extraFlags: config.toolchain.extraFlags,
    moduleRoot: resolvedModule.moduleRoot,
    workspaceMode: resolvedModule.workspaceMode,
    ...(resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: resolvedModule.workspaceFile }
      : {}),
    moduleDigests: config.moduleDigests,
    selectedPackages,
    selectedCases: [],
    fixtureVersions,
    counts: {
      passed: 0,
      failed: 0,
      skipped: 0,
    },
    toolExits,
    validatorExits: [],
  };

  const verificationOutcome = isPass ? 'pass' : profileResult.outcome;
  const verificationReason = isPass
    ? 'verified_pass'
    : (profileResult.reason as GoProbeResult['reason']);

  const verification = buildGoVerificationResult({
    checkInput: options.checkInput,
    outcome: verificationOutcome,
    reason: verificationReason,
    trusted: true,
    evidence: evidencePayload,
    requireValidatorExits: false,
  });

  const readinessEvidence: GoReadinessEvidence = {
    schemaVersion: 'go-g1-readiness/v1',
    toolchainVersion: config.toolchain.goVersion,
    goos: config.toolchain.goos,
    goarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    cacheMode: cachePolicy.mode,
    dependencyMode,
    selectedPackages,
    moduleRoot: resolvedModule.moduleRoot,
    workspaceMode: resolvedModule.workspaceMode,
    ...(resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: resolvedModule.workspaceFile }
      : {}),
    moduleDigests: config.moduleDigests,
    ...(capture.wireEvidenceDigest !== undefined
      ? { probeEvidenceDigest: capture.wireEvidenceDigest }
      : {}),
    ...(profileResult.diagnosticCode !== undefined
      ? { diagnosticCode: profileResult.diagnosticCode }
      : capture.wireProbeResult?.diagnosticCode !== undefined
        ? { diagnosticCode: capture.wireProbeResult.diagnosticCode }
        : {}),
  };

  return {
    profileResult,
    readiness: finalReadiness,
    ...(capture.wireProbeResult !== undefined ? { probeResult: capture.wireProbeResult } : {}),
    verification,
    readinessEvidence,
  };
}

/**
 * Trusted local synthetic Go offline compile smoke helper.
 *
 * Explicitly separated from `runGoReadinessCheck` and `#79` sandbox isolation:
 * NEVER issues a production-ready `ReadyProfileOffer` and always reports
 * `isolationVerified: false`.
 */
export async function runGoReadinessCheckLocalSmoke(
  config: GoReadinessProfileConfig,
  options: GoLocalSyntheticSmokeOptions = {},
): Promise<GoLocalSyntheticSmokeResult> {
  const dependencyMode = assertDependencyMode(config.dependencyMode);
  const selectedPackages = assertSelectedPackages(config.selectedPackages);
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: config.repoRoot,
  });
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);
  computeActualModuleDigests(
    config.repoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );

  const probeConfig = buildProbeConfig(
    config,
    resolvedModule,
    cachePolicy,
    dependencyMode,
    selectedPackages,
  );
  const probeResult = await runGoReadinessProbe(probeConfig, {
    runner: options.runner ?? createGoProcessRunner(),
    ...(options.fs !== undefined ? { fs: options.fs } : {}),
  });

  const readinessEvidence: GoReadinessEvidence = {
    schemaVersion: 'go-g1-readiness/v1',
    toolchainVersion: config.toolchain.goVersion,
    goos: config.toolchain.goos,
    goarch: config.toolchain.goarch,
    cgoRequired: config.toolchain.cgoRequired,
    cacheMode: cachePolicy.mode,
    dependencyMode,
    selectedPackages,
    moduleRoot: resolvedModule.moduleRoot,
    workspaceMode: resolvedModule.workspaceMode,
    ...(resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: resolvedModule.workspaceFile }
      : {}),
    moduleDigests: config.moduleDigests,
    probeEvidenceDigest: probeResult.evidenceDigest,
    ...(probeResult.diagnosticCode !== undefined
      ? { diagnosticCode: probeResult.diagnosticCode }
      : {}),
  };

  return {
    mode: 'trusted_local_synthetic_smoke',
    isolationVerified: false,
    offer: undefined,
    probeResult,
    readinessEvidence,
  };
}
