import { createHash, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  probeVerificationProfile,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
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
  classifyP4Unavailable,
  evaluateP4Execution,
  type P4EvidenceReport,
  type P4ExpectedPins,
} from './p4-evidence';
import { getP4SyntheticFixture, materializeReadOnlyP4Fixture } from './p4-fixtures';
import {
  P4_CHECK_ID,
  P4_EXECUTOR_REF,
  P4_PROBE_REF,
  P4_PROFILE_VERSION,
  assertAndroidSpecialistBoundary,
  createP4ProbeRegistry,
  validateP4ManifestBindings,
  type P4ValidatedManifestBindings,
} from './p4-manifest';
import { executeP4IsolatedAndroidRun, type P4DiagnosticCode, type P4RunOutcome } from './p4-runner';

export interface P4TrustedPackConfig {
  readonly manifest: ApprovedProfileManifest;
  readonly boundary: ApprovedSandboxBoundary;
  readonly emulatorExecutableInSandbox: string;
  readonly adbExecutableInSandbox: string;
  readonly avdImageInSandbox: string;
  readonly libraryDirInSandbox?: string;
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly probeFixturePath?: string;
  readonly probeRef?: string;
  readonly executorRef?: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly cleanupScratch?: (dir: string) => void;
  readonly ttlMs?: number;
  readonly now?: () => Date;
}

export interface P4PackCheckResult {
  readonly report: P4EvidenceReport;
  readonly runOutcome: P4RunOutcome;
  readonly diagnosticCode?: P4DiagnosticCode;
}

interface TrustedP4LaunchBinding {
  readonly manifest: ApprovedProfileManifest;
  readonly bindings: P4ValidatedManifestBindings;
  readonly boundary: ApprovedSandboxBoundary;
  readonly emulatorExecutableInSandbox: string;
  readonly adbExecutableInSandbox: string;
  readonly avdImageInSandbox: string;
  readonly libraryDirInSandbox?: string;
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly probeRef: string;
  readonly executorRef: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots: readonly string[];
  readonly cleanupScratch: (dir: string) => void;
  readonly ttlMs?: number;
  readonly now: () => Date;
}

interface FixturePinHandle {
  readonly fixtureDir: string;
  readonly filePath: string;
  readonly fd: number;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly mode: number;
  readonly expectedDigest: string;
  readonly expectedSize: number;
}

type FixtureSetupResult =
  | { readonly ok: true; readonly pin: FixturePinHandle }
  | { readonly ok: false; readonly cleanupFailed: boolean };

interface FixtureIntegrityResult {
  readonly intact: boolean;
  readonly closeFailed: boolean;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const READ_ONLY_FIXTURE_MODE = 0o444;
const MAX_FIXTURE_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;
const SAFE_FALLBACK_DIGEST = '0'.repeat(64);
const SAFE_FALLBACK_VERSION = 'invalid';
const SAFE_FALLBACK_FIXTURE_NAME = 'known_ready' as const;
const SAFE_FALLBACK_FIXTURE_DIGEST = getP4SyntheticFixture(
  SAFE_FALLBACK_FIXTURE_NAME,
).contentDigest;

const TRUSTED_P4_CONFIG_BINDINGS = new WeakMap<P4TrustedPackConfig, TrustedP4LaunchBinding>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && isAbsolute(value) && !CONTROL_CHARS.test(value)
  );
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

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function safeNowIso(now?: () => Date): string {
  try {
    return (typeof now === 'function' ? now() : new Date()).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function deepFreezeClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => deepFreezeClone(entry))) as unknown as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = deepFreezeClone(entry);
      }
    }
    return Object.freeze(out) as unknown as T;
  }
  return value;
}

function snapshotBoundary(
  boundary: ApprovedSandboxBoundary | null | undefined,
): ApprovedSandboxBoundary | undefined {
  if (!boundary || typeof boundary !== 'object') {
    return undefined;
  }
  const runBounded =
    typeof boundary.runBounded === 'function' ? boundary.runBounded.bind(boundary) : undefined;
  return Object.freeze({
    id: boundary.id,
    supportsNetworkModes: Array.isArray(boundary.supportsNetworkModes)
      ? Object.freeze([...boundary.supportsNetworkModes])
      : Object.freeze([]),
    enforcesReadOnlyInput: boundary.enforcesReadOnlyInput,
    enforcesDisposableScratchOutsideCheckout: boundary.enforcesDisposableScratchOutsideCheckout,
    enforcesNoGitMetadata: boundary.enforcesNoGitMetadata,
    enforcesNoHostCredentials: boundary.enforcesNoHostCredentials,
    maxMemoryMb: boundary.maxMemoryMb,
    maxCpus: boundary.maxCpus,
    maxPidsLimit: boundary.maxPidsLimit,
    maxOutputBytes: boundary.maxOutputBytes,
    runBounded: runBounded as ApprovedSandboxBoundary['runBounded'],
  });
}

function snapshotResourceBounds(bounds: unknown): ProfileResourceBounds | null {
  if (!isPlainRecord(bounds)) {
    return null;
  }
  return Object.freeze({
    timeoutMs: bounds['timeoutMs'] as number,
    memoryMb: bounds['memoryMb'] as number,
    cpus: bounds['cpus'] as number,
    pidsLimit: bounds['pidsLimit'] as number,
    maxOutputBytes: bounds['maxOutputBytes'] as number,
  });
}

function snapshotManifest(manifest: unknown): ApprovedProfileManifest | null {
  if (!isPlainRecord(manifest)) {
    return null;
  }
  const resourceBounds = snapshotResourceBounds(manifest['resourceBounds']);
  if (!resourceBounds) {
    return null;
  }
  const rawInputs = manifest['inputs'];
  const rawIsolation = manifest['isolation'];
  const rawExpectedEvidence = manifest['expectedEvidence'];
  if (!isPlainRecord(rawInputs) || !isPlainRecord(rawIsolation)) {
    return null;
  }
  return Object.freeze({
    checkId: manifest['checkId'] as string,
    profileVersion: manifest['profileVersion'] as string,
    inputs: deepFreezeClone(rawInputs) as unknown as ApprovedProfileManifest['inputs'],
    inputsDigest: manifest['inputsDigest'] as string,
    requiredCapabilities: Array.isArray(manifest['requiredCapabilities'])
      ? Object.freeze([...(manifest['requiredCapabilities'] as readonly string[])])
      : Object.freeze([]),
    resourceBounds,
    isolation: deepFreezeClone(rawIsolation) as unknown as ApprovedProfileManifest['isolation'],
    expectedEvidence: Array.isArray(rawExpectedEvidence)
      ? (deepFreezeClone(
          rawExpectedEvidence,
        ) as unknown as ApprovedProfileManifest['expectedEvidence'])
      : Object.freeze([]),
    probeRef: manifest['probeRef'] as string,
    executorRef: manifest['executorRef'] as string,
    profileDigest: manifest['profileDigest'] as string,
  });
}

function safelyLookupBinding(config: unknown): TrustedP4LaunchBinding | undefined {
  try {
    if (config && typeof config === 'object') {
      return TRUSTED_P4_CONFIG_BINDINGS.get(config as P4TrustedPackConfig);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safelyInspectUnboundConfig(config: unknown): {
  readonly bindings: P4ValidatedManifestBindings | null;
  readonly boundary: ApprovedSandboxBoundary | undefined;
  readonly now: (() => Date) | undefined;
} {
  try {
    if (!config || typeof config !== 'object') {
      return { bindings: null, boundary: undefined, now: undefined };
    }
    const raw = config as Record<string, unknown>;
    const now = typeof raw['now'] === 'function' ? (raw['now'] as () => Date) : undefined;
    const boundary = snapshotBoundary(raw['boundary'] as ApprovedSandboxBoundary | undefined);
    const manifest = snapshotManifest(raw['manifest']);
    if (!manifest) {
      return { bindings: null, boundary, now };
    }
    const bindings = validateP4ManifestBindings(manifest);
    return { bindings, boundary, now };
  } catch {
    return { bindings: null, boundary: undefined, now: undefined };
  }
}

function resolveOutsideCheckoutScratchBase(
  scratchBaseDir: string | undefined,
  checkoutRoots: readonly string[],
): string | null {
  let canonicalScratchBase: string;
  try {
    canonicalScratchBase = realpathSync(scratchBaseDir ?? tmpdir());
  } catch {
    return null;
  }
  for (const root of checkoutRoots) {
    try {
      const canonicalRoot = realpathSync(root);
      if (isPathInside(canonicalRoot, canonicalScratchBase)) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return canonicalScratchBase;
}

function computeFdDigestBounded(
  fd: number,
  maxBytes: number,
):
  | {
      readonly ok: true;
      readonly digest: string;
      readonly size: number;
    }
  | { readonly ok: false } {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let position = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, READ_CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      if (position > maxBytes) {
        return { ok: false };
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return { ok: true, digest: hash.digest('hex'), size: position };
  } catch {
    return { ok: false };
  }
}

function hasMaterializedFixtureArtifact(
  fixtureDir: string,
  fixtureName: P4ExpectedPins['fixtureName'],
): boolean {
  try {
    const targetPath = join(fixtureDir, getP4SyntheticFixture(fixtureName).fileName);
    lstatSync(targetPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
  }
}

function setupPinnedFixture(
  canonicalScratchBase: string,
  fixtureName: P4ExpectedPins['fixtureName'],
  expectedDigest: string,
  cleanupScratch: (dir: string) => void,
): FixtureSetupResult {
  let fixtureDir = '';
  let fd: number | undefined;
  let keep = false;
  let cleanupFailed = false;
  let materializing = false;
  let result: FixtureSetupResult = { ok: false, cleanupFailed: false };
  try {
    fixtureDir = mkdtempSync(join(canonicalScratchBase, 'postbox-p4-fixture-'));
    chmodSync(fixtureDir, 0o700);
    materializing = true;
    const { filePath, fixture } = materializeReadOnlyP4Fixture(fixtureDir, fixtureName);
    materializing = false;
    if (digestsEqual(fixture.contentDigest, expectedDigest)) {
      const canonicalFilePath = realpathSync(filePath);
      const pathStat = lstatSync(filePath);
      if (
        canonicalFilePath === filePath &&
        dirname(canonicalFilePath) === fixtureDir &&
        !pathStat.isSymbolicLink() &&
        pathStat.isFile() &&
        isReadOnlyRegularMode(pathStat.mode)
      ) {
        fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const fdStat = fstatSync(fd);
        if (
          fdStat.isFile() &&
          isReadOnlyRegularMode(fdStat.mode) &&
          fdStat.dev === pathStat.dev &&
          fdStat.ino === pathStat.ino &&
          fdStat.size > 0 &&
          fdStat.size <= MAX_FIXTURE_BYTES
        ) {
          const digestRes = computeFdDigestBounded(fd, MAX_FIXTURE_BYTES);
          if (
            digestRes.ok &&
            digestRes.size === fdStat.size &&
            digestsEqual(digestRes.digest, expectedDigest)
          ) {
            keep = true;
            result = {
              ok: true,
              pin: {
                fixtureDir,
                filePath,
                fd,
                dev: fdStat.dev,
                ino: fdStat.ino,
                mode: fdStat.mode & 0o7777,
                expectedDigest,
                expectedSize: fdStat.size,
              },
            };
          }
        }
      }
    }
  } catch (err) {
    if (
      materializing &&
      (err instanceof AggregateError ||
        (fixtureDir !== '' && hasMaterializedFixtureArtifact(fixtureDir, fixtureName)))
    ) {
      cleanupFailed = true;
    }
    result = { ok: false, cleanupFailed };
  } finally {
    if (!keep) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          cleanupFailed = true;
        }
      }
      if (fixtureDir !== '') {
        try {
          cleanupScratch(fixtureDir);
        } catch {
          cleanupFailed = true;
        }
      }
    }
  }
  if (!keep && cleanupFailed) {
    return { ok: false, cleanupFailed: true };
  }
  return result;
}

function verifyPinnedFixtureIntegrity(pin: FixturePinHandle): FixtureIntegrityResult {
  let checkFd: number | undefined;
  let intact = false;
  let closeFailed = false;
  try {
    const fdStat = fstatSync(pin.fd);
    if (
      !fdStat.isFile() ||
      !isReadOnlyRegularMode(fdStat.mode) ||
      (fdStat.mode & 0o7777) !== pin.mode ||
      fdStat.dev !== pin.dev ||
      fdStat.ino !== pin.ino ||
      fdStat.size !== pin.expectedSize
    ) {
      intact = false;
    } else {
      const fdDigest = computeFdDigestBounded(pin.fd, MAX_FIXTURE_BYTES);
      const pathStat = lstatSync(pin.filePath);
      const canonicalPath = realpathSync(pin.filePath);
      if (
        !fdDigest.ok ||
        fdDigest.size !== pin.expectedSize ||
        !digestsEqual(fdDigest.digest, pin.expectedDigest) ||
        pathStat.isSymbolicLink() ||
        !pathStat.isFile() ||
        !isReadOnlyRegularMode(pathStat.mode) ||
        (pathStat.mode & 0o7777) !== pin.mode ||
        pathStat.dev !== pin.dev ||
        pathStat.ino !== pin.ino ||
        pathStat.size !== pin.expectedSize ||
        canonicalPath !== pin.filePath ||
        dirname(canonicalPath) !== pin.fixtureDir
      ) {
        intact = false;
      } else {
        checkFd = openSync(pin.filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const checkStat = fstatSync(checkFd);
        const checkDigest = computeFdDigestBounded(checkFd, MAX_FIXTURE_BYTES);
        intact =
          checkStat.isFile() &&
          isReadOnlyRegularMode(checkStat.mode) &&
          (checkStat.mode & 0o7777) === pin.mode &&
          checkStat.dev === pin.dev &&
          checkStat.ino === pin.ino &&
          checkStat.size === pin.expectedSize &&
          checkDigest.ok &&
          checkDigest.size === pin.expectedSize &&
          digestsEqual(checkDigest.digest, pin.expectedDigest);
      }
    }
  } catch {
    intact = false;
  } finally {
    if (checkFd !== undefined) {
      try {
        closeSync(checkFd);
      } catch {
        closeFailed = true;
      }
    }
  }
  return { intact, closeFailed };
}

function releasePinnedFixture(
  pin: FixturePinHandle,
  cleanupScratch: (dir: string) => void,
): boolean {
  let failed = false;
  try {
    closeSync(pin.fd);
  } catch {
    failed = true;
  }
  try {
    cleanupScratch(pin.fixtureDir);
  } catch {
    failed = true;
  }
  return !failed;
}

function validateP4DriverProbeReply(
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

function wrapBoundaryForP4Probe(boundary: ApprovedSandboxBoundary): ApprovedSandboxBoundary {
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
      const checked = validateP4DriverProbeReply(outcome.stdout);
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

function buildSanitizedObservation(report: P4EvidenceReport): Record<string, unknown> {
  return Object.freeze({
    trusted: true,
    emulatorVersion: report.emulatorVersion,
    emulatorDigest: report.emulatorDigest,
    avdImageDigest: report.avdImageDigest,
    requiredLibraries: Object.freeze(
      report.requiredLibraries.map((lib) =>
        Object.freeze({ name: lib.name, version: lib.version, digest: lib.digest }),
      ),
    ),
    fixtureName: report.fixtureName,
    fixtureDigest: report.fixtureDigest,
    emulatorBooted: true,
    bootElapsedMs: report.bootElapsedMs,
    scopedPrivateAdb: true,
    hostAdbAccessed: false,
    physicalOrSharedDeviceAttached: false,
    observedDeviceSerial: report.observedDeviceSerial,
    observedDeviceCount: report.observedDeviceCount,
    fixtureReady: true,
    assertions: Object.freeze(
      report.assertions.map((entry) =>
        Object.freeze({
          assertionId: entry.assertionId,
          passed: entry.passed,
          expected: entry.expected,
          actual: entry.actual,
        }),
      ),
    ),
  });
}

function buildUnreadyProbeResult(
  manifest: ApprovedProfileManifest,
  probedAt: string,
  outcome: 'unavailable' | 'unknown',
  reason: UnavailableVerificationReason | UnknownVerificationReason,
  diagnosticCode?: 'scratch_cleanup_failed',
): ProfileProbeResult {
  return {
    status: 'unready',
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    requiredCapabilities: [...manifest.requiredCapabilities],
    probedAt,
    outcome,
    reason,
    ...(diagnosticCode ? { diagnosticCode } : {}),
    isFailClosed: true,
  };
}

function buildSafeFallbackProbeResult(
  probedAt: string,
  outcome: 'unavailable' | 'unknown',
  reason: UnavailableVerificationReason | UnknownVerificationReason,
  diagnosticCode?: 'scratch_cleanup_failed',
): ProfileProbeResult {
  return {
    status: 'unready',
    checkId: P4_CHECK_ID,
    profileVersion: P4_PROFILE_VERSION,
    profileDigest: SAFE_FALLBACK_DIGEST,
    inputsDigest: SAFE_FALLBACK_DIGEST,
    requiredCapabilities: [],
    probedAt,
    outcome,
    reason,
    ...(diagnosticCode ? { diagnosticCode } : {}),
    isFailClosed: true,
  };
}

function buildUnknownReport(
  bindings: P4ValidatedManifestBindings,
  reason: UnknownVerificationReason,
): P4EvidenceReport {
  return evaluateP4Execution({
    checkId: bindings.manifest.checkId,
    profileVersion: bindings.manifest.profileVersion,
    profileDigest: bindings.manifest.profileDigest,
    inputsDigest: bindings.manifest.inputsDigest,
    expectedPins: bindings.pins,
    observation:
      reason === 'untrusted_observation'
        ? { trusted: false }
        : { trusted: true, contradictory: true },
  });
}

function buildSafeFallbackInvalidManifestReport(): P4EvidenceReport {
  return evaluateP4Execution({
    checkId: P4_CHECK_ID,
    profileVersion: P4_PROFILE_VERSION,
    profileDigest: SAFE_FALLBACK_DIGEST,
    inputsDigest: SAFE_FALLBACK_DIGEST,
    expectedPins: {
      emulatorVersion: SAFE_FALLBACK_VERSION,
      emulatorDigest: SAFE_FALLBACK_DIGEST,
      avdImageDigest: SAFE_FALLBACK_DIGEST,
      requiredLibraries: [],
      fixtureName: SAFE_FALLBACK_FIXTURE_NAME,
      fixtureDigest: SAFE_FALLBACK_FIXTURE_DIGEST,
    },
    observation: { trusted: true, contradictory: true },
  });
}

export function createP4TrustedPackConfig(config: P4TrustedPackConfig): P4TrustedPackConfig {
  const manifestSnapshot = snapshotManifest(config?.manifest);
  if (!manifestSnapshot) {
    throw new Error('manifest must be a valid ApprovedProfileManifest');
  }
  const bindings = validateP4ManifestBindings(manifestSnapshot);
  if (
    !isSafeAbsolutePath(config.emulatorExecutableInSandbox) ||
    !isSafeAbsolutePath(config.adbExecutableInSandbox) ||
    !isSafeAbsolutePath(config.avdImageInSandbox)
  ) {
    throw new Error('P4 sandbox executable and AVD image paths must be valid absolute paths');
  }
  if (config.libraryDirInSandbox !== undefined && !isSafeAbsolutePath(config.libraryDirInSandbox)) {
    throw new Error('libraryDirInSandbox must be a valid absolute path');
  }
  if (config.nodeExecutablePath !== undefined && !isSafeAbsolutePath(config.nodeExecutablePath)) {
    throw new Error('nodeExecutablePath must be a valid absolute path');
  }
  if (config.driverScriptPath !== undefined && !isSafeAbsolutePath(config.driverScriptPath)) {
    throw new Error('driverScriptPath must be a valid absolute path');
  }
  if (config.probeFixturePath !== undefined && !isSafeAbsolutePath(config.probeFixturePath)) {
    throw new Error('probeFixturePath must be a valid absolute path');
  }
  if (config.probeRef !== undefined && config.probeRef !== P4_PROBE_REF) {
    throw new Error('probeRef must match P4_PROBE_REF');
  }
  if (config.executorRef !== undefined && config.executorRef !== P4_EXECUTOR_REF) {
    throw new Error('executorRef must match P4_EXECUTOR_REF');
  }
  const boundarySnapshot = snapshotBoundary(config.boundary);
  if (!boundarySnapshot || typeof boundarySnapshot.runBounded !== 'function') {
    throw new Error('boundary must be a valid ApprovedSandboxBoundary');
  }

  const extraRoots = Array.isArray(config.checkoutRoots)
    ? config.checkoutRoots.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const checkoutRoots = Object.freeze([...defaultCheckoutRoots(), ...extraRoots]);
  const cleanupScratch =
    typeof config.cleanupScratch === 'function'
      ? config.cleanupScratch
      : (dir: string) => rmSync(dir, { recursive: true, force: true });
  const now = typeof config.now === 'function' ? config.now : () => new Date();
  const probeRef = config.probeRef ?? P4_PROBE_REF;
  const executorRef = config.executorRef ?? P4_EXECUTOR_REF;

  const exposedManifest = deepFreezeClone(bindings.manifest);
  const internalManifest = deepFreezeClone(bindings.manifest);
  const internalBindings: P4ValidatedManifestBindings = Object.freeze({
    ...bindings,
    manifest: internalManifest,
    pins: deepFreezeClone(bindings.pins),
  });

  const frozenConfig: P4TrustedPackConfig = Object.freeze({
    manifest: exposedManifest,
    boundary: boundarySnapshot,
    emulatorExecutableInSandbox: config.emulatorExecutableInSandbox,
    adbExecutableInSandbox: config.adbExecutableInSandbox,
    avdImageInSandbox: config.avdImageInSandbox,
    ...(config.libraryDirInSandbox !== undefined
      ? { libraryDirInSandbox: config.libraryDirInSandbox }
      : {}),
    ...(config.nodeExecutablePath !== undefined
      ? { nodeExecutablePath: config.nodeExecutablePath }
      : {}),
    ...(config.driverScriptPath !== undefined ? { driverScriptPath: config.driverScriptPath } : {}),
    ...(config.probeFixturePath !== undefined ? { probeFixturePath: config.probeFixturePath } : {}),
    ...(config.probeRef !== undefined ? { probeRef: config.probeRef } : {}),
    ...(config.executorRef !== undefined ? { executorRef: config.executorRef } : {}),
    ...(config.scratchBaseDir !== undefined ? { scratchBaseDir: config.scratchBaseDir } : {}),
    checkoutRoots: Object.freeze([...extraRoots]),
    ...(config.cleanupScratch !== undefined ? { cleanupScratch: config.cleanupScratch } : {}),
    ...(config.ttlMs !== undefined ? { ttlMs: config.ttlMs } : {}),
    ...(config.now !== undefined ? { now: config.now } : {}),
  });

  TRUSTED_P4_CONFIG_BINDINGS.set(frozenConfig, {
    manifest: internalManifest,
    bindings: internalBindings,
    boundary: boundarySnapshot,
    emulatorExecutableInSandbox: config.emulatorExecutableInSandbox,
    adbExecutableInSandbox: config.adbExecutableInSandbox,
    avdImageInSandbox: config.avdImageInSandbox,
    ...(config.libraryDirInSandbox !== undefined
      ? { libraryDirInSandbox: config.libraryDirInSandbox }
      : {}),
    ...(config.nodeExecutablePath !== undefined
      ? { nodeExecutablePath: config.nodeExecutablePath }
      : {}),
    ...(config.driverScriptPath !== undefined ? { driverScriptPath: config.driverScriptPath } : {}),
    probeRef,
    executorRef,
    ...(config.scratchBaseDir !== undefined ? { scratchBaseDir: config.scratchBaseDir } : {}),
    checkoutRoots,
    cleanupScratch,
    ...(config.ttlMs !== undefined ? { ttlMs: config.ttlMs } : {}),
    now,
  });

  return frozenConfig;
}

export async function probeP4AndroidReadiness(
  config: P4TrustedPackConfig,
): Promise<ProfileProbeResult> {
  const bound = safelyLookupBinding(config);
  if (!bound) {
    const inspected = safelyInspectUnboundConfig(config);
    const probedAt = safeNowIso(inspected.now);
    if (!inspected.bindings) {
      return buildSafeFallbackProbeResult(probedAt, 'unknown', 'contradictory_observation');
    }
    const compat = assertAndroidSpecialistBoundary(inspected.boundary, inspected.bindings.manifest);
    if (!compat.compatible || !inspected.boundary) {
      return buildUnreadyProbeResult(
        inspected.bindings.manifest,
        probedAt,
        'unavailable',
        'sandbox_denied',
      );
    }
    return buildUnreadyProbeResult(
      inspected.bindings.manifest,
      probedAt,
      'unknown',
      'contradictory_observation',
    );
  }

  const probedAt = safeNowIso(bound.now);
  const { bindings } = bound;
  if (bindings.pins.fixtureName !== 'known_ready') {
    return buildUnreadyProbeResult(
      bindings.manifest,
      probedAt,
      'unknown',
      'contradictory_observation',
    );
  }
  if (
    bound.probeRef !== bindings.manifest.probeRef ||
    bound.executorRef !== bindings.manifest.executorRef
  ) {
    return buildUnreadyProbeResult(
      bindings.manifest,
      probedAt,
      'unknown',
      'contradictory_observation',
    );
  }

  const compat = assertAndroidSpecialistBoundary(bound.boundary, bindings.manifest);
  if (!compat.compatible) {
    return buildUnreadyProbeResult(bindings.manifest, probedAt, 'unavailable', 'sandbox_denied');
  }

  const canonicalScratchBase = resolveOutsideCheckoutScratchBase(
    bound.scratchBaseDir,
    bound.checkoutRoots,
  );
  if (canonicalScratchBase === null) {
    return buildUnreadyProbeResult(bindings.manifest, probedAt, 'unavailable', 'sandbox_denied');
  }

  const fixtureSetup = setupPinnedFixture(
    canonicalScratchBase,
    'known_ready',
    bindings.pins.fixtureDigest,
    bound.cleanupScratch,
  );
  if (!fixtureSetup.ok) {
    return fixtureSetup.cleanupFailed
      ? buildUnreadyProbeResult(
          bindings.manifest,
          probedAt,
          'unknown',
          'contradictory_observation',
          'scratch_cleanup_failed',
        )
      : buildUnreadyProbeResult(bindings.manifest, probedAt, 'unavailable', 'fixture_unavailable');
  }
  const pinnedFixture = fixtureSetup.pin;

  let result: ProfileProbeResult;
  let integrity: FixtureIntegrityResult = { intact: true, closeFailed: false };
  let cleanupOk = true;
  try {
    const wrappedBoundary = wrapBoundaryForP4Probe(bound.boundary);
    const registry = createP4ProbeRegistry({
      ...(bound.nodeExecutablePath !== undefined
        ? { nodeExecutablePath: bound.nodeExecutablePath }
        : {}),
      ...(bound.driverScriptPath !== undefined ? { driverScriptPath: bound.driverScriptPath } : {}),
      emulatorExecutableInSandbox: bound.emulatorExecutableInSandbox,
      adbExecutableInSandbox: bound.adbExecutableInSandbox,
      avdImageInSandbox: bound.avdImageInSandbox,
      probeFixturePath: pinnedFixture.filePath,
      ...(bound.libraryDirInSandbox !== undefined
        ? { libraryDirInSandbox: bound.libraryDirInSandbox }
        : {}),
      boundary: wrappedBoundary,
      probeRef: bound.probeRef,
      executorRef: bound.executorRef,
    });

    result = await probeVerificationProfile(bindings.manifest, registry, {
      scratchBaseDir: canonicalScratchBase,
      checkoutRoots: bound.checkoutRoots,
      cleanupScratch: bound.cleanupScratch,
      ...(bound.ttlMs !== undefined ? { ttlMs: bound.ttlMs } : {}),
      now: bound.now,
    });

    integrity = verifyPinnedFixtureIntegrity(pinnedFixture);
    if (!integrity.intact) {
      result = buildUnreadyProbeResult(
        bindings.manifest,
        probedAt,
        'unknown',
        'contradictory_observation',
      );
    } else if (
      result.status === 'ready' &&
      (result.outcome !== 'pass' ||
        result.reason !== 'verified_pass' ||
        result.isFailClosed !== false)
    ) {
      result = buildUnreadyProbeResult(
        bindings.manifest,
        probedAt,
        'unknown',
        'contradictory_observation',
      );
    }
  } catch {
    result = buildUnreadyProbeResult(
      bindings.manifest,
      probedAt,
      'unknown',
      'contradictory_observation',
    );
  } finally {
    cleanupOk = releasePinnedFixture(pinnedFixture, bound.cleanupScratch);
  }

  if (integrity.closeFailed || !cleanupOk || result.diagnosticCode === 'scratch_cleanup_failed') {
    return buildUnreadyProbeResult(
      bindings.manifest,
      probedAt,
      'unknown',
      'contradictory_observation',
      'scratch_cleanup_failed',
    );
  }
  return result;
}

export async function runP4AndroidSpecialistCheck(
  config: P4TrustedPackConfig,
): Promise<P4PackCheckResult> {
  const bound = safelyLookupBinding(config);
  if (!bound) {
    const inspected = safelyInspectUnboundConfig(config);
    if (!inspected.bindings) {
      return {
        report: buildSafeFallbackInvalidManifestReport(),
        runOutcome: { kind: 'unknown', reason: 'contradictory_observation' },
      };
    }
    const compat = assertAndroidSpecialistBoundary(inspected.boundary, inspected.bindings.manifest);
    if (!compat.compatible || !inspected.boundary) {
      return {
        report: classifyP4Unavailable({
          checkId: inspected.bindings.manifest.checkId,
          profileVersion: inspected.bindings.manifest.profileVersion,
          profileDigest: inspected.bindings.manifest.profileDigest,
          inputsDigest: inspected.bindings.manifest.inputsDigest,
          expectedPins: inspected.bindings.pins,
          reason: 'sandbox_denied',
        }),
        runOutcome: { kind: 'unavailable', reason: 'sandbox_denied' },
      };
    }
    return {
      report: buildUnknownReport(inspected.bindings, 'contradictory_observation'),
      runOutcome: { kind: 'unknown', reason: 'contradictory_observation' },
    };
  }

  const { bindings } = bound;
  if (
    bound.probeRef !== bindings.manifest.probeRef ||
    bound.executorRef !== bindings.manifest.executorRef
  ) {
    return {
      report: buildUnknownReport(bindings, 'contradictory_observation'),
      runOutcome: { kind: 'unknown', reason: 'contradictory_observation' },
    };
  }

  const compat = assertAndroidSpecialistBoundary(bound.boundary, bindings.manifest);
  if (!compat.compatible) {
    return {
      report: classifyP4Unavailable({
        checkId: bindings.manifest.checkId,
        profileVersion: bindings.manifest.profileVersion,
        profileDigest: bindings.manifest.profileDigest,
        inputsDigest: bindings.manifest.inputsDigest,
        expectedPins: bindings.pins,
        reason: 'sandbox_denied',
      }),
      runOutcome: { kind: 'unavailable', reason: 'sandbox_denied' },
    };
  }

  const canonicalScratchBase = resolveOutsideCheckoutScratchBase(
    bound.scratchBaseDir,
    bound.checkoutRoots,
  );
  if (canonicalScratchBase === null) {
    return {
      report: classifyP4Unavailable({
        checkId: bindings.manifest.checkId,
        profileVersion: bindings.manifest.profileVersion,
        profileDigest: bindings.manifest.profileDigest,
        inputsDigest: bindings.manifest.inputsDigest,
        expectedPins: bindings.pins,
        reason: 'sandbox_denied',
      }),
      runOutcome: { kind: 'unavailable', reason: 'sandbox_denied' },
    };
  }

  const fixtureSetup = setupPinnedFixture(
    canonicalScratchBase,
    bindings.pins.fixtureName,
    bindings.pins.fixtureDigest,
    bound.cleanupScratch,
  );
  if (!fixtureSetup.ok) {
    if (fixtureSetup.cleanupFailed) {
      return {
        report: buildUnknownReport(bindings, 'contradictory_observation'),
        runOutcome: {
          kind: 'unknown',
          reason: 'contradictory_observation',
          diagnosticCode: 'scratch_cleanup_failed',
        },
        diagnosticCode: 'scratch_cleanup_failed',
      };
    }
    return {
      report: classifyP4Unavailable({
        checkId: bindings.manifest.checkId,
        profileVersion: bindings.manifest.profileVersion,
        profileDigest: bindings.manifest.profileDigest,
        inputsDigest: bindings.manifest.inputsDigest,
        expectedPins: bindings.pins,
        reason: 'fixture_unavailable',
      }),
      runOutcome: { kind: 'unavailable', reason: 'fixture_unavailable' },
    };
  }
  const pinnedFixture = fixtureSetup.pin;

  let runOutcome: P4RunOutcome;
  let report: P4EvidenceReport;
  let integrity: FixtureIntegrityResult = { intact: true, closeFailed: false };
  let cleanupOk = true;
  try {
    const rawOutcome = await executeP4IsolatedAndroidRun({
      manifest: bindings.manifest,
      boundary: bound.boundary,
      fixturePath: pinnedFixture.filePath,
      emulatorExecutableInSandbox: bound.emulatorExecutableInSandbox,
      adbExecutableInSandbox: bound.adbExecutableInSandbox,
      avdImagePathInSandbox: bound.avdImageInSandbox,
      ...(bound.libraryDirInSandbox !== undefined
        ? { libraryDirInSandbox: bound.libraryDirInSandbox }
        : {}),
      scratchBaseDir: canonicalScratchBase,
      checkoutRoots: bound.checkoutRoots,
      ...(bound.nodeExecutablePath !== undefined
        ? { nodeExecutablePath: bound.nodeExecutablePath }
        : {}),
      ...(bound.driverScriptPath !== undefined ? { driverScriptPath: bound.driverScriptPath } : {}),
      cleanupScratch: bound.cleanupScratch,
    });

    integrity = verifyPinnedFixtureIntegrity(pinnedFixture);
    if (!integrity.intact) {
      runOutcome = { kind: 'unknown', reason: 'contradictory_observation' };
      report = buildUnknownReport(bindings, 'contradictory_observation');
    } else if (rawOutcome.kind === 'observation') {
      report = rawOutcome.report;
      runOutcome = {
        kind: 'observation',
        observation: buildSanitizedObservation(report),
        report,
        ...(rawOutcome.diagnosticCode ? { diagnosticCode: rawOutcome.diagnosticCode } : {}),
      };
    } else if (rawOutcome.kind === 'unavailable') {
      report = classifyP4Unavailable({
        checkId: bindings.manifest.checkId,
        profileVersion: bindings.manifest.profileVersion,
        profileDigest: bindings.manifest.profileDigest,
        inputsDigest: bindings.manifest.inputsDigest,
        expectedPins: bindings.pins,
        reason: rawOutcome.reason,
      });
      runOutcome = {
        kind: 'unavailable',
        reason: rawOutcome.reason,
        ...(rawOutcome.diagnosticCode ? { diagnosticCode: rawOutcome.diagnosticCode } : {}),
      };
    } else {
      report = buildUnknownReport(bindings, rawOutcome.reason);
      runOutcome = {
        kind: 'unknown',
        reason: rawOutcome.reason,
        ...(rawOutcome.diagnosticCode ? { diagnosticCode: rawOutcome.diagnosticCode } : {}),
      };
    }
  } catch {
    runOutcome = { kind: 'unknown', reason: 'contradictory_observation' };
    report = buildUnknownReport(bindings, 'contradictory_observation');
  } finally {
    cleanupOk = releasePinnedFixture(pinnedFixture, bound.cleanupScratch);
  }

  const cleanupFailed = integrity.closeFailed || !cleanupOk;
  const diagnosticCode: P4DiagnosticCode | undefined = cleanupFailed
    ? 'scratch_cleanup_failed'
    : runOutcome.diagnosticCode;

  if (cleanupFailed && !report.classification.isRetainedProductFailure) {
    return {
      report: buildUnknownReport(bindings, 'contradictory_observation'),
      runOutcome: {
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      },
      diagnosticCode: 'scratch_cleanup_failed',
    };
  }

  if (diagnosticCode) {
    if (runOutcome.kind === 'observation') {
      return {
        report,
        runOutcome: {
          kind: 'observation',
          observation: buildSanitizedObservation(report),
          report,
          diagnosticCode,
        },
        diagnosticCode,
      };
    }
    if (runOutcome.kind === 'unavailable') {
      return {
        report,
        runOutcome: { kind: 'unavailable', reason: runOutcome.reason, diagnosticCode },
        diagnosticCode,
      };
    }
    return {
      report,
      runOutcome: { kind: 'unknown', reason: runOutcome.reason, diagnosticCode },
      diagnosticCode,
    };
  }
  return { report, runOutcome };
}
