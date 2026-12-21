import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  probeVerificationProfile,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProbeOptions,
  type ProfileProbeResult,
  type ProfileResourceBounds,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import {
  isUnavailableVerificationReason,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import {
  classifyP2Unavailable,
  evaluateP2Execution,
  type P2EvidenceReport,
  type P2GherkinDependencySpec,
} from './p2-evidence';
import {
  getP2SyntheticFixture,
  materializeReadOnlyP2Fixture,
  verifyPinnedP2FixtureContent,
  type P2FixtureName,
  type PinnedP2SyntheticFixture,
} from './p2-fixtures';
import {
  P2_CHECK_ID,
  P2_PROBE_REF,
  P2_PROFILE_VERSION,
  assertP2IsolationBoundary,
  createP2ApprovedManifest,
  createP2ProbeRegistry,
  validateP2ApprovedManifest,
} from './p2-manifest';
import { executeP2IsolatedSpecGuardRun } from './p2-runner';

export interface P2TrustedPackConfig {
  readonly manifest: ApprovedProfileManifest;
  readonly registry: ApprovedProbeHandlerRegistry;
  readonly fixture: PinnedP2SyntheticFixture;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
}

export interface RunP2SpecGuardCheckParams {
  readonly config: P2TrustedPackConfig;
  readonly boundary: ApprovedSandboxBoundary;
  readonly pythonExecutablePath: string;
  readonly fixtureDir?: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly driverScriptPath?: string;
  readonly cleanupScratch?: (dir: string) => void;
}

export interface P2SpecGuardCheckResult {
  readonly report: P2EvidenceReport;
  readonly diagnosticCode?: 'scratch_cleanup_failed';
}

interface TrustedLaunchBinding {
  readonly configSnapshot: P2TrustedPackConfig;
  readonly originalBoundary: ApprovedSandboxBoundary;
  readonly originalRunBounded: ApprovedSandboxBoundary['runBounded'];
  readonly boundarySnapshot: ApprovedSandboxBoundary;
  readonly pythonExecutablePath: string;
  readonly driverScriptPath: string;
}

interface ValidatedMeta {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly profileDigest: string;
  readonly inputsDigest: string;
  readonly expectedFixtureDigest: string;
  readonly expectedPythonVersion: string;
  readonly expectedPythonRuntimeDigest: string;
  readonly expectedGherkinDependencies: readonly P2GherkinDependencySpec[];
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const READ_ONLY_FIXTURE_MODE = 0o444;
const SAFE_FALLBACK_DIGEST = '0'.repeat(64);
const SAFE_FALLBACK_PYTHON_VERSION = 'invalid';
const SAFE_FALLBACK_FIXTURE_DIGEST = getP2SyntheticFixture('passing').contentDigest;

const TRUSTED_CONFIG_BINDINGS = new WeakMap<P2TrustedPackConfig, TrustedLaunchBinding>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function createImmutableReadonlySet(values: Iterable<string>): ReadonlySet<string> {
  const backing = new Set<string>();
  for (const entry of values) {
    if (typeof entry === 'string') {
      backing.add(entry);
    }
  }
  const view: ReadonlySet<string> = {
    get size(): number {
      return backing.size;
    },
    has(value: string): boolean {
      return backing.has(value);
    },
    forEach(
      callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void,
      thisArg?: unknown,
    ): void {
      for (const entry of backing) {
        callbackfn.call(thisArg, entry, entry, view);
      }
    },
    entries(): SetIterator<[string, string]> {
      return backing.entries();
    },
    keys(): SetIterator<string> {
      return backing.keys();
    },
    values(): SetIterator<string> {
      return backing.values();
    },
    [Symbol.iterator](): SetIterator<string> {
      return backing.values();
    },
  };
  return Object.freeze(view);
}

function isReadonlyStringSet(value: unknown): value is ReadonlySet<string> {
  if (value instanceof Set) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['has'] === 'function' &&
    typeof candidate['values'] === 'function' &&
    typeof candidate['size'] === 'number'
  );
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPermissionError(err: unknown): boolean {
  return isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM');
}

function isReadOnlyRegularMode(mode: number): boolean {
  return (mode & 0o7777) === READ_ONLY_FIXTURE_MODE;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
}

function defaultCheckoutRoots(): readonly string[] {
  return [fileURLToPath(new URL('../..', import.meta.url)), process.cwd()];
}

function snapshotExtraRoots(extraRoots: unknown): readonly string[] {
  if (!Array.isArray(extraRoots)) return [];
  return extraRoots.filter((entry): entry is string => typeof entry === 'string');
}

function mergedCheckoutRoots(extraRoots?: readonly string[]): readonly string[] {
  return [...defaultCheckoutRoots(), ...(extraRoots ?? [])];
}

function safeNowIso(now?: () => Date): string {
  try {
    return (typeof now === 'function' ? now() : new Date()).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function buildSafeFallbackMeta(): ValidatedMeta {
  return {
    checkId: P2_CHECK_ID,
    profileVersion: P2_PROFILE_VERSION,
    profileDigest: SAFE_FALLBACK_DIGEST,
    inputsDigest: SAFE_FALLBACK_DIGEST,
    expectedFixtureDigest: SAFE_FALLBACK_FIXTURE_DIGEST,
    expectedPythonVersion: SAFE_FALLBACK_PYTHON_VERSION,
    expectedPythonRuntimeDigest: SAFE_FALLBACK_DIGEST,
    expectedGherkinDependencies: Object.freeze([]),
  };
}

function buildMetaFromValidatedConfig(config: P2TrustedPackConfig): ValidatedMeta {
  return {
    checkId: config.manifest.checkId,
    profileVersion: config.manifest.profileVersion,
    profileDigest: config.manifest.profileDigest,
    inputsDigest: config.manifest.inputsDigest,
    expectedFixtureDigest: config.fixture.contentDigest,
    expectedPythonVersion: config.pythonVersion,
    expectedPythonRuntimeDigest: config.pythonRuntimeDigest,
    expectedGherkinDependencies: config.gherkinDependencies,
  };
}

function freezeDependencies(
  deps: readonly P2GherkinDependencySpec[],
): readonly P2GherkinDependencySpec[] {
  const sorted = deps
    .map((dep) =>
      Object.freeze({
        name: dep.name,
        version: dep.version,
        digest: dep.digest,
      }),
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze(sorted);
}

function cloneManifestSnapshot(manifest: ApprovedProfileManifest): ApprovedProfileManifest {
  const rawDeps = manifest.inputs['gherkinDependencies'];
  const clonedDeps = Array.isArray(rawDeps)
    ? Object.freeze(
        rawDeps.map((dep) =>
          isPlainRecord(dep)
            ? Object.freeze({ ...(dep as Record<string, string | number | boolean | null>) })
            : dep,
        ),
      )
    : rawDeps;
  return Object.freeze({
    ...manifest,
    inputs: Object.freeze({
      ...manifest.inputs,
      ...(clonedDeps !== undefined ? { gherkinDependencies: clonedDeps } : {}),
    }),
    requiredCapabilities: Object.freeze([...manifest.requiredCapabilities]),
    resourceBounds: Object.freeze({ ...manifest.resourceBounds }),
    isolation: Object.freeze({ ...manifest.isolation }),
    expectedEvidence: Object.freeze(
      manifest.expectedEvidence.map((item) =>
        Object.freeze({
          ...item,
          requiredDigests: Object.freeze([...item.requiredDigests]),
        }),
      ),
    ),
  });
}

function snapshotBoundary(boundary: ApprovedSandboxBoundary): ApprovedSandboxBoundary | null {
  try {
    if (!boundary || typeof boundary !== 'object' || typeof boundary.runBounded !== 'function') {
      return null;
    }
    const modes = Array.isArray(boundary.supportsNetworkModes)
      ? Object.freeze([...boundary.supportsNetworkModes])
      : Object.freeze([]);
    const boundRunBounded = boundary.runBounded;
    return Object.freeze({
      id: boundary.id,
      supportsNetworkModes: modes,
      enforcesReadOnlyInput: boundary.enforcesReadOnlyInput,
      enforcesDisposableScratchOutsideCheckout: boundary.enforcesDisposableScratchOutsideCheckout,
      enforcesNoGitMetadata: boundary.enforcesNoGitMetadata,
      enforcesNoHostCredentials: boundary.enforcesNoHostCredentials,
      maxMemoryMb: boundary.maxMemoryMb,
      maxCpus: boundary.maxCpus,
      maxPidsLimit: boundary.maxPidsLimit,
      maxOutputBytes: boundary.maxOutputBytes,
      runBounded: boundRunBounded,
    });
  } catch {
    return null;
  }
}

function boundaryMatchesSnapshot(
  candidate: ApprovedSandboxBoundary,
  snapshot: ApprovedSandboxBoundary,
): boolean {
  try {
    if (!candidate || typeof candidate !== 'object') return false;
    if (candidate.runBounded !== snapshot.runBounded) return false;
    if (candidate.id !== snapshot.id) return false;
    if (candidate.enforcesReadOnlyInput !== snapshot.enforcesReadOnlyInput) return false;
    if (
      candidate.enforcesDisposableScratchOutsideCheckout !==
      snapshot.enforcesDisposableScratchOutsideCheckout
    ) {
      return false;
    }
    if (candidate.enforcesNoGitMetadata !== snapshot.enforcesNoGitMetadata) return false;
    if (candidate.enforcesNoHostCredentials !== snapshot.enforcesNoHostCredentials) return false;
    if (candidate.maxMemoryMb !== snapshot.maxMemoryMb) return false;
    if (candidate.maxCpus !== snapshot.maxCpus) return false;
    if (candidate.maxPidsLimit !== snapshot.maxPidsLimit) return false;
    if (candidate.maxOutputBytes !== snapshot.maxOutputBytes) return false;
    if (!Array.isArray(candidate.supportsNetworkModes)) return false;
    if (candidate.supportsNetworkModes.length !== snapshot.supportsNetworkModes.length) {
      return false;
    }
    for (let i = 0; i < snapshot.supportsNetworkModes.length; i += 1) {
      if (candidate.supportsNetworkModes[i] !== snapshot.supportsNetworkModes[i]) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isValidAbsoluteSafePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !CONTROL_CHARS.test(value);
}

interface ExtractedTrustedLaunch {
  readonly configSnapshot: P2TrustedPackConfig;
  readonly rawRegistryBoundary: ApprovedSandboxBoundary | null;
  readonly boundarySnapshot: ApprovedSandboxBoundary | null;
  readonly pythonExecutablePath: string;
  readonly driverScriptPath: string;
}

function safelySnapshotAndExtractConfig(
  config: P2TrustedPackConfig,
): { readonly ok: true; readonly extracted: ExtractedTrustedLaunch } | { readonly ok: false } {
  try {
    if (!config || typeof config !== 'object') return { ok: false };
    const manifest = cloneManifestSnapshot(config.manifest);
    if (!Array.isArray(config.gherkinDependencies)) return { ok: false };
    const gherkinDependencies = freezeDependencies(config.gherkinDependencies);
    if (!config.fixture || !Array.isArray(config.fixture.scenarioNames)) return { ok: false };
    const fixture = Object.freeze({
      ...config.fixture,
      scenarioNames: Object.freeze([...config.fixture.scenarioNames]),
    });

    const rawRegistry = config.registry;
    if (!rawRegistry || typeof rawRegistry !== 'object') return { ok: false };
    if (!isReadonlyStringSet(rawRegistry.executors)) return { ok: false };
    if (!rawRegistry.executors.has(manifest.executorRef)) return { ok: false };
    if (!isPlainRecord(rawRegistry.probes)) return { ok: false };
    if (!isPlainRecord(rawRegistry.sandboxBoundaries)) return { ok: false };

    const clonedProbes: Record<string, ApprovedProbeHandlerRegistry['probes'][string]> = {};
    for (const [key, spec] of Object.entries(rawRegistry.probes)) {
      if (!isPlainRecord(spec) || !Array.isArray(spec['args'])) return { ok: false };
      if (spec['readOnlyFiles'] !== undefined && !Array.isArray(spec['readOnlyFiles'])) {
        return { ok: false };
      }
      clonedProbes[key] = Object.freeze({
        executablePath: spec['executablePath'] as string,
        args: Object.freeze([...(spec['args'] as string[])]),
        ...(spec['readOnlyFiles'] !== undefined
          ? { readOnlyFiles: Object.freeze([...(spec['readOnlyFiles'] as string[])]) }
          : {}),
      });
    }

    const p2Probe = Object.prototype.hasOwnProperty.call(clonedProbes, P2_PROBE_REF)
      ? clonedProbes[P2_PROBE_REF]
      : undefined;
    if (
      !p2Probe ||
      !isValidAbsoluteSafePath(p2Probe.executablePath) ||
      p2Probe.args.length !== 2 ||
      !isValidAbsoluteSafePath(p2Probe.args[0]) ||
      p2Probe.args[1] !== '--mode=probe' ||
      !p2Probe.readOnlyFiles ||
      p2Probe.readOnlyFiles.length !== 1 ||
      p2Probe.readOnlyFiles[0] !== p2Probe.args[0]
    ) {
      return { ok: false };
    }

    const clonedBoundaries: Record<string, ApprovedSandboxBoundary> = {};
    for (const [key, entry] of Object.entries(rawRegistry.sandboxBoundaries)) {
      const snapped = snapshotBoundary(entry);
      if (snapped === null) return { ok: false };
      clonedBoundaries[key] = snapped;
    }

    const boundaryId = manifest.isolation.sandboxBoundary;
    const rawRegistryBoundary = Object.prototype.hasOwnProperty.call(
      rawRegistry.sandboxBoundaries,
      boundaryId,
    )
      ? (rawRegistry.sandboxBoundaries[boundaryId] ?? null)
      : null;
    const boundarySnapshot = Object.prototype.hasOwnProperty.call(clonedBoundaries, boundaryId)
      ? (clonedBoundaries[boundaryId] ?? null)
      : null;

    const registry: ApprovedProbeHandlerRegistry = Object.freeze({
      probes: Object.freeze(clonedProbes),
      executors: createImmutableReadonlySet(rawRegistry.executors),
      sandboxBoundaries: Object.freeze(clonedBoundaries),
    });

    const configSnapshot: P2TrustedPackConfig = Object.freeze({
      manifest,
      registry,
      fixture,
      pythonVersion: config.pythonVersion,
      pythonRuntimeDigest: config.pythonRuntimeDigest,
      gherkinDependencies,
    });

    if (!configPinsMatchManifest(configSnapshot)) {
      return { ok: false };
    }

    return {
      ok: true,
      extracted: {
        configSnapshot,
        rawRegistryBoundary,
        boundarySnapshot,
        pythonExecutablePath: p2Probe.executablePath,
        driverScriptPath: p2Probe.readOnlyFiles[0],
      },
    };
  } catch {
    return { ok: false };
  }
}

function sameDependencies(a: readonly P2GherkinDependencySpec[], b: unknown): boolean {
  if (!Array.isArray(b) || a.length !== b.length) return false;
  const sortDeps = (list: readonly P2GherkinDependencySpec[]) =>
    [...list].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  const left = sortDeps(a);
  const right = b.map((entry) => entry as Record<string, unknown>);
  right.sort((x, y) => {
    const xn = String(x['name'] ?? '');
    const yn = String(y['name'] ?? '');
    return xn < yn ? -1 : xn > yn ? 1 : 0;
  });
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (
      !l ||
      !r ||
      l.name !== r['name'] ||
      l.version !== r['version'] ||
      l.digest !== r['digest']
    ) {
      return false;
    }
  }
  return true;
}

function configPinsMatchManifest(config: P2TrustedPackConfig): boolean {
  try {
    validateP2ApprovedManifest(config.manifest);
  } catch {
    return false;
  }
  let canonicalFixture: PinnedP2SyntheticFixture;
  try {
    canonicalFixture = getP2SyntheticFixture(config.fixture.name);
  } catch {
    return false;
  }
  const inputs = config.manifest.inputs;
  return (
    verifyPinnedP2FixtureContent(canonicalFixture, config.fixture.gherkin) &&
    config.fixture.contentDigest === canonicalFixture.contentDigest &&
    inputs['fixtureName'] === config.fixture.name &&
    inputs['fixtureDigest'] === canonicalFixture.contentDigest &&
    inputs['pythonVersion'] === config.pythonVersion &&
    inputs['pythonRuntimeDigest'] === config.pythonRuntimeDigest &&
    sameDependencies(config.gherkinDependencies, inputs['gherkinDependencies'])
  );
}

function resolveOutsideCheckoutDir(
  dirPath: string,
  checkoutRoots?: readonly string[],
):
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: 'sandbox_denied' | 'fixture_unavailable' } {
  if (typeof dirPath !== 'string' || !isAbsolute(dirPath) || CONTROL_CHARS.test(dirPath)) {
    return { ok: false, reason: 'sandbox_denied' };
  }
  let canonicalDir: string;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: 'fixture_unavailable' };
    }
    canonicalDir = realpathSync(dirPath);
  } catch (err) {
    return {
      ok: false,
      reason: isPermissionError(err) ? 'sandbox_denied' : 'fixture_unavailable',
    };
  }

  for (const root of mergedCheckoutRoots(checkoutRoots)) {
    try {
      const canonicalRoot = realpathSync(root);
      if (isPathInside(canonicalRoot, canonicalDir)) {
        return { ok: false, reason: 'sandbox_denied' };
      }
    } catch {
      return { ok: false, reason: 'sandbox_denied' };
    }
  }
  return { ok: true, canonicalPath: canonicalDir };
}

function buildUnreadyProbeResult(
  meta: {
    readonly checkId: string;
    readonly profileVersion: string;
    readonly profileDigest: string;
    readonly inputsDigest: string;
    readonly requiredCapabilities: readonly string[];
  },
  outcome: 'unavailable' | 'unknown',
  reason: UnavailableVerificationReason | UnknownVerificationReason,
  now?: () => Date,
): ProfileProbeResult {
  return {
    status: 'unready',
    checkId: meta.checkId,
    profileVersion: meta.profileVersion,
    profileDigest: meta.profileDigest,
    inputsDigest: meta.inputsDigest,
    requiredCapabilities: [...meta.requiredCapabilities],
    probedAt: safeNowIso(now),
    outcome,
    reason,
    isFailClosed: true,
  };
}

function buildSafeUnreadyProbeResult(
  outcome: 'unavailable' | 'unknown',
  reason: UnavailableVerificationReason | UnknownVerificationReason,
  now?: () => Date,
): ProfileProbeResult {
  return buildUnreadyProbeResult(
    {
      checkId: P2_CHECK_ID,
      profileVersion: P2_PROFILE_VERSION,
      profileDigest: SAFE_FALLBACK_DIGEST,
      inputsDigest: SAFE_FALLBACK_DIGEST,
      requiredCapabilities: [],
    },
    outcome,
    reason,
    now,
  );
}

function validateP2DriverProbeReply(
  stdout: string,
):
  | { readonly kind: 'ok'; readonly canonicalStdout: string }
  | { readonly kind: 'contradictory' }
  | { readonly kind: 'untrusted' } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: 'untrusted' };
  }
  if (!isPlainRecord(parsed)) {
    return { kind: 'untrusted' };
  }
  const keys = Object.keys(parsed);
  const ready = parsed['ready'];
  if (typeof ready !== 'boolean') {
    return { kind: 'untrusted' };
  }
  if (ready) {
    if (keys.length === 1) {
      return { kind: 'untrusted' };
    }
    if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(parsed, 'evidenceDigest')) {
      return { kind: 'contradictory' };
    }
    const evidenceDigest = parsed['evidenceDigest'];
    if (typeof evidenceDigest !== 'string' || !SHA256_HEX_PATTERN.test(evidenceDigest)) {
      return { kind: 'untrusted' };
    }
    return { kind: 'ok', canonicalStdout: JSON.stringify({ ready: true, evidenceDigest }) };
  }

  if (
    keys.length !== 3 ||
    !Object.prototype.hasOwnProperty.call(parsed, 'outcome') ||
    !Object.prototype.hasOwnProperty.call(parsed, 'reason') ||
    parsed['outcome'] !== 'unavailable' ||
    !isUnavailableVerificationReason(parsed['reason'])
  ) {
    return { kind: 'contradictory' };
  }
  return {
    kind: 'ok',
    canonicalStdout: JSON.stringify({
      ready: false,
      outcome: 'unavailable',
      reason: parsed['reason'],
    }),
  };
}

function wrapBoundaryForP2Probe(boundary: ApprovedSandboxBoundary): ApprovedSandboxBoundary {
  const innerRunBounded = boundary.runBounded;
  return Object.freeze({
    ...boundary,
    supportsNetworkModes: Object.freeze([...boundary.supportsNetworkModes]),
    runBounded: async (spec: SandboxLaunchSpec): Promise<SandboxLaunchOutcome> => {
      const outcome = await innerRunBounded(spec);
      if (
        outcome.kind !== 'exited' ||
        !outcome.reaped ||
        outcome.timedOut ||
        outcome.outputTruncated ||
        outcome.exitCode !== 0 ||
        outcome.signal !== null
      ) {
        return outcome;
      }
      const checked = validateP2DriverProbeReply(outcome.stdout);
      if (checked.kind === 'ok') {
        return { ...outcome, stdout: checked.canonicalStdout };
      }
      if (checked.kind === 'contradictory') {
        return {
          ...outcome,
          stdout: JSON.stringify({
            ready: false,
            outcome: 'unknown',
            reason: 'contradictory_observation',
          }),
        };
      }
      return { ...outcome, stdout: '' };
    },
  });
}

interface PinnedFixtureHandle {
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
}

function openAndPinMaterializedFixture(
  filePath: string,
  fixture: PinnedP2SyntheticFixture,
):
  | { readonly kind: 'ok'; readonly handle: PinnedFixtureHandle }
  | { readonly kind: 'missing' }
  | { readonly kind: 'tampered' } {
  let entry;
  try {
    entry = lstatSync(filePath);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'tampered' };
  }
  if (entry.isSymbolicLink() || !entry.isFile() || !isReadOnlyRegularMode(entry.mode)) {
    return { kind: 'tampered' };
  }

  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'tampered' };
  }
  // Keep fd open until post-check and cleanup so the original inode cannot be recycled.
  let keepOpen = false;
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      !isReadOnlyRegularMode(opened.mode)
    ) {
      return { kind: 'tampered' };
    }
    const rawContent = readFileSync(fd, 'utf8');
    if (!verifyPinnedP2FixtureContent(fixture, rawContent)) {
      return { kind: 'tampered' };
    }
    keepOpen = true;
    return {
      kind: 'ok',
      handle: { fd, dev: opened.dev, ino: opened.ino, mode: opened.mode & 0o7777 },
    };
  } catch {
    return { kind: 'tampered' };
  } finally {
    if (!keepOpen) {
      closeSync(fd);
    }
  }
}

function verifyMaterializedFixtureAgainstPinned(
  filePath: string,
  fixture: PinnedP2SyntheticFixture,
  pinned: PinnedFixtureHandle,
): 'ok' | 'missing' | 'tampered' {
  let entry;
  try {
    entry = lstatSync(filePath);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? 'missing' : 'tampered';
  }
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.dev !== pinned.dev ||
    entry.ino !== pinned.ino ||
    (entry.mode & 0o7777) !== pinned.mode
  ) {
    return 'tampered';
  }

  let checkFd: number;
  try {
    checkFd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    return isErrno(err) && err.code === 'ENOENT' ? 'missing' : 'tampered';
  }
  try {
    const opened = fstatSync(checkFd);
    if (
      !opened.isFile() ||
      opened.dev !== pinned.dev ||
      opened.ino !== pinned.ino ||
      (opened.mode & 0o7777) !== pinned.mode
    ) {
      return 'tampered';
    }
    const rawContent = readFileSync(checkFd, 'utf8');
    return verifyPinnedP2FixtureContent(fixture, rawContent) ? 'ok' : 'tampered';
  } catch {
    return 'tampered';
  } finally {
    closeSync(checkFd);
  }
}

function failClosedUnknown(
  meta: ValidatedMeta,
  trusted: boolean,
  diagnosticCode?: 'scratch_cleanup_failed',
): P2SpecGuardCheckResult {
  const report = evaluateP2Execution({
    ...meta,
    observation: { trusted },
  });
  return diagnosticCode ? { report, diagnosticCode } : { report };
}

export function createP2TrustedPackConfig(params: {
  readonly fixtureName: P2FixtureName;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly pythonExecutablePath: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
  readonly driverScriptPath?: string;
}): P2TrustedPackConfig {
  const fixture = getP2SyntheticFixture(params.fixtureName);
  const frozenDeps = freezeDependencies(params.gherkinDependencies);
  const originalBoundary = params.boundary;
  const boundarySnapshot = snapshotBoundary(originalBoundary);
  if (boundarySnapshot === null) {
    throw new Error('boundary must be a valid ApprovedSandboxBoundary');
  }
  const manifest = createP2ApprovedManifest({
    checkId: params.checkId,
    profileVersion: params.profileVersion,
    pythonVersion: params.pythonVersion,
    pythonRuntimeDigest: params.pythonRuntimeDigest,
    gherkinDependencies: frozenDeps,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    sandboxBoundary: boundarySnapshot.id,
    requiredCapabilities: params.requiredCapabilities,
    resourceBounds: params.resourceBounds,
  });
  const registry = createP2ProbeRegistry({
    pythonExecutablePath: params.pythonExecutablePath,
    driverScriptPath: params.driverScriptPath,
    boundary: boundarySnapshot,
  });
  const probeSpec = registry.probes[P2_PROBE_REF];
  if (!probeSpec?.readOnlyFiles?.[0]) {
    throw new Error('P2 probe registry is missing pinned driverScriptPath');
  }

  const frozenRegistry: ApprovedProbeHandlerRegistry = Object.freeze({
    probes: Object.freeze({
      [P2_PROBE_REF]: Object.freeze({
        executablePath: probeSpec.executablePath,
        args: Object.freeze([...probeSpec.args]),
        readOnlyFiles: Object.freeze([...probeSpec.readOnlyFiles]),
      }),
    }),
    executors: createImmutableReadonlySet(registry.executors),
    sandboxBoundaries: Object.freeze({
      [boundarySnapshot.id]: boundarySnapshot,
    }),
  });

  const configSnapshot: P2TrustedPackConfig = Object.freeze({
    manifest: cloneManifestSnapshot(manifest),
    registry: frozenRegistry,
    fixture: Object.freeze({
      ...fixture,
      scenarioNames: Object.freeze([...fixture.scenarioNames]),
    }),
    pythonVersion: params.pythonVersion,
    pythonRuntimeDigest: params.pythonRuntimeDigest,
    gherkinDependencies: frozenDeps,
  });

  TRUSTED_CONFIG_BINDINGS.set(configSnapshot, {
    configSnapshot,
    originalBoundary,
    originalRunBounded: boundarySnapshot.runBounded,
    boundarySnapshot,
    pythonExecutablePath: probeSpec.executablePath,
    driverScriptPath: probeSpec.readOnlyFiles[0],
  });

  return configSnapshot;
}

export async function probeP2SpecGuardReadiness(
  config: P2TrustedPackConfig,
  options?: ProbeOptions,
): Promise<ProfileProbeResult> {
  const safeNow = options?.now;
  let bound: TrustedLaunchBinding | undefined;
  try {
    if (config && typeof config === 'object') {
      bound = TRUSTED_CONFIG_BINDINGS.get(config);
    }
  } catch {
    bound = undefined;
  }

  if (!bound) {
    const extracted = safelySnapshotAndExtractConfig(config);
    if (!extracted.ok) {
      return buildSafeUnreadyProbeResult('unknown', 'contradictory_observation', safeNow);
    }
    const extractedManifest = extracted.extracted.configSnapshot.manifest;
    const extractedBoundary = extracted.extracted.boundarySnapshot;
    if (
      !assertP2IsolationBoundary(extractedBoundary, extractedManifest).ok ||
      extractedBoundary === null
    ) {
      return buildUnreadyProbeResult(extractedManifest, 'unavailable', 'sandbox_denied', safeNow);
    }
    return buildUnreadyProbeResult(
      extractedManifest,
      'unknown',
      'contradictory_observation',
      safeNow,
    );
  }

  const trustedManifest = bound.configSnapshot.manifest;
  const trustedRegistryBase = bound.configSnapshot.registry;
  const trustedBoundary = bound.boundarySnapshot;

  let executorPresent = false;
  try {
    executorPresent =
      config.registry === trustedRegistryBase &&
      config.registry.executors === trustedRegistryBase.executors &&
      trustedRegistryBase.executors.has(trustedManifest.executorRef);
  } catch {
    executorPresent = false;
  }
  if (!executorPresent) {
    return buildUnreadyProbeResult(
      trustedManifest,
      'unknown',
      'contradictory_observation',
      safeNow,
    );
  }

  if (!assertP2IsolationBoundary(trustedBoundary, trustedManifest).ok || trustedBoundary === null) {
    return buildUnreadyProbeResult(trustedManifest, 'unavailable', 'sandbox_denied', safeNow);
  }

  const extraRoots = snapshotExtraRoots(options?.checkoutRoots);
  const scratchCandidate = options?.scratchBaseDir ?? tmpdir();
  const guardedScratch = resolveOutsideCheckoutDir(scratchCandidate, extraRoots);
  if (!guardedScratch.ok) {
    return buildUnreadyProbeResult(trustedManifest, 'unavailable', 'sandbox_denied', safeNow);
  }

  const wrappedBoundary = wrapBoundaryForP2Probe(trustedBoundary);
  const probeRegistry: ApprovedProbeHandlerRegistry = Object.freeze({
    probes: trustedRegistryBase.probes,
    executors: trustedRegistryBase.executors,
    sandboxBoundaries: Object.freeze({
      [trustedManifest.isolation.sandboxBoundary]: wrappedBoundary,
    }),
  });

  const probeResult = await probeVerificationProfile(trustedManifest, probeRegistry, {
    ...options,
    scratchBaseDir: guardedScratch.canonicalPath,
    checkoutRoots: mergedCheckoutRoots(extraRoots),
  });
  if (
    probeResult.status === 'ready' &&
    (probeResult.outcome !== 'pass' ||
      probeResult.reason !== 'verified_pass' ||
      probeResult.isFailClosed !== false)
  ) {
    return buildUnreadyProbeResult(
      trustedManifest,
      'unknown',
      'contradictory_observation',
      safeNow,
    );
  }
  return probeResult;
}

export async function runP2SpecGuardCheck(
  params: RunP2SpecGuardCheckParams,
): Promise<P2SpecGuardCheckResult> {
  const safeFallbackMeta = buildSafeFallbackMeta();
  let config: P2TrustedPackConfig;
  let suppliedBoundary: ApprovedSandboxBoundary;
  let suppliedPythonExecutablePath: string;
  let suppliedDriverScriptPath: string | undefined;
  let suppliedFixtureDir: string | undefined;
  let suppliedScratchBaseDir: string | undefined;
  let extraRoots: readonly string[];
  let suppliedCleanupScratch: ((dir: string) => void) | undefined;

  try {
    if (!params || typeof params !== 'object') {
      return failClosedUnknown(safeFallbackMeta, true);
    }
    config = params.config;
    suppliedBoundary = params.boundary;
    suppliedPythonExecutablePath = params.pythonExecutablePath;
    suppliedDriverScriptPath = params.driverScriptPath;
    suppliedFixtureDir = params.fixtureDir;
    suppliedScratchBaseDir = params.scratchBaseDir;
    extraRoots = snapshotExtraRoots(params.checkoutRoots);
    suppliedCleanupScratch = params.cleanupScratch;
  } catch {
    return failClosedUnknown(safeFallbackMeta, true);
  }

  let bound: TrustedLaunchBinding | undefined;
  try {
    if (config && typeof config === 'object') {
      bound = TRUSTED_CONFIG_BINDINGS.get(config);
    }
  } catch {
    bound = undefined;
  }

  if (!bound) {
    const extracted = safelySnapshotAndExtractConfig(config);
    if (!extracted.ok) {
      return failClosedUnknown(safeFallbackMeta, true);
    }
    const extractedMeta = buildMetaFromValidatedConfig(extracted.extracted.configSnapshot);
    const extractedBoundary = extracted.extracted.boundarySnapshot;
    if (
      !assertP2IsolationBoundary(extractedBoundary, extracted.extracted.configSnapshot.manifest)
        .ok ||
      extractedBoundary === null
    ) {
      return { report: classifyP2Unavailable({ ...extractedMeta, reason: 'sandbox_denied' }) };
    }
    return failClosedUnknown(extractedMeta, true);
  }

  const snapshot = bound.configSnapshot;
  const trustedBoundary = bound.boundarySnapshot;
  const trustedPythonExecutablePath = bound.pythonExecutablePath;
  const trustedDriverScriptPath = bound.driverScriptPath;
  const boundaryIdentityOk =
    (suppliedBoundary === bound.originalBoundary || suppliedBoundary === bound.boundarySnapshot) &&
    boundaryMatchesSnapshot(suppliedBoundary, bound.boundarySnapshot);

  const meta = buildMetaFromValidatedConfig(snapshot);

  let executorPresent = false;
  try {
    executorPresent =
      config.registry === snapshot.registry &&
      config.registry.executors === snapshot.registry.executors &&
      snapshot.registry.executors.has(snapshot.manifest.executorRef);
  } catch {
    executorPresent = false;
  }
  if (!executorPresent) {
    return failClosedUnknown(meta, true);
  }

  if (
    !assertP2IsolationBoundary(trustedBoundary, snapshot.manifest).ok ||
    trustedBoundary === null
  ) {
    return { report: classifyP2Unavailable({ ...meta, reason: 'sandbox_denied' }) };
  }
  if (!assertP2IsolationBoundary(suppliedBoundary, snapshot.manifest).ok) {
    return { report: classifyP2Unavailable({ ...meta, reason: 'sandbox_denied' }) };
  }

  // Reject substituted boundaries, mutated runBounded, or conflicting interpreter/driver overrides before launch.
  if (
    !boundaryIdentityOk ||
    suppliedPythonExecutablePath !== trustedPythonExecutablePath ||
    (suppliedDriverScriptPath !== undefined && suppliedDriverScriptPath !== trustedDriverScriptPath)
  ) {
    return failClosedUnknown(meta, true);
  }

  // Enforce canonical outside-checkout isolation BEFORE creating any dir or file.
  const guardedScratch = resolveOutsideCheckoutDir(suppliedScratchBaseDir ?? tmpdir(), extraRoots);
  if (!guardedScratch.ok) {
    return { report: classifyP2Unavailable({ ...meta, reason: 'sandbox_denied' }) };
  }

  let explicitFixtureDir: string | undefined;
  if (suppliedFixtureDir !== undefined) {
    const guardedFixtureDir = resolveOutsideCheckoutDir(suppliedFixtureDir, extraRoots);
    if (!guardedFixtureDir.ok) {
      return { report: classifyP2Unavailable({ ...meta, reason: guardedFixtureDir.reason }) };
    }
    explicitFixtureDir = guardedFixtureDir.canonicalPath;
  }

  let tempFixtureDir = '';
  let materializedFilePath = '';
  let pinnedFixture: PinnedFixtureHandle | undefined;
  let cleanupFailed = false;
  let result: P2SpecGuardCheckResult;

  try {
    let targetDir: string;
    if (explicitFixtureDir !== undefined) {
      targetDir = explicitFixtureDir;
    } else {
      tempFixtureDir = mkdtempSync(join(guardedScratch.canonicalPath, 'postbox-p2-fixture-'));
      chmodSync(tempFixtureDir, 0o700);
      targetDir = realpathSync(tempFixtureDir);
    }

    const materialized = materializeReadOnlyP2Fixture(targetDir, snapshot.fixture.name);
    materializedFilePath = materialized.filePath;

    const preLaunchIntegrity = openAndPinMaterializedFixture(
      materialized.filePath,
      snapshot.fixture,
    );
    if (preLaunchIntegrity.kind !== 'ok') {
      result =
        preLaunchIntegrity.kind === 'missing'
          ? { report: classifyP2Unavailable({ ...meta, reason: 'fixture_unavailable' }) }
          : failClosedUnknown(meta, true);
    } else {
      pinnedFixture = preLaunchIntegrity.handle;
      const runOutcome = await executeP2IsolatedSpecGuardRun({
        manifest: snapshot.manifest,
        boundary: trustedBoundary,
        fixturePath: materialized.filePath,
        pythonExecutablePath: trustedPythonExecutablePath,
        scratchBaseDir: guardedScratch.canonicalPath,
        checkoutRoots: mergedCheckoutRoots(extraRoots),
        driverScriptPath: trustedDriverScriptPath,
        cleanupScratch: suppliedCleanupScratch,
      });

      // Always verify regularity, read-only mode, pinned (dev, ino), digest, and presence
      // after every launch regardless of reported outcome or reason.
      const postIntegrity = verifyMaterializedFixtureAgainstPinned(
        materialized.filePath,
        snapshot.fixture,
        pinnedFixture,
      );
      if (postIntegrity !== 'ok') {
        result = failClosedUnknown(meta, true, runOutcome.diagnosticCode);
      } else if (runOutcome.kind === 'unavailable') {
        result = {
          report: classifyP2Unavailable({ ...meta, reason: runOutcome.reason }),
          ...(runOutcome.diagnosticCode ? { diagnosticCode: runOutcome.diagnosticCode } : {}),
        };
      } else if (runOutcome.kind === 'unknown') {
        result = failClosedUnknown(
          meta,
          runOutcome.reason !== 'untrusted_observation',
          runOutcome.diagnosticCode,
        );
      } else {
        const report = evaluateP2Execution({
          ...meta,
          observation: runOutcome.observation,
        });
        result = runOutcome.diagnosticCode
          ? { report, diagnosticCode: runOutcome.diagnosticCode }
          : { report };
      }
    }
  } catch (err) {
    const reason: UnavailableVerificationReason = isPermissionError(err)
      ? 'sandbox_denied'
      : 'fixture_unavailable';
    result = { report: classifyP2Unavailable({ ...meta, reason }) };
  } finally {
    try {
      if (materializedFilePath !== '' && pinnedFixture !== undefined) {
        try {
          const entry = lstatSync(materializedFilePath);
          const matchesOwnedFile =
            !entry.isSymbolicLink() &&
            entry.isFile() &&
            entry.dev === pinnedFixture.dev &&
            entry.ino === pinnedFixture.ino;
          if (matchesOwnedFile) {
            if (tempFixtureDir === '') {
              unlinkSync(materializedFilePath);
            } else {
              chmodSync(materializedFilePath, 0o600);
            }
          }
        } catch (cleanupErr) {
          if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
            cleanupFailed = true;
          }
        }
      }
      if (tempFixtureDir !== '') {
        try {
          rmSync(tempFixtureDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
            cleanupFailed = true;
          }
        }
      }
    } finally {
      if (pinnedFixture !== undefined) {
        try {
          closeSync(pinnedFixture.fd);
        } catch {
          cleanupFailed = true;
        }
      }
    }
  }

  if (cleanupFailed) {
    if (result.report.classification.isRetainedProductFailure) {
      return {
        ...result,
        diagnosticCode: 'scratch_cleanup_failed',
      };
    }
    return failClosedUnknown(meta, true, 'scratch_cleanup_failed');
  }

  return result;
}
