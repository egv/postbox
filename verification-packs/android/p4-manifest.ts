import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeInputsDigest,
  computeProfileDigest,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProfileResourceBounds,
} from '../../src/adapters/verification-profiles';
import type { P4ExpectedPins, P4PinnedLibrary } from './p4-evidence';
import { resolveP4FixtureNameByDigest, type P4FixtureName } from './p4-fixtures';

export const P4_CHECK_ID = 'android.emulator-specialist-p4';
export const P4_PROFILE_VERSION = '1.0.0';
export const P4_PROBE_REF = 'probe.android-specialist-p4';
export const P4_EXECUTOR_REF = 'exec.android-specialist-p4';
export const P4_DEFAULT_SANDBOX_BOUNDARY = 'linux-android-isolated-v1';

export const P4_MIN_SCOPED_ADB_PORT = 1024;
export const P4_MAX_SCOPED_ADB_PORT = 65535;
export const P4_FORBIDDEN_HOST_ADB_PORT = 5037;

export const P4_DEFAULT_AVD_NAME = 'p4-synthetic-avd';
export const P4_DEFAULT_EMULATOR_PORT = 5554;
export const P4_MIN_EMULATOR_PORT = 5554;
export const P4_MAX_EMULATOR_PORT = 5682;
export const P4_DEFAULT_INSTRUMENTATION_COMPONENT =
  'synthetic.fixture.p4/synthetic.fixture.p4.P4FixtureInstrumentation';

export interface P4AndroidRuntimeIdentity {
  readonly emulatorVersion: string;
  readonly emulatorDigest: string;
  readonly adbDigest?: string;
  readonly avdImageDigest: string;
  readonly requiredLibraries: readonly P4PinnedLibrary[];
}

export interface P4ManifestParams {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly emulatorVersion: string;
  readonly emulatorDigest: string;
  readonly adbDigest: string;
  readonly avdImageDigest: string;
  readonly avdName?: string;
  readonly emulatorPort?: number;
  readonly instrumentationComponent?: string;
  readonly requiredLibraries: readonly P4PinnedLibrary[];
  readonly scopedAdbPort: number;
  readonly fixtureName: P4FixtureName;
  readonly fixtureDigest: string;
  readonly sandboxBoundary?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
}

export interface P4ValidatedManifestBindings {
  readonly manifest: ApprovedProfileManifest;
  readonly scopedAdbPort: number;
  readonly adbDigest: string;
  readonly avdName: string;
  readonly emulatorPort: number;
  readonly instrumentationComponent: string;
  readonly pins: P4ExpectedPins;
}

export type P4BoundaryCompatibility =
  | { readonly compatible: true }
  | {
      readonly compatible: false;
      readonly reason: 'sandbox_denied';
      readonly detail: string;
    };

const DEFAULT_RESOURCE_BOUNDS: ProfileResourceBounds = Object.freeze({
  timeoutMs: 30_000,
  memoryMb: 2048,
  cpus: 2,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
});

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?$/;
const AVD_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const INSTRUMENTATION_COMPONENT_PATTERN = /^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ALLOWED_INPUT_KEYS = new Set([
  'adbDigest',
  'avdImageDigest',
  'avdName',
  'emulatorDigest',
  'emulatorPort',
  'emulatorVersion',
  'fixtureDigest',
  'fixtureName',
  'instrumentationComponent',
  'requiredLibraries',
  'scopedAdbPort',
]);
const ALLOWED_LIBRARY_KEYS = new Set(['name', 'version', 'digest']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidVersionString(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFixtureName(value: unknown): value is P4FixtureName {
  return value === 'known_ready' || value === 'assertion_failing';
}

function isValidEmulatorPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= P4_MIN_EMULATOR_PORT &&
    port <= P4_MAX_EMULATOR_PORT &&
    port % 2 === 0
  );
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p4-android-driver.mjs', import.meta.url));
}

function canonicalJson(value: unknown): string {
  const normalizeValue = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalizeValue);
    if (typeof item === 'object' && item !== null) {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalizeValue(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalizeValue(value));
}

function normalizeLibraries(raw: unknown): { digest: string; name: string; version: string }[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('requiredLibraries must be a non-empty array');
  }
  const seen = new Set<string>();
  const libs = raw.map((lib) => {
    if (!isPlainRecord(lib) || Object.keys(lib).some((key) => !ALLOWED_LIBRARY_KEYS.has(key))) {
      throw new Error('requiredLibrary entry is invalid or has unexpected fields');
    }
    const name = lib['name'];
    const version = lib['version'];
    const digest = lib['digest'];
    if (
      !isNonEmptySafeString(name) ||
      basename(name) !== name ||
      !isValidVersionString(version) ||
      typeof digest !== 'string' ||
      !SHA256_HEX_PATTERN.test(digest) ||
      seen.has(name)
    ) {
      throw new Error('requiredLibrary entry is invalid or duplicated');
    }
    seen.add(name);
    return {
      digest,
      name,
      version,
    };
  });
  libs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return libs;
}

function assertCanonicalRealDirectory(dir: string): string {
  if (typeof dir !== 'string' || dir.length === 0 || !isAbsolute(dir) || CONTROL_CHARS.test(dir)) {
    throw new Error('manifestDir must be a valid absolute path');
  }
  if (dir.endsWith('/') || dir.includes('\\')) {
    throw new Error('manifestDir must be a canonical path without trailing separators');
  }
  if (dir !== normalize(dir)) {
    throw new Error('manifestDir must be a canonical normalized path');
  }
  const parts = dir.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) {
    throw new Error('manifestDir must not be the filesystem root');
  }
  let current = '';
  for (const part of parts) {
    current = `${current}/${part}`;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('manifestDir must be a real directory with no symlink components');
    }
  }
  const canonicalDir = realpathSync(dir);
  if (canonicalDir !== dir) {
    throw new Error('manifestDir must match its canonical real path');
  }
  return canonicalDir;
}

export function isValidScopedAdbPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= P4_MIN_SCOPED_ADB_PORT &&
    port <= P4_MAX_SCOPED_ADB_PORT &&
    port !== P4_FORBIDDEN_HOST_ADB_PORT
  );
}

export function computeAndroidRuntimeDigest(identity: P4AndroidRuntimeIdentity): string {
  if (!isValidVersionString(identity?.emulatorVersion)) {
    throw new Error('emulatorVersion must be a valid version string');
  }
  if (
    typeof identity?.emulatorDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(identity.emulatorDigest)
  ) {
    throw new Error('emulatorDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (
    identity.adbDigest !== undefined &&
    (typeof identity.adbDigest !== 'string' || !SHA256_HEX_PATTERN.test(identity.adbDigest))
  ) {
    throw new Error('adbDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (
    typeof identity?.avdImageDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(identity.avdImageDigest)
  ) {
    throw new Error('avdImageDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  const requiredLibraries = normalizeLibraries(identity.requiredLibraries);
  const payload: Record<string, unknown> = {
    avdImageDigest: identity.avdImageDigest,
    emulatorDigest: identity.emulatorDigest,
    emulatorVersion: identity.emulatorVersion,
    requiredLibraries,
  };
  if (identity.adbDigest !== undefined) {
    payload['adbDigest'] = identity.adbDigest;
  }
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export function validateP4ManifestBindings(
  manifest: ApprovedProfileManifest,
): P4ValidatedManifestBindings {
  const validated = validateApprovedProfileManifest(manifest);

  if (validated.probeRef !== P4_PROBE_REF) {
    throw new Error('manifest probeRef must match P4_PROBE_REF');
  }
  if (validated.executorRef !== P4_EXECUTOR_REF) {
    throw new Error('manifest executorRef must match P4_EXECUTOR_REF');
  }
  if (
    validated.isolation.network !== 'loopback_isolated' ||
    validated.isolation.readOnlyInput !== true ||
    validated.isolation.scratchMode !== 'disposable_outside_checkout' ||
    validated.isolation.noGitMetadata !== true ||
    validated.isolation.noHostCredentials !== true
  ) {
    throw new Error('manifest isolation does not enforce full P4 loopback-isolated guarantees');
  }

  const inputs = validated.inputs;
  if (!isPlainRecord(inputs)) {
    throw new Error('manifest inputs must be a plain object');
  }
  if (Object.keys(inputs).some((key) => !ALLOWED_INPUT_KEYS.has(key))) {
    throw new Error('manifest inputs contain unexpected fields');
  }

  const emulatorVersion = inputs['emulatorVersion'];
  const emulatorDigest = inputs['emulatorDigest'];
  const adbDigest = inputs['adbDigest'];
  const avdImageDigest = inputs['avdImageDigest'];
  const avdName = inputs['avdName'];
  const emulatorPort = inputs['emulatorPort'];
  const instrumentationComponent = inputs['instrumentationComponent'];
  const scopedAdbPort = inputs['scopedAdbPort'];
  const fixtureName = inputs['fixtureName'];
  const fixtureDigest = inputs['fixtureDigest'];

  if (!isValidVersionString(emulatorVersion)) {
    throw new Error('emulatorVersion must be a valid version string');
  }
  if (typeof emulatorDigest !== 'string' || !SHA256_HEX_PATTERN.test(emulatorDigest)) {
    throw new Error('emulatorDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (typeof adbDigest !== 'string' || !SHA256_HEX_PATTERN.test(adbDigest)) {
    throw new Error('adbDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (typeof avdImageDigest !== 'string' || !SHA256_HEX_PATTERN.test(avdImageDigest)) {
    throw new Error('avdImageDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (typeof avdName !== 'string' || !AVD_NAME_PATTERN.test(avdName)) {
    throw new Error('avdName must be a valid preconfigured AVD identifier');
  }
  if (!isValidEmulatorPort(emulatorPort)) {
    throw new Error('emulatorPort must be an even integer console port in 5554..5682');
  }
  if (
    typeof instrumentationComponent !== 'string' ||
    !INSTRUMENTATION_COMPONENT_PATTERN.test(instrumentationComponent)
  ) {
    throw new Error('instrumentationComponent must be a valid <package>/<runner> component');
  }
  if (!isValidScopedAdbPort(scopedAdbPort)) {
    throw new Error('scopedAdbPort must be an isolated loopback port excluding host port 5037');
  }
  if (!isFixtureName(fixtureName)) {
    throw new Error('fixtureName must be known_ready or assertion_failing');
  }
  if (typeof fixtureDigest !== 'string' || !SHA256_HEX_PATTERN.test(fixtureDigest)) {
    throw new Error('fixtureDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (resolveP4FixtureNameByDigest(fixtureDigest) !== fixtureName) {
    throw new Error('fixtureDigest does not match canonical fixtureName digest');
  }

  const requiredLibraries = Object.freeze(
    normalizeLibraries(inputs['requiredLibraries']).map((lib) => Object.freeze(lib)),
  );

  const pins: P4ExpectedPins = Object.freeze({
    emulatorVersion,
    emulatorDigest,
    avdImageDigest,
    requiredLibraries,
    fixtureName,
    fixtureDigest,
  });

  return {
    manifest: validated,
    scopedAdbPort,
    adbDigest,
    avdName,
    emulatorPort,
    instrumentationComponent,
    pins,
  };
}

export function assertAndroidSpecialistBoundary(
  boundary: ApprovedSandboxBoundary | null | undefined,
  manifest: ApprovedProfileManifest,
): P4BoundaryCompatibility {
  if (!boundary || typeof boundary !== 'object') {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'isolated Android specialist sandbox boundary is missing',
    };
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.isolation) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'manifest isolation configuration is missing',
    };
  }
  if (
    manifest.isolation.network !== 'loopback_isolated' ||
    manifest.isolation.readOnlyInput !== true ||
    manifest.isolation.scratchMode !== 'disposable_outside_checkout' ||
    manifest.isolation.noGitMetadata !== true ||
    manifest.isolation.noHostCredentials !== true
  ) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'manifest does not require full isolated loopback Android guarantees',
    };
  }
  if (boundary.id !== manifest.isolation.sandboxBoundary) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'sandbox boundary id does not match manifest isolation.sandboxBoundary',
    };
  }
  if (
    !Array.isArray(boundary.supportsNetworkModes) ||
    !boundary.supportsNetworkModes.includes('loopback_isolated')
  ) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'sandbox boundary does not support loopback_isolated network mode',
    };
  }
  if (
    boundary.enforcesReadOnlyInput !== true ||
    boundary.enforcesDisposableScratchOutsideCheckout !== true ||
    boundary.enforcesNoGitMetadata !== true ||
    boundary.enforcesNoHostCredentials !== true
  ) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'sandbox boundary does not enforce all required isolation guarantees',
    };
  }
  const { resourceBounds } = manifest;
  if (
    !resourceBounds ||
    !isPositiveFinite(boundary.maxMemoryMb) ||
    !isPositiveFinite(boundary.maxCpus) ||
    !isPositiveFinite(boundary.maxPidsLimit) ||
    !isPositiveFinite(boundary.maxOutputBytes) ||
    !isPositiveFinite(resourceBounds.timeoutMs) ||
    !isPositiveFinite(resourceBounds.memoryMb) ||
    !isPositiveFinite(resourceBounds.cpus) ||
    !isPositiveFinite(resourceBounds.pidsLimit) ||
    !isPositiveFinite(resourceBounds.maxOutputBytes) ||
    resourceBounds.memoryMb > boundary.maxMemoryMb ||
    resourceBounds.cpus > boundary.maxCpus ||
    resourceBounds.pidsLimit > boundary.maxPidsLimit ||
    resourceBounds.maxOutputBytes > boundary.maxOutputBytes
  ) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'manifest resourceBounds exceed sandbox boundary limits',
    };
  }
  if (typeof boundary.runBounded !== 'function') {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'sandbox boundary does not provide runBounded execution',
    };
  }
  return { compatible: true };
}

export function createP4ApprovedManifest(params: P4ManifestParams): ApprovedProfileManifest {
  const avdName = params.avdName ?? P4_DEFAULT_AVD_NAME;
  const emulatorPort = params.emulatorPort ?? P4_DEFAULT_EMULATOR_PORT;
  const instrumentationComponent =
    params.instrumentationComponent ?? P4_DEFAULT_INSTRUMENTATION_COMPONENT;

  if (!isValidVersionString(params.emulatorVersion)) {
    throw new Error('emulatorVersion must be a valid version string');
  }
  if (!SHA256_HEX_PATTERN.test(params.emulatorDigest)) {
    throw new Error('emulatorDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!SHA256_HEX_PATTERN.test(params.adbDigest)) {
    throw new Error('adbDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!SHA256_HEX_PATTERN.test(params.avdImageDigest)) {
    throw new Error('avdImageDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!AVD_NAME_PATTERN.test(avdName)) {
    throw new Error('avdName must be a valid preconfigured AVD identifier');
  }
  if (!isValidEmulatorPort(emulatorPort)) {
    throw new Error('emulatorPort must be an even integer console port in 5554..5682');
  }
  if (!INSTRUMENTATION_COMPONENT_PATTERN.test(instrumentationComponent)) {
    throw new Error('instrumentationComponent must be a valid <package>/<runner> component');
  }
  if (!isValidScopedAdbPort(params.scopedAdbPort)) {
    throw new Error('scopedAdbPort must be an isolated loopback port excluding host port 5037');
  }
  if (!isFixtureName(params.fixtureName)) {
    throw new Error('fixtureName must be known_ready or assertion_failing');
  }
  if (!SHA256_HEX_PATTERN.test(params.fixtureDigest)) {
    throw new Error('fixtureDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (resolveP4FixtureNameByDigest(params.fixtureDigest) !== params.fixtureName) {
    throw new Error('fixtureDigest does not match canonical fixtureName digest');
  }

  const requiredLibraries = normalizeLibraries(params.requiredLibraries);
  const inputs = {
    adbDigest: params.adbDigest,
    avdImageDigest: params.avdImageDigest,
    avdName,
    emulatorDigest: params.emulatorDigest,
    emulatorPort,
    emulatorVersion: params.emulatorVersion,
    fixtureDigest: params.fixtureDigest,
    fixtureName: params.fixtureName,
    instrumentationComponent,
    requiredLibraries,
    scopedAdbPort: params.scopedAdbPort,
  };

  const inputsDigest = computeInputsDigest(inputs);
  const resourceBounds: ProfileResourceBounds = {
    timeoutMs: params.resourceBounds?.timeoutMs ?? DEFAULT_RESOURCE_BOUNDS.timeoutMs,
    memoryMb: params.resourceBounds?.memoryMb ?? DEFAULT_RESOURCE_BOUNDS.memoryMb,
    cpus: params.resourceBounds?.cpus ?? DEFAULT_RESOURCE_BOUNDS.cpus,
    pidsLimit: params.resourceBounds?.pidsLimit ?? DEFAULT_RESOURCE_BOUNDS.pidsLimit,
    maxOutputBytes: params.resourceBounds?.maxOutputBytes ?? DEFAULT_RESOURCE_BOUNDS.maxOutputBytes,
  };

  const body: Omit<ApprovedProfileManifest, 'profileDigest'> = {
    checkId: params.checkId ?? P4_CHECK_ID,
    profileVersion: params.profileVersion ?? P4_PROFILE_VERSION,
    inputs,
    inputsDigest,
    requiredCapabilities: params.requiredCapabilities ? [...params.requiredCapabilities] : [],
    resourceBounds,
    isolation: {
      network: 'loopback_isolated',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: params.sandboxBoundary ?? P4_DEFAULT_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [
      {
        kind: 'android_emulator_specialist',
        requiredDigests: ['emulator', 'adb', 'avd', 'libraries', 'fixture'],
      },
    ],
    probeRef: P4_PROBE_REF,
    executorRef: P4_EXECUTOR_REF,
  };

  const profileDigest = computeProfileDigest(body);
  return validateP4ManifestBindings({
    ...body,
    profileDigest,
  }).manifest;
}

export function installP4PackManifest(
  manifestDir: string,
  fileName: string,
  manifest: ApprovedProfileManifest,
): string {
  const canonicalDir = assertCanonicalRealDirectory(manifestDir);
  if (
    typeof fileName !== 'string' ||
    fileName.trim() === '' ||
    CONTROL_CHARS.test(fileName) ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName === '.' ||
    fileName === '..' ||
    basename(fileName) !== fileName ||
    !fileName.endsWith('.json')
  ) {
    throw new Error('manifest fileName must be a single .json basename');
  }

  const { manifest: validated } = validateP4ManifestBindings(manifest);
  const targetPath = join(canonicalDir, fileName);

  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  const fd = openSync(targetPath, openFlags, 0o444);
  let incomplete = true;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile()) {
      throw new Error('manifest target must be a regular file');
    }
    const content = Buffer.from(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    let offset = 0;
    while (offset < content.length) {
      offset += writeSync(fd, content, offset, content.length - offset);
    }
    fchmodSync(fd, 0o444);
    incomplete = false;
  } catch (err) {
    primaryError = err;
    hasPrimaryError = true;
    throw err;
  } finally {
    let closeError: unknown;
    let hasCloseError = false;
    try {
      closeSync(fd);
    } catch (err) {
      hasCloseError = true;
      closeError = err;
    }
    if (incomplete) {
      try {
        unlinkSync(targetPath);
      } catch (cleanupErr) {
        if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
          const errors: unknown[] = [];
          if (hasPrimaryError) errors.push(primaryError);
          if (hasCloseError) errors.push(closeError);
          errors.push(cleanupErr);
          throw new AggregateError(errors, 'Failed to install manifest and clean up partial file');
        }
      }
    }
    if (hasCloseError) {
      if (hasPrimaryError) {
        throw new AggregateError(
          [primaryError, closeError],
          'Failed to install manifest and close file descriptor',
        );
      }
      throw closeError;
    }
  }

  const canonicalTarget = realpathSync(targetPath);
  if (dirname(canonicalTarget) !== canonicalDir) {
    throw new Error('installed manifest escaped target directory');
  }
  return canonicalTarget;
}

export function createP4ProbeRegistry(params: {
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly emulatorExecutableInSandbox: string;
  readonly adbExecutableInSandbox: string;
  readonly avdImageInSandbox: string;
  readonly probeFixturePath: string;
  readonly libraryDirInSandbox?: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly probeRef?: string;
  readonly executorRef?: string;
}): ApprovedProbeHandlerRegistry {
  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const probeRef = params.probeRef ?? P4_PROBE_REF;
  const executorRef = params.executorRef ?? P4_EXECUTOR_REF;

  if (!isAbsolute(nodeExecutablePath) || CONTROL_CHARS.test(nodeExecutablePath)) {
    throw new Error('nodeExecutablePath must be a valid absolute path');
  }
  if (!isAbsolute(driverScriptPath) || CONTROL_CHARS.test(driverScriptPath)) {
    throw new Error('driverScriptPath must be a valid absolute path');
  }
  if (
    typeof params.emulatorExecutableInSandbox !== 'string' ||
    !isAbsolute(params.emulatorExecutableInSandbox) ||
    CONTROL_CHARS.test(params.emulatorExecutableInSandbox)
  ) {
    throw new Error('emulatorExecutableInSandbox must be a valid absolute path');
  }
  if (
    typeof params.adbExecutableInSandbox !== 'string' ||
    !isAbsolute(params.adbExecutableInSandbox) ||
    CONTROL_CHARS.test(params.adbExecutableInSandbox)
  ) {
    throw new Error('adbExecutableInSandbox must be a valid absolute path');
  }
  if (
    typeof params.avdImageInSandbox !== 'string' ||
    !isAbsolute(params.avdImageInSandbox) ||
    CONTROL_CHARS.test(params.avdImageInSandbox)
  ) {
    throw new Error('avdImageInSandbox must be a valid absolute path');
  }
  if (
    typeof params.probeFixturePath !== 'string' ||
    !isAbsolute(params.probeFixturePath) ||
    CONTROL_CHARS.test(params.probeFixturePath)
  ) {
    throw new Error('probeFixturePath must be a valid absolute path');
  }
  if (
    params.libraryDirInSandbox !== undefined &&
    (typeof params.libraryDirInSandbox !== 'string' ||
      !isAbsolute(params.libraryDirInSandbox) ||
      CONTROL_CHARS.test(params.libraryDirInSandbox))
  ) {
    throw new Error('libraryDirInSandbox must be a valid absolute path');
  }
  if (!params.boundary || typeof params.boundary.runBounded !== 'function') {
    throw new Error('boundary must be a valid ApprovedSandboxBoundary');
  }

  const args = [
    driverScriptPath,
    '--mode=probe',
    '--emulator-bin',
    params.emulatorExecutableInSandbox,
    '--adb-bin',
    params.adbExecutableInSandbox,
    '--avd-image',
    params.avdImageInSandbox,
    '--fixture-path',
    params.probeFixturePath,
  ];
  if (params.libraryDirInSandbox !== undefined) {
    args.push('--library-dir', params.libraryDirInSandbox);
  }

  return {
    probes: {
      [probeRef]: {
        executablePath: nodeExecutablePath,
        args,
        readOnlyFiles: [driverScriptPath, params.probeFixturePath],
      },
    },
    executors: new Set([executorRef]),
    sandboxBoundaries: {
      [params.boundary.id]: params.boundary,
    },
  };
}
