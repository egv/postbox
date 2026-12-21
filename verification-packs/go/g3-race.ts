import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

import type {
  ApprovedProfileManifest,
  NormalizedProfileInputValue,
  ProfileExpectedEvidence,
  ProfileNetworkMode,
  ProfileResourceBounds,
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
  createGoExecProcessRunner,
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
  GoCaseCounts,
  GoEvidencePayload,
  GoModuleDigests,
  GoModuleWorkspaceConfig,
  GoToolExitStatus,
  GoToolchainConfig,
  GoVerificationResultBundle,
  ResolvedGoModuleWorkspace,
  ValidatedGoCachePolicy,
} from './types';

export const DEFAULT_GO_G3_CHECK_ID = 'go.g3-race';
export const DEFAULT_GO_G3_PROFILE_VERSION = '1.0.0';
export const DEFAULT_GO_G3_PROBE_REF = 'go-g3-probe';
export const DEFAULT_GO_G3_EXECUTOR_REF = 'go-g3-exec';
export const DEFAULT_GO_G3_SANDBOX_BOUNDARY_ID = 'go-pack-sandbox';
export const GO_G3_REAL_SMOKE_ENV = 'POSTBOX_GO_PACK_REAL_SMOKE';

export const DEFAULT_GO_G3_RACE_PLATFORMS: readonly string[] = Object.freeze([
  'darwin/amd64',
  'darwin/arm64',
  'linux/amd64',
  'linux/arm64',
]);

export const REQUIRED_GO_G3_FLAGS: readonly string[] = Object.freeze([
  '-buildvcs=false',
  '-count=1',
  '-json',
  '-mod=readonly',
  '-p=2',
  '-race',
]);

export const SUPPORTED_GO_G3_TEST_FLAGS: readonly string[] = Object.freeze([
  '-buildvcs=false',
  '-count=1',
  '-json',
  '-mod=readonly',
  '-p=2',
  '-race',
  '-trimpath',
  '-v',
]);

const SUPPORTED_GO_G3_TEST_FLAG_SET: ReadonlySet<string> = new Set(SUPPORTED_GO_G3_TEST_FLAGS);

export const REQUIRED_GO_G3_CAPABILITIES: readonly string[] = Object.freeze([
  'go_race_detector',
  'cgo',
  'c_compiler',
]);

const RESERVED_NON_RACE_CHECK_IDS: ReadonlySet<string> = new Set([
  'go.g1-readiness',
  'go.g2-candidate',
]);

const DEFAULT_GO_G3_RESOURCE_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 30_000,
  memoryMb: 2_048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_GO_G3_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go_g3_race',
    requiredDigests: ['profileDigest', 'inputsDigest', 'evidenceDigest'],
  },
];

const GO_VERSION_LINE_PATTERN = /^go version (go\S+) (\S+)\/(\S+)$/;
const DATA_RACE_PATTERN =
  /(?:^|\n)(?:WARNING:\s*)?DATA RACE\b|found \d+ data race\(s\)|race detected during execution of test/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const GO_RACE_EXIT_CODE = 66;
const CC_PROBE_TIMEOUT_MS = 5_000;
const CC_PROBE_MAX_BYTES = 16 * 1024;
const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;

export type GoRaceDiagnosticCode =
  | 'ok'
  | 'race_unsupported_platform'
  | 'cgo_disabled'
  | 'c_compiler_unavailable'
  | 'toolchain_unavailable'
  | 'toolchain_version_mismatch'
  | 'toolchain_target_mismatch'
  | 'scratch_unavailable'
  | 'scratch_inside_checkout'
  | 'scratch_cleanup_failed'
  | 'source_mutated'
  | 'data_race_detected'
  | 'build_failed'
  | 'test_failed'
  | 'validation_failed'
  | 'cached_test_output'
  | 'execution_timed_out'
  | 'execution_interrupted'
  | 'output_truncated'
  | 'unknown_exit_status';

export interface GoRaceProfileConfig {
  readonly checkId?: string;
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
  readonly expectedPackages?: readonly string[];
  readonly requiredCases?: readonly GoExpectedCase[];
  readonly approvedSkips?: readonly GoApprovedSkip[];
  readonly supportedPlatforms?: readonly string[];
  readonly moduleDigests: GoModuleDigests;
  readonly fixtureVersions?: Readonly<Record<string, string>>;
}

export interface GoRaceProfileBundle {
  readonly manifest: ApprovedProfileManifest;
  readonly resolvedModule: ResolvedGoModuleWorkspace;
  readonly cachePolicy: ValidatedGoCachePolicy;
  readonly supportedPlatforms: readonly string[];
  readonly selectedPackages: readonly string[];
  readonly selectedCases: readonly string[];
  readonly requiredCases: readonly GoExpectedCase[];
  readonly expectedPackages: readonly string[];
  readonly pinnedFlags: readonly string[];
}

export interface GoRaceCompilerProbeResult {
  readonly available: boolean;
  readonly linkVerified?: boolean;
  readonly identity?: string;
}

export type GoRaceCompilerProbeFn = (
  cCompilerPath: string,
  context: {
    readonly executionBoundary: GoExecutionBoundaryMode;
    readonly env: Readonly<Record<string, string>>;
    readonly scratchDir: string;
    readonly timeoutMs?: number;
  },
) => Promise<GoRaceCompilerProbeResult>;

export interface GoRaceCheckConfig extends GoRaceProfileConfig {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly checkoutRoots: readonly string[];
  readonly approvedTool: GoApprovedToolBinding;
  readonly cCompilerPath?: string;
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

export interface GoRaceCapabilityOptions {
  readonly runner?: GoExecRunner;
  readonly scratchDir?: string;
  readonly probeCC?: GoRaceCompilerProbeFn;
  readonly cgoEnabledOverride?: '0' | '1';
}

export interface GoRaceCapabilityResult {
  readonly available: boolean;
  readonly outcome: 'pass' | 'unavailable';
  readonly reason: 'verified_pass' | 'runtime_unavailable';
  readonly diagnosticCode: GoRaceDiagnosticCode;
  readonly toolchainVersion?: string;
  readonly goos?: string;
  readonly goarch?: string;
  readonly cgoEnabled?: string;
  readonly cCompilerPath?: string;
  readonly cCompilerIdentity?: string;
  readonly toolExits: readonly GoToolExitStatus[];
  readonly missingToolExits: readonly string[];
}

export interface GoRaceCheckOptions {
  readonly runner?: GoExecRunner;
  readonly probeCC?: GoRaceCompilerProbeFn;
  readonly scratchFs?: GoScratchFs;
  readonly cgoEnabledOverride?: '0' | '1';
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
}

export interface GoRaceCheckResult {
  readonly verification: GoVerificationResultBundle;
  readonly capability: GoRaceCapabilityResult;
  readonly validation?: GoTestValidationResult;
  readonly raceDetected: boolean;
  readonly diagnosticCode: GoRaceDiagnosticCode;
  readonly toolExitCode: number | null;
  readonly validatorExitCode: 0 | 1 | null;
  readonly cCompilerIdentity?: string;
  readonly flags: readonly string[];
  readonly sourceImmutability?: SourceImmutabilityCheckResult;
  readonly scratchCleanedUp: boolean;
}

interface ObservedJsonSummary {
  readonly observedPackages: readonly string[];
  readonly observedCases: readonly string[];
  readonly observedCaseOutcomes: readonly string[];
  readonly failedCases: readonly string[];
  readonly observedSkips: readonly string[];
  readonly buildFailedPackages: readonly string[];
  readonly counts: GoCaseCounts;
  readonly combinedOutput: string;
}

function invalid(message: string): PostboxError {
  return new PostboxError('INVALID_BODY', message);
}

function forbidden(message: string): PostboxError {
  return new PostboxError('FORBIDDEN', message);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sortUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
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
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function verifyPinnedModuleDigests(
  canonicalRepoRoot: string,
  resolvedModule: ResolvedGoModuleWorkspace,
  pinned: GoModuleDigests,
  observedPreparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>,
): void {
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
    throw forbidden('pinned preparedDepsDigest requires an observed preparedDepsMetadata snapshot');
  }
  if (pinned.preparedDepsDigest === undefined && observedPreparedDepsMetadata !== undefined) {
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
    actual.goModDigest !== pinned.goModDigest ||
    actual.goSumDigest !== pinned.goSumDigest ||
    actual.goWorkDigest !== pinned.goWorkDigest ||
    actual.goWorkSumDigest !== pinned.goWorkSumDigest ||
    actual.preparedDepsDigest !== pinned.preparedDepsDigest ||
    actual.combinedDigest !== pinned.combinedDigest
  ) {
    throw forbidden(
      'Go module, workspace, or prepared dependency inventory changed since manifest pinning',
    );
  }
}

function normalizeSupportedPlatforms(raw?: readonly string[]): readonly string[] {
  const source = raw ?? DEFAULT_GO_G3_RACE_PLATFORMS;
  if (!Array.isArray(source) || source.length === 0) {
    throw invalid('supportedPlatforms must be a non-empty array');
  }
  const normalized = sortUnique(source.map((entry) => entry.trim()));
  for (const platform of normalized) {
    if (!/^[a-z0-9_]+\/[a-z0-9_]+$/.test(platform)) {
      throw invalid(`invalid supportedPlatform entry: ${platform}`);
    }
  }
  return normalized;
}

function normalizeExpectedPackages(raw?: readonly string[]): readonly string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('expectedPackages must be a non-empty array');
  }
  const normalized = sortUnique(raw);
  for (const pkg of normalized) {
    if (
      typeof pkg !== 'string' ||
      pkg.trim() === '' ||
      pkg.startsWith('-') ||
      pkg.length > 256 ||
      CONTROL_CHARS.test(pkg) ||
      /\s/.test(pkg)
    ) {
      throw invalid(`invalid expectedPackage entry: ${String(pkg)}`);
    }
  }
  return normalized;
}

function normalizeRequiredCases(
  requiredCases?: readonly GoExpectedCase[],
  selectedCases?: readonly string[],
): { readonly normalizedRequired: readonly GoExpectedCase[]; readonly reconciledCases: string[] } {
  const requiredKeys: string[] = [];
  const normalizedRequired: GoExpectedCase[] = [];
  if (requiredCases !== undefined) {
    if (!Array.isArray(requiredCases)) {
      throw invalid('requiredCases must be an array');
    }
    const seen = new Set<string>();
    for (const entry of requiredCases) {
      if (
        !entry ||
        typeof entry.package !== 'string' ||
        entry.package.trim() === '' ||
        CONTROL_CHARS.test(entry.package) ||
        typeof entry.test !== 'string' ||
        entry.test.trim() === '' ||
        CONTROL_CHARS.test(entry.test)
      ) {
        throw invalid('requiredCases entries must specify non-empty package and test');
      }
      const key = `${entry.package}#${entry.test}`;
      if (!seen.has(key)) {
        seen.add(key);
        requiredKeys.push(key);
        normalizedRequired.push({ package: entry.package, test: entry.test });
      }
    }
    requiredKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    normalizedRequired.sort((a, b) => {
      const ka = `${a.package}#${a.test}`;
      const kb = `${b.package}#${b.test}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }

  if (selectedCases !== undefined) {
    if (!Array.isArray(selectedCases)) {
      throw invalid('selectedCases must be an array');
    }
    for (const entry of selectedCases) {
      if (typeof entry !== 'string' || entry.trim() === '' || CONTROL_CHARS.test(entry)) {
        throw invalid('selectedCases entries must be non-empty strings without control characters');
      }
    }
    const sortedSelected = sortUnique(selectedCases);
    if (requiredCases !== undefined) {
      if (
        sortedSelected.length !== requiredKeys.length ||
        sortedSelected.some((k, i) => k !== requiredKeys[i])
      ) {
        throw invalid('selectedCases must match requiredCases');
      }
      return { normalizedRequired, reconciledCases: sortedSelected };
    }
    if (sortedSelected.length > 0) {
      const derivedRequired: GoExpectedCase[] = sortedSelected.map((entry) => {
        const hashIdx = entry.indexOf('#');
        if (hashIdx <= 0 || hashIdx !== entry.lastIndexOf('#') || hashIdx === entry.length - 1) {
          throw invalid(`selectedCases entry without requiredCases must be package#test: ${entry}`);
        }
        const pkg = entry.slice(0, hashIdx);
        const test = entry.slice(hashIdx + 1);
        if (pkg.trim() === '' || test.trim() === '' || /\s/.test(pkg)) {
          throw invalid(`invalid selectedCases package#test entry: ${entry}`);
        }
        return { package: pkg, test };
      });
      return { normalizedRequired: derivedRequired, reconciledCases: sortedSelected };
    }
    return { normalizedRequired, reconciledCases: sortedSelected };
  }

  return { normalizedRequired, reconciledCases: requiredKeys };
}

function normalizeApprovedSkips(raw?: readonly GoApprovedSkip[]): readonly GoApprovedSkip[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw invalid('approvedSkips must be an array');
  }
  return [...raw]
    .map((entry) => ({
      package: entry.package,
      ...(entry.test !== undefined ? { test: entry.test } : {}),
      reason: entry.reason,
    }))
    .sort((a, b) => {
      const ka = `${a.package}#${a.test ?? ''}#${a.reason}`;
      const kb = `${b.package}#${b.test ?? ''}#${b.reason}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

function isAffirmativelyCompleteCommand(cmd: GoBoundedCommandResult): boolean {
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

function isAffirmativelySucceededCommand(cmd: GoBoundedCommandResult): boolean {
  return (
    cmd.ok === true &&
    isAffirmativelyCompleteCommand(cmd) &&
    cmd.exitCode === 0 &&
    cmd.signal === null
  );
}

function recordToolExit(
  tool: string,
  cmd: GoBoundedCommandResult,
  toolExits: GoToolExitStatus[],
  missingToolExits: string[],
): void {
  if (typeof cmd.exitCode !== 'number' || !Number.isInteger(cmd.exitCode)) {
    missingToolExits.push(tool);
    return;
  }
  toolExits.push({
    tool,
    exitCode: cmd.exitCode,
    ...(typeof cmd.signal === 'string' ? { signal: cmd.signal } : {}),
    ...(cmd.timedOut === true ? { timedOut: true } : {}),
  });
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

/**
 * Strictly parse only the contiguous valid JSON prefix from `go test -json`
 * output using `parseGoTestJson`, never reading records after a parse error.
 */
function parseCompleteJsonPrefix(stdout: string): ObservedJsonSummary {
  const events = extractValidJsonPrefixEvents(stdout);
  const observedPackages = new Set<string>();
  const caseState = new Map<string, 'pass' | 'fail' | 'skip'>();
  const observedSkips = new Set<string>();
  const buildFailedPackages = new Set<string>();
  let combinedOutput = '';

  const outcomeRank: Record<'pass' | 'skip' | 'fail', number> = {
    pass: 1,
    skip: 2,
    fail: 3,
  };

  for (const event of events) {
    if ('ImportPath' in event) {
      observedPackages.add(event.ImportPath);
      if (event.Output !== undefined) combinedOutput += event.Output;
      if (event.Action === 'build-fail') {
        buildFailedPackages.add(event.ImportPath);
      }
      continue;
    }

    observedPackages.add(event.Package);
    if (event.Output !== undefined) {
      combinedOutput += event.Output;
      if (event.Test === undefined && /\[build failed\]|\[setup failed\]/.test(event.Output)) {
        buildFailedPackages.add(event.Package);
      }
    }
    if (event.Test === undefined && event.Action === 'fail' && event.FailedBuild !== undefined) {
      buildFailedPackages.add(event.FailedBuild);
    }

    if (
      event.Test !== undefined &&
      (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip')
    ) {
      const key = `${event.Package}#${event.Test}`;
      const prev = caseState.get(key);
      if (prev === undefined || outcomeRank[event.Action] >= outcomeRank[prev]) {
        caseState.set(key, event.Action);
      }
      if (event.Action === 'skip') observedSkips.add(key);
    }
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failedCases: string[] = [];
  const observedCaseOutcomes: string[] = [];
  for (const [key, state] of caseState.entries()) {
    observedCaseOutcomes.push(`${key}=${state}`);
    if (state === 'pass') {
      passed += 1;
    } else if (state === 'fail') {
      failed += 1;
      failedCases.push(key);
    } else {
      skipped += 1;
    }
  }

  return {
    observedPackages: sortUnique(observedPackages),
    observedCases: sortUnique(caseState.keys()),
    observedCaseOutcomes: sortUnique(observedCaseOutcomes),
    failedCases: sortUnique(failedCases),
    observedSkips: sortUnique(observedSkips),
    buildFailedPackages: sortUnique(buildFailedPackages),
    counts: { passed, failed, skipped },
    combinedOutput,
  };
}

function detectDataRace(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  prefixSummary?: ObservedJsonSummary,
): boolean {
  if (exitCode === GO_RACE_EXIT_CODE) {
    return true;
  }
  if (DATA_RACE_PATTERN.test(stderr)) {
    return true;
  }
  const summary = prefixSummary ?? parseCompleteJsonPrefix(stdout);
  return DATA_RACE_PATTERN.test(summary.combinedOutput);
}

function isExecutableFile(candidate: string): boolean {
  try {
    const resolved = realpathSync(candidate);
    const st = statSync(resolved);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function isAffirmativeCompilerProbeResult(value: unknown): value is GoRaceCompilerProbeResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.available !== true || record.linkVerified !== true) {
    return false;
  }
  if (
    record.identity !== undefined &&
    (typeof record.identity !== 'string' || record.identity.trim() === '')
  ) {
    return false;
  }
  return true;
}

async function defaultTrustedHostProbeCompiler(
  cCompilerPath: string,
  context: {
    readonly executionBoundary: GoExecutionBoundaryMode;
    readonly env: Readonly<Record<string, string>>;
    readonly scratchDir: string;
    readonly timeoutMs?: number;
  },
): Promise<GoRaceCompilerProbeResult> {
  if (
    context.executionBoundary !== 'trusted_host_synthetic_only' ||
    !cCompilerPath ||
    !isAbsolute(cCompilerPath) ||
    !isExecutableFile(cCompilerPath)
  ) {
    return { available: false, linkVerified: false };
  }
  const effectiveBudgetMs = Math.max(
    1,
    Math.min(CC_PROBE_TIMEOUT_MS, Math.floor(context.timeoutMs ?? CC_PROBE_TIMEOUT_MS)),
  );
  const startNs = process.hrtime.bigint();
  const budgetNs = BigInt(effectiveBudgetMs) * 1_000_000n;
  const remainingMs = (): number => {
    const remNs = budgetNs - (process.hrtime.bigint() - startNs);
    if (remNs <= 0n) return 0;
    return Math.ceil(Number(remNs) / 1_000_000);
  };
  const probeBin = join(context.scratchDir, 'go-race-cc-link-probe');
  try {
    const linkTimeoutMs = remainingMs();
    if (linkTimeoutMs <= 0) {
      return { available: false, linkVerified: false };
    }
    // Compile AND link a minimal C program to prove compiler + linker work.
    execFileSync(cCompilerPath, ['-x', 'c', '-', '-o', probeBin], {
      input: 'int main(void) { return 0; }\n',
      encoding: 'utf8',
      timeout: linkTimeoutMs,
      maxBuffer: CC_PROBE_MAX_BYTES,
      env: {
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        ...(context.env.PATH ? { PATH: context.env.PATH } : {}),
        ...(context.env.TMPDIR ? { TMPDIR: context.env.TMPDIR } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (remainingMs() <= 0) {
      return { available: false, linkVerified: false };
    }
    let identity = cCompilerPath;
    const versionTimeoutMs = remainingMs();
    if (versionTimeoutMs > 0) {
      try {
        const output = execFileSync(cCompilerPath, ['--version'], {
          encoding: 'utf8',
          timeout: versionTimeoutMs,
          maxBuffer: CC_PROBE_MAX_BYTES,
          env: {
            LANG: 'C.UTF-8',
            LC_ALL: 'C.UTF-8',
            ...(context.env.PATH ? { PATH: context.env.PATH } : {}),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const firstLine = output.split(/\r?\n/, 1)[0]?.trim();
        if (firstLine && firstLine.length > 0) {
          identity = firstLine;
        }
      } catch {
        // Keep executable path as identity if --version output is unavailable.
      }
    }
    if (remainingMs() <= 0) {
      return { available: false, linkVerified: false };
    }
    return {
      available: true,
      linkVerified: true,
      identity,
    };
  } catch {
    return { available: false, linkVerified: false };
  } finally {
    try {
      rmSync(probeBin, { force: true });
    } catch {
      // Scratch directory teardown handles any residual file.
    }
  }
}

async function runBoundedCompilerProbe(
  probeCC: GoRaceCompilerProbeFn,
  cCompilerPath: string,
  context: {
    readonly executionBoundary: GoExecutionBoundaryMode;
    readonly env: Readonly<Record<string, string>>;
    readonly scratchDir: string;
    readonly timeoutMs?: number;
  },
  timeoutMs: number,
): Promise<GoRaceCompilerProbeResult> {
  if (timeoutMs <= 0) {
    return { available: false, linkVerified: false };
  }
  const effectiveTimeoutMs = Math.max(1, Math.min(CC_PROBE_TIMEOUT_MS, Math.floor(timeoutMs)));
  const startNs = process.hrtime.bigint();
  const budgetNs = BigInt(effectiveTimeoutMs) * 1_000_000n;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<GoRaceCompilerProbeResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ available: false, linkVerified: false }),
        effectiveTimeoutMs,
      );
    });
    const probePromise = Promise.resolve()
      .then(() => probeCC(cCompilerPath, { ...context, timeoutMs: effectiveTimeoutMs }))
      .then(
        (result): GoRaceCompilerProbeResult => {
          const elapsedNs = process.hrtime.bigint() - startNs;
          if (elapsedNs >= budgetNs || !isAffirmativeCompilerProbeResult(result)) {
            return { available: false, linkVerified: false };
          }
          return result;
        },
        (): GoRaceCompilerProbeResult => ({ available: false, linkVerified: false }),
      );
    return await Promise.race([probePromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Create an optional, approved #79 profile manifest for the Go race detector
 * (G3). Always enforces `cgoRequired: true`, pins supported flags (rejecting
 * unsupported/conflicting flags), pins the supported OS/arch matrix, pins
 * effective packages/cases/skips, and refuses to reuse G1/G2 base check IDs.
 */
export function createGoRaceProfile(config: GoRaceProfileConfig): GoRaceProfileBundle {
  const checkId = config.checkId ?? DEFAULT_GO_G3_CHECK_ID;
  if (RESERVED_NON_RACE_CHECK_IDS.has(checkId)) {
    throw forbidden(`G3 race profile must use a separate checkId (cannot reuse ${checkId})`);
  }
  if (config.toolchain.cgoRequired !== true) {
    throw invalid('G3 race profile requires toolchain.cgoRequired=true');
  }

  for (const flag of config.toolchain.extraFlags) {
    if (!SUPPORTED_GO_G3_TEST_FLAG_SET.has(flag)) {
      throw invalid(`G3 race profile rejects unsupported or conflicting flag: ${flag}`);
    }
  }

  const supportedPlatforms = normalizeSupportedPlatforms(config.supportedPlatforms);
  const pkgValidation = validateGoPackageSelection(config.selectedPackages);
  if (!pkgValidation.valid) {
    throw invalid(`selectedPackages is invalid: ${pkgValidation.diagnosticCode}`);
  }

  const expectedPackages = normalizeExpectedPackages(config.expectedPackages);
  const { normalizedRequired, reconciledCases } = normalizeRequiredCases(
    config.requiredCases,
    config.selectedCases,
  );
  const approvedSkips = normalizeApprovedSkips(config.approvedSkips);

  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig);
  const cachePolicy = validateGoCachePolicy(config.toolchain.cachePolicy);

  const pinnedFlags = sortUnique([...REQUIRED_GO_G3_FLAGS, ...config.toolchain.extraFlags]);
  const requiredCapabilities = sortUnique([
    ...REQUIRED_GO_G3_CAPABILITIES,
    ...(config.requiredCapabilities ?? []),
  ]);

  const extraInputs: Record<string, NormalizedProfileInputValue> = {
    raceRequired: true,
    cgoRequired: true,
    supportedPlatforms: [...supportedPlatforms],
    ...(expectedPackages.length > 0 ? { expectedPackages: [...expectedPackages] } : {}),
    ...(normalizedRequired.length > 0
      ? {
          requiredCases: normalizedRequired.map((entry) => ({
            package: entry.package,
            test: entry.test,
          })),
        }
      : {}),
    ...(approvedSkips.length > 0
      ? {
          approvedSkips: approvedSkips.map((entry) => ({
            package: entry.package,
            ...(entry.test !== undefined ? { test: entry.test } : {}),
            reason: entry.reason,
          })),
        }
      : {}),
  };

  const manifest = buildGoProfileManifest({
    checkId,
    profileVersion: config.profileVersion ?? DEFAULT_GO_G3_PROFILE_VERSION,
    requiredCapabilities,
    resourceBounds: config.resourceBounds ?? DEFAULT_GO_G3_RESOURCE_BOUNDS,
    network: config.network,
    sandboxBoundary: config.sandboxBoundaryId ?? DEFAULT_GO_G3_SANDBOX_BOUNDARY_ID,
    expectedEvidence: DEFAULT_GO_G3_EXPECTED_EVIDENCE,
    probeRef: config.probeRef ?? DEFAULT_GO_G3_PROBE_REF,
    executorRef: config.executorRef ?? DEFAULT_GO_G3_EXECUTOR_REF,
    moduleConfig: config.moduleConfig,
    toolchain: {
      ...config.toolchain,
      cgoRequired: true,
      extraFlags: pinnedFlags,
    },
    moduleDigests: config.moduleDigests,
    selectedPackages: pkgValidation.packages,
    ...(reconciledCases.length > 0 ? { selectedCases: reconciledCases } : {}),
    ...(config.fixtureVersions ? { fixtureVersions: config.fixtureVersions } : {}),
    extraInputs,
  });

  return {
    manifest,
    resolvedModule,
    cachePolicy,
    supportedPlatforms,
    selectedPackages: pkgValidation.packages,
    selectedCases: reconciledCases,
    requiredCases: normalizedRequired,
    expectedPackages,
    pinnedFlags,
  };
}

function unavailableCapability(
  diagnosticCode: GoRaceDiagnosticCode,
  partial: Partial<GoRaceCapabilityResult> = {},
): GoRaceCapabilityResult {
  return {
    available: false,
    outcome: 'unavailable',
    reason: 'runtime_unavailable',
    diagnosticCode,
    toolExits: partial.toolExits ?? [],
    missingToolExits: partial.missingToolExits ?? [],
    ...(partial.toolchainVersion !== undefined
      ? { toolchainVersion: partial.toolchainVersion }
      : {}),
    ...(partial.goos !== undefined ? { goos: partial.goos } : {}),
    ...(partial.goarch !== undefined ? { goarch: partial.goarch } : {}),
    ...(partial.cgoEnabled !== undefined ? { cgoEnabled: partial.cgoEnabled } : {}),
    ...(partial.cCompilerPath !== undefined ? { cCompilerPath: partial.cCompilerPath } : {}),
    ...(partial.cCompilerIdentity !== undefined
      ? { cCompilerIdentity: partial.cCompilerIdentity }
      : {}),
  };
}

function resolveEffectiveCheckoutRoots(
  repoRoot: string,
  checkoutRoots: readonly string[],
): string[] {
  const canonicalRepoRoot = realpathSync(repoRoot);
  return sortUnique([...checkoutRoots, canonicalRepoRoot]);
}

/**
 * Probe Go toolchain version, consistent target OS/arch race-detector support,
 * `CGO_ENABLED=1`, and verified C compiler/linker availability inside the
 * isolation boundary.
 */
export async function probeGoRaceCapability(
  config: GoRaceCheckConfig,
  options: GoRaceCapabilityOptions = {},
): Promise<GoRaceCapabilityResult> {
  if (
    config.executionBoundary === 'trusted_host_synthetic_only' &&
    config.untrustedBoundary === true
  ) {
    throw forbidden('trusted_host_synthetic_only is forbidden in untrusted boundaries');
  }
  if (config.executionBoundary === 'in_boundary_runner' && options.runner === undefined) {
    return unavailableCapability('toolchain_unavailable');
  }

  const supportedPlatforms = normalizeSupportedPlatforms(config.supportedPlatforms);
  if (options.cgoEnabledOverride === '0') {
    return unavailableCapability('cgo_disabled', { cgoEnabled: '0' });
  }

  const targetPlatform = `${config.toolchain.goos}/${config.toolchain.goarch}`;
  if (!supportedPlatforms.includes(targetPlatform)) {
    return unavailableCapability('race_unsupported_platform', {
      goos: config.toolchain.goos,
      goarch: config.toolchain.goarch,
    });
  }

  const scratchDir = options.scratchDir;
  if (!scratchDir) {
    return unavailableCapability('scratch_unavailable');
  }

  const canonicalRepoRoot = realpathSync(config.repoRoot);
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: canonicalRepoRoot,
  });
  const effectiveCheckoutRoots = resolveEffectiveCheckoutRoots(
    canonicalRepoRoot,
    config.checkoutRoots,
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
      cgoRequired: true,
      cgoEnabled: '1',
      goos: config.toolchain.goos,
      goarch: config.toolchain.goarch,
      ...(config.cCompilerPath !== undefined ? { cCompilerPath: config.cCompilerPath } : {}),
      ...(config.preparedModuleCachePath !== undefined
        ? { preparedModuleCachePath: config.preparedModuleCachePath }
        : {}),
      ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
      ...(config.inheritedPath !== undefined ? { inheritedPath: config.inheritedPath } : {}),
      cachePolicy: config.toolchain.cachePolicy,
    },
    scratchDir,
  );

  const runner =
    config.executionBoundary === 'in_boundary_runner'
      ? options.runner!
      : (options.runner ?? createGoExecProcessRunner());
  const cwd = join(canonicalRepoRoot, resolvedModule.moduleRoot);
  const timeoutMs = config.timeoutMs ?? DEFAULT_GO_G3_RESOURCE_BOUNDS.timeoutMs;
  const probeStartNs = process.hrtime.bigint();
  const probeBudgetNs = BigInt(Math.max(1, Math.floor(timeoutMs))) * 1_000_000n;
  const remainingProbeMs = (): number => {
    const remNs = probeBudgetNs - (process.hrtime.bigint() - probeStartNs);
    if (remNs <= 0n) return 0;
    return Math.ceil(Number(remNs) / 1_000_000);
  };
  const maxOutputBytes = config.maxOutputBytes ?? DEFAULT_GO_G3_RESOURCE_BOUNDS.maxOutputBytes;
  const toolExits: GoToolExitStatus[] = [];
  const missingToolExits: string[] = [];

  // 1. Probe `go version` and require exact version AND target OS/arch match.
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
      cwd,
      env,
      scratchDir,
      timeoutMs,
      maxOutputBytes,
    },
    runner,
  );
  recordToolExit('go.version', versionCmd, toolExits, missingToolExits);
  if (!isAffirmativelySucceededCommand(versionCmd)) {
    return unavailableCapability('toolchain_unavailable', { toolExits, missingToolExits });
  }
  const versionMatch = GO_VERSION_LINE_PATTERN.exec(versionCmd.stdout.trim());
  if (!versionMatch) {
    return unavailableCapability('toolchain_unavailable', { toolExits, missingToolExits });
  }
  const [, observedVersion, observedGoos, observedGoarch] = versionMatch;
  if (observedVersion !== config.toolchain.goVersion) {
    return unavailableCapability('toolchain_version_mismatch', {
      toolchainVersion: observedVersion,
      goos: observedGoos,
      goarch: observedGoarch,
      toolExits,
      missingToolExits,
    });
  }
  if (observedGoos !== config.toolchain.goos || observedGoarch !== config.toolchain.goarch) {
    return unavailableCapability('toolchain_target_mismatch', {
      toolchainVersion: observedVersion,
      goos: observedGoos,
      goarch: observedGoarch,
      toolExits,
      missingToolExits,
    });
  }

  // 2. Probe `go env GOOS GOARCH CGO_ENABLED CC` and require exact target match.
  const envCmd = await runBoundedGoCommand(
    {
      executablePath: config.approvedTool.executablePath,
      approvedTool: config.approvedTool,
      executionBoundary: config.executionBoundary,
      ...(config.untrustedBoundary !== undefined
        ? { untrustedBoundary: config.untrustedBoundary }
        : {}),
      subcommand: 'env',
      args: ['GOOS', 'GOARCH', 'CGO_ENABLED', 'CC'],
      cwd,
      env,
      scratchDir,
      timeoutMs,
      maxOutputBytes,
    },
    runner,
  );
  recordToolExit('go.env', envCmd, toolExits, missingToolExits);
  if (!isAffirmativelySucceededCommand(envCmd)) {
    return unavailableCapability('toolchain_unavailable', {
      toolchainVersion: observedVersion,
      goos: observedGoos,
      goarch: observedGoarch,
      toolExits,
      missingToolExits,
    });
  }

  const lines = envCmd.stdout.replace(/\r\n/g, '\n').split('\n');
  const envGoos = lines[0]?.trim() ?? '';
  const envGoarch = lines[1]?.trim() ?? '';
  const envCgo = lines[2]?.trim() ?? '';
  const envCc = lines[3]?.trim() ?? '';
  if (!envGoos || !envGoarch) {
    return unavailableCapability('toolchain_unavailable', {
      toolchainVersion: observedVersion,
      goos: observedGoos,
      goarch: observedGoarch,
      toolExits,
      missingToolExits,
    });
  }
  if (envGoos !== config.toolchain.goos || envGoarch !== config.toolchain.goarch) {
    return unavailableCapability('toolchain_target_mismatch', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      toolExits,
      missingToolExits,
    });
  }
  if (envCgo !== '1') {
    return unavailableCapability('cgo_disabled', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      toolExits,
      missingToolExits,
    });
  }

  const candidateCc = config.cCompilerPath ?? (envCc.length > 0 ? envCc : undefined);
  if (!candidateCc) {
    return unavailableCapability('c_compiler_unavailable', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      toolExits,
      missingToolExits,
    });
  }

  // In-boundary runners MUST supply an approved compiler/linker probe; never
  // fall back to host executable stat checks.
  if (config.executionBoundary === 'in_boundary_runner' && options.probeCC === undefined) {
    return unavailableCapability('c_compiler_unavailable', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      cCompilerPath: candidateCc,
      toolExits,
      missingToolExits,
    });
  }

  const probeRemainingMs = remainingProbeMs();
  if (probeRemainingMs <= 0) {
    return unavailableCapability('c_compiler_unavailable', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      cCompilerPath: candidateCc,
      toolExits,
      missingToolExits,
    });
  }

  const probeCC = options.probeCC ?? defaultTrustedHostProbeCompiler;
  const ccResult = await runBoundedCompilerProbe(
    probeCC,
    candidateCc,
    {
      executionBoundary: config.executionBoundary,
      env,
      scratchDir,
    },
    probeRemainingMs,
  );
  if (remainingProbeMs() <= 0 || !isAffirmativeCompilerProbeResult(ccResult)) {
    return unavailableCapability('c_compiler_unavailable', {
      toolchainVersion: observedVersion,
      goos: envGoos,
      goarch: envGoarch,
      cgoEnabled: envCgo,
      cCompilerPath: candidateCc,
      toolExits,
      missingToolExits,
    });
  }

  return {
    available: true,
    outcome: 'pass',
    reason: 'verified_pass',
    diagnosticCode: 'ok',
    toolchainVersion: observedVersion,
    goos: envGoos,
    goarch: envGoarch,
    cgoEnabled: envCgo,
    cCompilerPath: candidateCc,
    cCompilerIdentity: ccResult.identity ?? candidateCc,
    toolExits,
    missingToolExits,
  };
}

function buildRaceEvidence(params: {
  readonly config: GoRaceCheckConfig;
  readonly profile: GoRaceProfileBundle;
  readonly capability: GoRaceCapabilityResult;
  readonly raceDetected: boolean;
  readonly diagnosticCode: GoRaceDiagnosticCode;
  readonly counts: GoCaseCounts;
  readonly observedSummary: ObservedJsonSummary;
  readonly validation?: GoTestValidationResult;
  readonly toolExitCode: number | null;
  readonly validatorExitCode: 0 | 1 | null;
  readonly toolExits: readonly GoToolExitStatus[];
  readonly missingToolExits: readonly string[];
  readonly validatorExits: readonly GoToolExitStatus[];
  readonly sourceImmutable: boolean | undefined;
  readonly scratchCleanedUp: boolean;
}): GoEvidencePayload {
  const observationDigest = sha256Hex(
    JSON.stringify({
      observedPackages: params.observedSummary.observedPackages,
      observedCases: params.observedSummary.observedCases,
      observedCaseOutcomes: params.observedSummary.observedCaseOutcomes,
      failedCases: params.observedSummary.failedCases,
      observedSkips: params.observedSummary.observedSkips,
      buildFailedPackages: params.observedSummary.buildFailedPackages,
      counts: params.counts,
      validationViolations: params.validation?.violations ?? [],
      raceDetected: params.raceDetected,
      diagnosticCode: params.diagnosticCode,
      toolExitCode: params.toolExitCode,
      validatorExitCode: params.validatorExitCode,
      missingToolExits: params.missingToolExits,
      sourceImmutable: params.sourceImmutable ?? null,
      scratchCleanedUp: params.scratchCleanedUp,
    }),
  );

  const fixtureVersions: Record<string, string> = {
    ...(params.config.fixtureVersions ?? {}),
    cgoEnabled: params.capability.cgoEnabled ?? (params.capability.available ? '1' : '0'),
    raceDetected: params.raceDetected ? 'true' : 'false',
    diagnosticCode: params.diagnosticCode,
    scratchCleanedUp: params.scratchCleanedUp ? 'true' : 'false',
    sourceImmutable:
      params.sourceImmutable === undefined
        ? 'unchecked'
        : params.sourceImmutable
          ? 'true'
          : 'false',
    observedPackagesDigest: sha256Hex(JSON.stringify(params.observedSummary.observedPackages)),
    observedCasesDigest: sha256Hex(JSON.stringify(params.observedSummary.observedCases)),
    observedCaseOutcomesDigest: sha256Hex(
      JSON.stringify(params.observedSummary.observedCaseOutcomes),
    ),
    observedSkipsDigest: sha256Hex(JSON.stringify(params.observedSummary.observedSkips)),
    observationDigest,
    ...(params.missingToolExits.length > 0 ? { missingToolExits: 'true' } : {}),
    ...(params.capability.cCompilerIdentity !== undefined
      ? { cCompilerDigest: sha256Hex(params.capability.cCompilerIdentity) }
      : {}),
  };

  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: params.capability.toolchainVersion ?? params.config.toolchain.goVersion,
    goos: params.capability.goos ?? params.config.toolchain.goos,
    goarch: params.capability.goarch ?? params.config.toolchain.goarch,
    cgoRequired: true,
    buildTags: [...params.config.toolchain.buildTags],
    extraFlags: [...params.profile.pinnedFlags],
    moduleRoot: params.profile.resolvedModule.moduleRoot,
    workspaceMode: params.profile.resolvedModule.workspaceMode,
    ...(params.profile.resolvedModule.workspaceFile !== undefined
      ? { workspaceFile: params.profile.resolvedModule.workspaceFile }
      : {}),
    moduleDigests: params.config.moduleDigests,
    selectedPackages: [...params.profile.selectedPackages],
    selectedCases: [...params.profile.selectedCases],
    fixtureVersions,
    counts: params.counts,
    toolExits: params.toolExits,
    validatorExits: params.validatorExits,
  };
}

const EMPTY_OBSERVED_SUMMARY: ObservedJsonSummary = Object.freeze({
  observedPackages: [],
  observedCases: [],
  observedCaseOutcomes: [],
  failedCases: [],
  observedSkips: [],
  buildFailedPackages: [],
  counts: { passed: 0, failed: 0, skipped: 0 },
  combinedOutput: '',
});

/**
 * Execute the optional G3 Go race detector check offline inside a disposable
 * scratch directory outside the canonical repository root with exact A2
 * input-to-manifest validation, pinned module digest verification, and
 * source immutability enforcement from baseline before probes through cleanup.
 */
export async function runGoRaceCheck(
  checkInput: VerificationCheckInput,
  config: GoRaceCheckConfig,
  options: GoRaceCheckOptions = {},
): Promise<GoRaceCheckResult> {
  if (
    config.executionBoundary === 'trusted_host_synthetic_only' &&
    config.untrustedBoundary === true
  ) {
    throw forbidden('trusted_host_synthetic_only is forbidden in untrusted boundaries');
  }
  if (!Array.isArray(config.expectedPackages) || config.expectedPackages.length === 0) {
    throw invalid('expectedPackages must be a non-empty array');
  }
  if (!conforms(sharedDefinition('VerificationCheckInput'), checkInput)) {
    throw invalid('checkInput does not conform to VerificationCheckInput schema');
  }

  const profile = createGoRaceProfile(config);

  // Enforce exact A2 input-to-manifest identity before ANY probe or dispatch.
  if (checkInput.checkId !== profile.manifest.checkId) {
    throw forbidden(
      `checkInput.checkId (${checkInput.checkId}) does not match approved race profile (${profile.manifest.checkId})`,
    );
  }
  if (checkInput.profileVersion !== profile.manifest.profileVersion) {
    throw forbidden(
      `checkInput.profileVersion (${checkInput.profileVersion}) does not match approved race profile (${profile.manifest.profileVersion})`,
    );
  }
  if (checkInput.profileDigest !== profile.manifest.profileDigest) {
    throw forbidden('checkInput.profileDigest does not match approved race profile digest');
  }

  // Enforce runtime bounds strictly against manifest resourceBounds.
  const effectiveTimeoutMs = config.timeoutMs ?? profile.manifest.resourceBounds.timeoutMs;
  if (
    !Number.isFinite(effectiveTimeoutMs) ||
    effectiveTimeoutMs <= 0 ||
    effectiveTimeoutMs > profile.manifest.resourceBounds.timeoutMs
  ) {
    throw forbidden(
      `timeoutMs (${effectiveTimeoutMs}) exceeds approved profile resourceBounds.timeoutMs (${profile.manifest.resourceBounds.timeoutMs})`,
    );
  }
  const effectiveMaxOutputBytes =
    config.maxOutputBytes ?? profile.manifest.resourceBounds.maxOutputBytes;
  if (
    !Number.isFinite(effectiveMaxOutputBytes) ||
    effectiveMaxOutputBytes <= 0 ||
    effectiveMaxOutputBytes > profile.manifest.resourceBounds.maxOutputBytes
  ) {
    throw forbidden(
      `maxOutputBytes (${effectiveMaxOutputBytes}) exceeds approved profile resourceBounds.maxOutputBytes (${profile.manifest.resourceBounds.maxOutputBytes})`,
    );
  }

  // Resolve canonical repo root, verify root-aware module path, and verify
  // pinned module/workspace/sum/prepared digests BEFORE probes.
  let canonicalRepoRoot: string;
  try {
    canonicalRepoRoot = realpathSync(config.repoRoot);
  } catch {
    throw forbidden('repoRoot is inaccessible');
  }
  const resolvedModule = resolveApprovedGoModuleRoot(config.moduleConfig, {
    repoRoot: canonicalRepoRoot,
  });
  verifyPinnedModuleDigests(
    canonicalRepoRoot,
    resolvedModule,
    config.moduleDigests,
    options.preparedDepsMetadata,
  );
  const effectiveCheckoutRoots = resolveEffectiveCheckoutRoots(
    canonicalRepoRoot,
    config.checkoutRoots,
  );
  const absModuleDir = join(canonicalRepoRoot, resolvedModule.moduleRoot);
  const baselineSnapshot = snapshotModuleSourceDigests(absModuleDir);

  const runner =
    config.executionBoundary === 'in_boundary_runner'
      ? options.runner
      : (options.runner ?? createGoExecProcessRunner());

  const finalize = (params: {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoRaceDiagnosticCode;
    capability: GoRaceCapabilityResult;
    validation?: GoTestValidationResult;
    observedSummary: ObservedJsonSummary;
    counts: GoCaseCounts;
    raceDetected: boolean;
    mixedWithFailure: boolean;
    toolExitCode: number | null;
    validatorExitCode: 0 | 1 | null;
    toolExits: readonly GoToolExitStatus[];
    missingToolExits: readonly string[];
    validatorExits: readonly GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
    scratchCleanedUp: boolean;
  }): GoRaceCheckResult => {
    const evidence = buildRaceEvidence({
      config,
      profile,
      capability: params.capability,
      raceDetected: params.raceDetected,
      diagnosticCode: params.diagnosticCode,
      counts: params.counts,
      observedSummary: params.observedSummary,
      ...(params.validation !== undefined ? { validation: params.validation } : {}),
      toolExitCode: params.toolExitCode,
      validatorExitCode: params.validatorExitCode,
      toolExits: params.toolExits,
      missingToolExits: params.missingToolExits,
      validatorExits: params.validatorExits,
      sourceImmutable: params.sourceImmutability?.immutable,
      scratchCleanedUp: params.scratchCleanedUp,
    });

    const rawVerification = buildGoVerificationResult({
      checkInput,
      outcome: params.outcome,
      reason: params.reason,
      trusted: true,
      evidence,
      requireValidatorExits: params.outcome === 'pass',
    });

    // When a product failure (race or failed test) co-occurs with timeout,
    // interruption, truncation, or scratch cleanup failure, always preserve
    // non-retryable retained mixed classification.
    const verification: GoVerificationResultBundle = params.mixedWithFailure
      ? {
          ...rawVerification,
          classification: aggregateVerificationObservations([
            {
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
              trusted: true,
              evidenceDigest: rawVerification.evidenceDigest,
            },
            {
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              trusted: true,
              evidenceDigest: rawVerification.evidenceDigest,
            },
          ]),
          result: {
            ...rawVerification.result,
            outcome: 'unknown',
            reason: 'mixed_observations',
          },
        }
      : rawVerification;

    return {
      verification,
      capability: params.capability,
      ...(params.validation !== undefined ? { validation: params.validation } : {}),
      raceDetected: params.raceDetected,
      diagnosticCode: params.diagnosticCode,
      toolExitCode: params.toolExitCode,
      validatorExitCode: params.validatorExitCode,
      ...(params.capability.cCompilerIdentity !== undefined
        ? { cCompilerIdentity: params.capability.cCompilerIdentity }
        : {}),
      flags: profile.pinnedFlags,
      ...(params.sourceImmutability !== undefined
        ? { sourceImmutability: params.sourceImmutability }
        : {}),
      scratchCleanedUp: params.scratchCleanedUp,
    };
  };

  interface InnerExecution {
    outcome: VerificationOutcome;
    reason: VerificationReason;
    diagnosticCode: GoRaceDiagnosticCode;
    capability: GoRaceCapabilityResult;
    validation?: GoTestValidationResult;
    observedSummary: ObservedJsonSummary;
    counts: GoCaseCounts;
    raceDetected: boolean;
    mixedWithFailure: boolean;
    toolExitCode: number | null;
    validatorExitCode: 0 | 1 | null;
    toolExits: GoToolExitStatus[];
    missingToolExits: string[];
    validatorExits: GoToolExitStatus[];
    sourceImmutability?: SourceImmutabilityCheckResult;
  }

  let capturedInner: InnerExecution | undefined;
  const boundedConfig: GoRaceCheckConfig = {
    ...config,
    repoRoot: canonicalRepoRoot,
    checkoutRoots: effectiveCheckoutRoots,
    timeoutMs: effectiveTimeoutMs,
    maxOutputBytes: effectiveMaxOutputBytes,
  };

  const scratchResult = await withDisposableScratch<InnerExecution>(
    {
      scratchBaseDir: config.scratchBaseDir,
      checkoutRoots: effectiveCheckoutRoots,
      prefix: 'postbox-go-race-',
      ...(options.scratchFs !== undefined ? { fs: options.scratchFs } : {}),
    },
    async (scratchDir) => {
      const storeAndReturn = (value: InnerExecution): InnerExecution => {
        capturedInner = value;
        return value;
      };

      // 1. Verify race capability prerequisite BEFORE running any test.
      const capability = await probeGoRaceCapability(boundedConfig, {
        ...(runner !== undefined ? { runner } : {}),
        scratchDir,
        ...(options.probeCC !== undefined ? { probeCC: options.probeCC } : {}),
        ...(options.cgoEnabledOverride !== undefined
          ? { cgoEnabledOverride: options.cgoEnabledOverride }
          : {}),
      });

      if (!capability.available) {
        return storeAndReturn({
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          diagnosticCode: capability.diagnosticCode,
          capability,
          observedSummary: EMPTY_OBSERVED_SUMMARY,
          counts: { passed: 0, failed: 0, skipped: 0 },
          raceDetected: false,
          mixedWithFailure: false,
          toolExitCode: null,
          validatorExitCode: null,
          toolExits: [...capability.toolExits],
          missingToolExits: [...capability.missingToolExits],
          validatorExits: [],
        });
      }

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
          cgoRequired: true,
          cgoEnabled: '1',
          goos: config.toolchain.goos,
          goarch: config.toolchain.goarch,
          ...(capability.cCompilerPath !== undefined
            ? { cCompilerPath: capability.cCompilerPath }
            : {}),
          ...(config.preparedModuleCachePath !== undefined
            ? { preparedModuleCachePath: config.preparedModuleCachePath }
            : {}),
          ...(config.xdgCacheHome !== undefined ? { xdgCacheHome: config.xdgCacheHome } : {}),
          ...(config.inheritedPath !== undefined ? { inheritedPath: config.inheritedPath } : {}),
          cachePolicy: config.toolchain.cachePolicy,
        },
        scratchDir,
      );

      // 2. Build exact argv matching pinned profile flags (no dropped flags!).
      const testArgs: string[] = [...profile.pinnedFlags];
      if (config.toolchain.buildTags.length > 0) {
        testArgs.push(`-tags=${config.toolchain.buildTags.join(',')}`);
      }
      testArgs.push(...profile.selectedPackages);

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
          timeoutMs: effectiveTimeoutMs,
          maxOutputBytes: effectiveMaxOutputBytes,
        },
        runner,
      );

      // 3. Check source immutability and pinned module digests against pre-probe baseline.
      const afterSnapshot = snapshotModuleSourceDigests(absModuleDir);
      let sourceImmutability = verifySourceImmutable(baselineSnapshot, afterSnapshot);
      try {
        verifyPinnedModuleDigests(
          canonicalRepoRoot,
          resolvedModule,
          config.moduleDigests,
          options.preparedDepsMetadata,
        );
      } catch {
        sourceImmutability = {
          ...sourceImmutability,
          immutable: false,
        };
      }

      const toolExits: GoToolExitStatus[] = [...capability.toolExits];
      const missingToolExits: string[] = [...capability.missingToolExits];
      recordToolExit('go.test.race', testCmd, toolExits, missingToolExits);

      // 4. Always inspect complete prefix records & race detector output even
      //    when timed out, interrupted, or truncated.
      const safeStdout = typeof testCmd.stdout === 'string' ? testCmd.stdout : '';
      const safeStderr = typeof testCmd.stderr === 'string' ? testCmd.stderr : '';
      const safeExitCode =
        typeof testCmd.exitCode === 'number' && Number.isInteger(testCmd.exitCode)
          ? testCmd.exitCode
          : null;
      const safeSignal = typeof testCmd.signal === 'string' ? testCmd.signal : null;
      const safeTimedOut = testCmd.timedOut === true;

      const observedSummary = parseCompleteJsonPrefix(safeStdout);
      const raceDetected = detectDataRace(safeStdout, safeStderr, safeExitCode, observedSummary);
      const validation = validateGoTestResults({
        stdout: safeStdout,
        goToolExitCode: safeExitCode,
        goToolSignal: safeSignal,
        goToolTimedOut: safeTimedOut,
        expectedPackages: config.expectedPackages,
        ...(profile.requiredCases.length > 0 ? { requiredCases: profile.requiredCases } : {}),
        ...(config.approvedSkips !== undefined ? { approvedSkips: config.approvedSkips } : {}),
        requireUncached: true,
        requireExecutedTests: true,
      });
      const validatorExits: GoToolExitStatus[] = [
        { tool: 'go-json-validator', exitCode: validation.validatorExitCode },
      ];
      const effectiveCounts: GoCaseCounts =
        validation.counts.total > 0
          ? {
              passed: validation.counts.passed,
              failed: validation.counts.failed,
              skipped: validation.counts.skipped,
            }
          : observedSummary.counts;
      const hasBuildFailure =
        observedSummary.buildFailedPackages.length > 0 ||
        validation.buildFailedPackages.length > 0 ||
        validation.violations.includes('build_failed');
      const hasProductFailure = raceDetected || effectiveCounts.failed > 0 || hasBuildFailure;

      if (!isAffirmativelyCompleteCommand(testCmd)) {
        const diag: GoRaceDiagnosticCode = raceDetected
          ? 'data_race_detected'
          : hasBuildFailure
            ? 'build_failed'
            : testCmd.timedOut === true
              ? 'execution_timed_out'
              : testCmd.outputTruncated === true
                ? 'output_truncated'
                : 'execution_interrupted';
        return storeAndReturn({
          outcome: 'unknown',
          reason: hasProductFailure ? 'mixed_observations' : 'unknown_outcome',
          diagnosticCode: diag,
          capability,
          validation,
          observedSummary,
          counts: effectiveCounts,
          raceDetected,
          mixedWithFailure: hasProductFailure,
          toolExitCode: safeExitCode,
          validatorExitCode: hasProductFailure ? validation.validatorExitCode : null,
          toolExits,
          missingToolExits,
          validatorExits: hasProductFailure ? validatorExits : [],
          sourceImmutability,
        });
      }

      if (!sourceImmutability.immutable) {
        return storeAndReturn({
          outcome: 'assertion_failure',
          reason: 'contract_or_output_mismatch',
          diagnosticCode: 'source_mutated',
          capability,
          validation,
          observedSummary,
          counts: effectiveCounts,
          raceDetected,
          mixedWithFailure: false,
          toolExitCode: testCmd.exitCode,
          validatorExitCode: 1,
          toolExits,
          missingToolExits,
          validatorExits: [...validatorExits, { tool: 'source-immutability', exitCode: 1 }],
          sourceImmutability,
        });
      }

      if (raceDetected) {
        return storeAndReturn({
          outcome: 'assertion_failure',
          reason: 'assertion_failed',
          diagnosticCode: 'data_race_detected',
          capability,
          validation,
          observedSummary,
          counts: effectiveCounts,
          raceDetected: true,
          mixedWithFailure: false,
          toolExitCode: testCmd.exitCode,
          validatorExitCode: validation.validatorExitCode,
          toolExits,
          missingToolExits,
          validatorExits,
          sourceImmutability,
        });
      }

      if (!validation.valid) {
        let diagnosticCode: GoRaceDiagnosticCode = 'validation_failed';
        if (validation.violations.includes('build_failed')) {
          diagnosticCode = 'build_failed';
        } else if (validation.violations.includes('cached_package')) {
          diagnosticCode = 'cached_test_output';
        } else if (validation.violations.includes('failed_case')) {
          diagnosticCode = 'test_failed';
        } else if (validation.violations.includes('go_tool_exit_missing')) {
          diagnosticCode = 'unknown_exit_status';
        }

        return storeAndReturn({
          outcome: validation.outcome,
          reason: validation.reason,
          diagnosticCode,
          capability,
          validation,
          observedSummary,
          counts: effectiveCounts,
          raceDetected: false,
          mixedWithFailure: false,
          toolExitCode: testCmd.exitCode,
          validatorExitCode: validation.validatorExitCode,
          toolExits,
          missingToolExits,
          validatorExits,
          sourceImmutability,
        });
      }

      return storeAndReturn({
        outcome: 'pass',
        reason: 'verified_pass',
        diagnosticCode: 'ok',
        capability,
        validation,
        observedSummary,
        counts: effectiveCounts,
        raceDetected: false,
        mixedWithFailure: false,
        toolExitCode: testCmd.exitCode,
        validatorExitCode: validation.validatorExitCode,
        toolExits,
        missingToolExits,
        validatorExits,
        sourceImmutability,
      });
    },
  );

  // Final post-cleanup source/module baseline verification.
  let postCleanupMutated = false;
  try {
    const finalSnapshot = snapshotModuleSourceDigests(absModuleDir);
    if (!verifySourceImmutable(baselineSnapshot, finalSnapshot).immutable) {
      postCleanupMutated = true;
    }
    verifyPinnedModuleDigests(
      canonicalRepoRoot,
      resolvedModule,
      config.moduleDigests,
      options.preparedDepsMetadata,
    );
  } catch {
    postCleanupMutated = true;
  }

  if (!scratchResult.ok) {
    if (scratchResult.diagnosticCode === 'scratch_cleanup_failed' && capturedInner !== undefined) {
      const hasFailure =
        capturedInner.raceDetected ||
        capturedInner.mixedWithFailure ||
        capturedInner.outcome === 'assertion_failure' ||
        capturedInner.counts.failed > 0;
      if (hasFailure) {
        return finalize({
          ...capturedInner,
          outcome: 'unknown',
          reason: 'mixed_observations',
          diagnosticCode: capturedInner.raceDetected
            ? 'data_race_detected'
            : 'scratch_cleanup_failed',
          mixedWithFailure: true,
          scratchCleanedUp: false,
        });
      }
      return finalize({
        ...capturedInner,
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
        diagnosticCode: 'scratch_cleanup_failed',
        mixedWithFailure: false,
        scratchCleanedUp: false,
      });
    }

    const diag: GoRaceDiagnosticCode =
      scratchResult.diagnosticCode === 'scratch_cleanup_failed'
        ? 'scratch_cleanup_failed'
        : scratchResult.diagnosticCode === 'scratch_inside_checkout'
          ? 'scratch_inside_checkout'
          : 'scratch_unavailable';
    return finalize({
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: diag,
      capability: unavailableCapability(diag),
      observedSummary: EMPTY_OBSERVED_SUMMARY,
      counts: { passed: 0, failed: 0, skipped: 0 },
      raceDetected: false,
      mixedWithFailure: false,
      toolExitCode: null,
      validatorExitCode: null,
      toolExits: [],
      missingToolExits: [],
      validatorExits: [],
      scratchCleanedUp: scratchResult.cleanedUp,
    });
  }

  if (postCleanupMutated && scratchResult.value.outcome === 'pass') {
    return finalize({
      ...scratchResult.value,
      outcome: 'assertion_failure',
      reason: 'contract_or_output_mismatch',
      diagnosticCode: 'source_mutated',
      sourceImmutability: {
        ...(scratchResult.value.sourceImmutability ?? {
          added: [],
          removed: [],
          modified: [],
        }),
        immutable: false,
      },
      validatorExits: [
        ...scratchResult.value.validatorExits,
        { tool: 'source-immutability', exitCode: 1 },
      ],
      validatorExitCode: 1,
      scratchCleanedUp: scratchResult.cleanedUp,
    });
  }

  return finalize({
    ...scratchResult.value,
    scratchCleanedUp: scratchResult.cleanedUp,
  });
}
