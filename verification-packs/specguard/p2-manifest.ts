import { createHash, timingSafeEqual } from 'node:crypto';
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
import type { P2GherkinDependencySpec } from './p2-evidence';
import { getP2SyntheticFixture, type P2FixtureName } from './p2-fixtures';

export const P2_CHECK_ID = 'specguard.catalog-gherkin-p2';
export const P2_PROFILE_VERSION = '1.0.0';
export const P2_PROBE_REF = 'probe.specguard-catalog-p2';
export const P2_EXECUTOR_REF = 'exec.specguard-catalog-p2';
export const P2_DEFAULT_SANDBOX_BOUNDARY = 'linux-cgroup-bwrap-v1';
export const P2_SUPPORTED_GHERKIN_PARSERS = Object.freeze(['gherkin', 'behave'] as const);

const SUPPORTED_PARSER_SET: ReadonlySet<string> = new Set(P2_SUPPORTED_GHERKIN_PARSERS);

export interface P2PythonRuntimeIdentity {
  readonly pythonVersion: string;
  readonly implementation: string;
  readonly executableDigest: string;
}

export interface P2ManifestParams {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly fixtureName: P2FixtureName;
  readonly fixtureDigest: string;
  readonly sandboxBoundary?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
}

export type P2BoundaryCheckResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'sandbox_denied' };

const DEFAULT_RESOURCE_BOUNDS: ProfileResourceBounds = Object.freeze({
  timeoutMs: 20_000,
  memoryMb: 512,
  cpus: 1,
  pidsLimit: 64,
  maxOutputBytes: 64 * 1024,
});

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isPositiveFiniteNumber(value) && Number.isInteger(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function digestsEqual(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p2-specguard-driver.py', import.meta.url));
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

export function computePythonRuntimeDigest(identity: P2PythonRuntimeIdentity): string {
  if (!isNonEmptySafeString(identity?.pythonVersion)) {
    throw new Error('pythonVersion must be a non-empty string without control characters');
  }
  if (!isNonEmptySafeString(identity?.implementation)) {
    throw new Error('implementation must be a non-empty string without control characters');
  }
  if (
    typeof identity?.executableDigest !== 'string' ||
    !SHA256_HEX_PATTERN.test(identity.executableDigest)
  ) {
    throw new Error('executableDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  return createHash('sha256')
    .update(
      canonicalJson({
        executableDigest: identity.executableDigest,
        implementation: identity.implementation,
        pythonVersion: identity.pythonVersion,
      }),
      'utf8',
    )
    .digest('hex');
}

export function validateP2ManifestInputs(inputs: unknown): {
  readonly pythonVersion: string;
  readonly pythonRuntimeDigest: string;
  readonly gherkinDependencies: readonly P2GherkinDependencySpec[];
  readonly fixtureName: P2FixtureName;
  readonly fixtureDigest: string;
} {
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) {
    throw new Error('P2 manifest inputs must be a plain object');
  }
  const record = inputs as Record<string, unknown>;
  const allowedInputKeys = new Set([
    'fixtureDigest',
    'fixtureName',
    'gherkinDependencies',
    'pythonRuntimeDigest',
    'pythonVersion',
  ]);
  if (Object.keys(record).some((key) => !allowedInputKeys.has(key))) {
    throw new Error('P2 manifest inputs contain unexpected fields');
  }
  const pythonVersion = record['pythonVersion'];
  const pythonRuntimeDigest = record['pythonRuntimeDigest'];
  const fixtureName = record['fixtureName'];
  const fixtureDigest = record['fixtureDigest'];
  const rawDeps = record['gherkinDependencies'];

  if (!isNonEmptySafeString(pythonVersion)) {
    throw new Error('pythonVersion must be a non-empty string without control characters');
  }
  if (typeof pythonRuntimeDigest !== 'string' || !SHA256_HEX_PATTERN.test(pythonRuntimeDigest)) {
    throw new Error('pythonRuntimeDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (fixtureName !== 'passing' && fixtureName !== 'failing') {
    throw new Error('fixtureName must be passing or failing');
  }
  if (typeof fixtureDigest !== 'string' || !SHA256_HEX_PATTERN.test(fixtureDigest)) {
    throw new Error('fixtureDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  const canonicalFixture = getP2SyntheticFixture(fixtureName);
  if (!digestsEqual(fixtureDigest, canonicalFixture.contentDigest)) {
    throw new Error('fixtureDigest does not match the canonical pinned fixture digest');
  }
  if (!Array.isArray(rawDeps) || rawDeps.length === 0) {
    throw new Error('gherkinDependencies must be a non-empty array');
  }

  const seenNames = new Set<string>();
  let hasSupportedParser = false;
  const normalizedDeps: P2GherkinDependencySpec[] = [];
  for (const dep of rawDeps) {
    if (typeof dep !== 'object' || dep === null || Array.isArray(dep)) {
      throw new Error('gherkinDependency entry is invalid');
    }
    const depRec = dep as Record<string, unknown>;
    const allowedKeys = new Set(['name', 'version', 'digest']);
    if (Object.keys(depRec).some((key) => !allowedKeys.has(key))) {
      throw new Error('gherkinDependency entry contains unexpected fields');
    }
    const { name, version, digest } = depRec;
    if (
      !isNonEmptySafeString(name) ||
      !isNonEmptySafeString(version) ||
      typeof digest !== 'string' ||
      !SHA256_HEX_PATTERN.test(digest) ||
      seenNames.has(name)
    ) {
      throw new Error('gherkinDependency entry is invalid or duplicated');
    }
    seenNames.add(name);
    if (SUPPORTED_PARSER_SET.has(name)) {
      hasSupportedParser = true;
    }
    normalizedDeps.push({ digest, name, version });
  }
  if (!hasSupportedParser) {
    throw new Error(
      'gherkinDependencies must pin at least one supported parser (gherkin or behave)',
    );
  }
  normalizedDeps.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    pythonVersion,
    pythonRuntimeDigest,
    gherkinDependencies: normalizedDeps,
    fixtureName,
    fixtureDigest,
  };
}

export function validateP2ApprovedManifest(
  manifest: ApprovedProfileManifest,
): ApprovedProfileManifest {
  const validated = validateApprovedProfileManifest(manifest);
  if (validated.probeRef !== P2_PROBE_REF) {
    throw new Error('P2 manifest probeRef must match P2_PROBE_REF');
  }
  if (validated.executorRef !== P2_EXECUTOR_REF) {
    throw new Error('P2 manifest executorRef must match P2_EXECUTOR_REF');
  }
  if (
    validated.isolation.network !== 'none' ||
    validated.isolation.readOnlyInput !== true ||
    validated.isolation.scratchMode !== 'disposable_outside_checkout' ||
    validated.isolation.noGitMetadata !== true ||
    validated.isolation.noHostCredentials !== true
  ) {
    throw new Error('P2 manifest isolation must enforce strict network:none guarantees');
  }
  validateP2ManifestInputs(validated.inputs);
  return validated;
}

export function assertP2IsolationBoundary(
  boundary: ApprovedSandboxBoundary | null | undefined,
  manifest: ApprovedProfileManifest,
): P2BoundaryCheckResult {
  if (!boundary || typeof boundary !== 'object' || !manifest || typeof manifest !== 'object') {
    return { ok: false, reason: 'sandbox_denied' };
  }
  const { isolation, resourceBounds } = manifest;
  if (
    !isolation ||
    !resourceBounds ||
    typeof boundary.runBounded !== 'function' ||
    typeof boundary.id !== 'string' ||
    boundary.id !== isolation.sandboxBoundary ||
    isolation.network !== 'none' ||
    !Array.isArray(boundary.supportsNetworkModes) ||
    !boundary.supportsNetworkModes.includes('none') ||
    isolation.readOnlyInput !== true ||
    isolation.scratchMode !== 'disposable_outside_checkout' ||
    isolation.noGitMetadata !== true ||
    isolation.noHostCredentials !== true ||
    boundary.enforcesReadOnlyInput !== true ||
    boundary.enforcesDisposableScratchOutsideCheckout !== true ||
    boundary.enforcesNoGitMetadata !== true ||
    boundary.enforcesNoHostCredentials !== true ||
    !isPositiveFiniteNumber(boundary.maxMemoryMb) ||
    !isPositiveFiniteNumber(boundary.maxCpus) ||
    !isPositiveInteger(boundary.maxPidsLimit) ||
    !isPositiveInteger(boundary.maxOutputBytes) ||
    !isPositiveInteger(resourceBounds.timeoutMs) ||
    !isPositiveFiniteNumber(resourceBounds.memoryMb) ||
    resourceBounds.memoryMb > boundary.maxMemoryMb ||
    !isPositiveFiniteNumber(resourceBounds.cpus) ||
    resourceBounds.cpus > boundary.maxCpus ||
    !isPositiveInteger(resourceBounds.pidsLimit) ||
    resourceBounds.pidsLimit > boundary.maxPidsLimit ||
    !isPositiveInteger(resourceBounds.maxOutputBytes) ||
    resourceBounds.maxOutputBytes > boundary.maxOutputBytes
  ) {
    return { ok: false, reason: 'sandbox_denied' };
  }
  return { ok: true };
}

export function createP2ApprovedManifest(params: P2ManifestParams): ApprovedProfileManifest {
  const validatedInputs = validateP2ManifestInputs({
    pythonVersion: params.pythonVersion,
    pythonRuntimeDigest: params.pythonRuntimeDigest,
    gherkinDependencies: params.gherkinDependencies,
    fixtureName: params.fixtureName,
    fixtureDigest: params.fixtureDigest,
  });

  const inputs = {
    fixtureDigest: validatedInputs.fixtureDigest,
    fixtureName: validatedInputs.fixtureName,
    gherkinDependencies: validatedInputs.gherkinDependencies.map((dep) => ({
      digest: dep.digest,
      name: dep.name,
      version: dep.version,
    })),
    pythonRuntimeDigest: validatedInputs.pythonRuntimeDigest,
    pythonVersion: validatedInputs.pythonVersion,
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
    checkId: params.checkId ?? P2_CHECK_ID,
    profileVersion: params.profileVersion ?? P2_PROFILE_VERSION,
    inputs,
    inputsDigest,
    requiredCapabilities: params.requiredCapabilities ? [...params.requiredCapabilities] : [],
    resourceBounds,
    isolation: {
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: params.sandboxBoundary ?? P2_DEFAULT_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [
      {
        kind: 'specguard_gherkin_catalog',
        requiredDigests: ['catalog', 'fixture', 'runtime', 'scratch'],
      },
    ],
    probeRef: P2_PROBE_REF,
    executorRef: P2_EXECUTOR_REF,
  };

  const profileDigest = computeProfileDigest(body);
  return validateP2ApprovedManifest({
    ...body,
    profileDigest,
  });
}

export function installP2PackManifest(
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

  const validated = validateP2ApprovedManifest(manifest);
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

export function createP2ProbeRegistry(params: {
  readonly pythonExecutablePath: string;
  readonly driverScriptPath?: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly probeRef?: string;
  readonly executorRef?: string;
}): ApprovedProbeHandlerRegistry {
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const probeRef = params.probeRef ?? P2_PROBE_REF;
  const executorRef = params.executorRef ?? P2_EXECUTOR_REF;

  if (
    typeof params.pythonExecutablePath !== 'string' ||
    !isAbsolute(params.pythonExecutablePath) ||
    CONTROL_CHARS.test(params.pythonExecutablePath)
  ) {
    throw new Error('pythonExecutablePath must be a valid absolute path');
  }
  if (!isAbsolute(driverScriptPath) || CONTROL_CHARS.test(driverScriptPath)) {
    throw new Error('driverScriptPath must be a valid absolute path');
  }
  if (probeRef !== P2_PROBE_REF) {
    throw new Error('P2 probe registry probeRef must match P2_PROBE_REF');
  }
  if (executorRef !== P2_EXECUTOR_REF) {
    throw new Error('P2 probe registry executorRef must match P2_EXECUTOR_REF');
  }
  if (!params.boundary || typeof params.boundary.runBounded !== 'function') {
    throw new Error('boundary must be a valid ApprovedSandboxBoundary');
  }

  return {
    probes: {
      [probeRef]: {
        executablePath: params.pythonExecutablePath,
        args: [driverScriptPath, '--mode=probe'],
        readOnlyFiles: [driverScriptPath],
      },
    },
    executors: new Set([executorRef]),
    sandboxBoundaries: {
      [params.boundary.id]: params.boundary,
    },
  };
}
