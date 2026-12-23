import {
  constants as fsConstants,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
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

export const P3_CHECK_ID = 'browser.web-measure-cold-load-p3';
export const P3_PROFILE_VERSION = '1.0.0';
export const P3_PROBE_REF = 'probe.browser-web-measure-p3';
export const P3_EXECUTOR_REF = 'exec.browser-web-measure-p3';
export const P3_DEFAULT_SANDBOX_BOUNDARY = 'linux-loopback-isolated-v1';

export interface P3ManifestParams {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly baselineId: string;
  readonly revisionSha: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly fixtureBundleDigest: string;
  readonly requestedSurfaces: readonly string[];
  readonly samplesPerSurface: number;
  readonly sandboxBoundary?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
}

export type P3BoundaryCompatibility =
  | { readonly compatible: true }
  | {
      readonly compatible: false;
      readonly reason: 'sandbox_denied';
      readonly detail: string;
    };

const DEFAULT_RESOURCE_BOUNDS: ProfileResourceBounds = Object.freeze({
  timeoutMs: 30_000,
  memoryMb: 1024,
  cpus: 1,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
});

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const REVISION_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MIN_SAMPLES_PER_SURFACE = 1;
const MAX_SAMPLES_PER_SURFACE = 20;

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isSafeToken(value: unknown): value is string {
  return isNonEmptySafeString(value) && SAFE_TOKEN_PATTERN.test(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p3-loopback-driver.mjs', import.meta.url));
}

export function createP3ApprovedManifest(params: P3ManifestParams): ApprovedProfileManifest {
  if (!isSafeToken(params.baselineId)) {
    throw new Error('baselineId must be a non-empty safe token without control characters');
  }
  if (!REVISION_SHA_PATTERN.test(params.revisionSha)) {
    throw new Error('revisionSha must be a 40- or 64-character lowercase hex SHA');
  }
  if (!isNonEmptySafeString(params.browserVersion)) {
    throw new Error('browserVersion must be a non-empty string without control characters');
  }
  if (!SHA256_HEX_PATTERN.test(params.browserRuntimeDigest)) {
    throw new Error('browserRuntimeDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!SHA256_HEX_PATTERN.test(params.fixtureBundleDigest)) {
    throw new Error('fixtureBundleDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!Array.isArray(params.requestedSurfaces) || params.requestedSurfaces.length === 0) {
    throw new Error('requestedSurfaces must be a non-empty array');
  }
  if (
    !Number.isInteger(params.samplesPerSurface) ||
    params.samplesPerSurface < MIN_SAMPLES_PER_SURFACE ||
    params.samplesPerSurface > MAX_SAMPLES_PER_SURFACE
  ) {
    throw new Error(
      `samplesPerSurface must be an integer between ${MIN_SAMPLES_PER_SURFACE} and ${MAX_SAMPLES_PER_SURFACE}`,
    );
  }

  const seenSurfaces = new Set<string>();
  const normalizedSurfaces: string[] = [];
  for (const surface of params.requestedSurfaces) {
    if (!isSafeToken(surface) || seenSurfaces.has(surface)) {
      throw new Error('requestedSurfaces entry is invalid or duplicated');
    }
    seenSurfaces.add(surface);
    normalizedSurfaces.push(surface);
  }

  const inputs = {
    baselineId: params.baselineId,
    browserRuntimeDigest: params.browserRuntimeDigest,
    browserVersion: params.browserVersion,
    fixtureBundleDigest: params.fixtureBundleDigest,
    isolationNetworkMode: 'loopback_isolated' as const,
    requestedSurfaces: normalizedSurfaces,
    revisionSha: params.revisionSha,
    samplesPerSurface: params.samplesPerSurface,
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
    checkId: params.checkId ?? P3_CHECK_ID,
    profileVersion: params.profileVersion ?? P3_PROFILE_VERSION,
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
      sandboxBoundary: params.sandboxBoundary ?? P3_DEFAULT_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [
      {
        kind: 'browser_cold_load_measurements',
        requiredDigests: ['samples', 'baseline', 'fixture', 'runtime'],
      },
    ],
    probeRef: P3_PROBE_REF,
    executorRef: P3_EXECUTOR_REF,
  };

  const profileDigest = computeProfileDigest(body);
  return validateApprovedProfileManifest({
    ...body,
    profileDigest,
  });
}

export function installP3PackManifest(
  manifestDir: string,
  fileName: string,
  manifest: ApprovedProfileManifest,
): string {
  if (
    typeof manifestDir !== 'string' ||
    !isAbsolute(manifestDir) ||
    CONTROL_CHARS.test(manifestDir)
  ) {
    throw new Error('manifestDir must be a valid absolute path');
  }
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

  const dirStat = lstatSync(manifestDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('manifestDir must be a real directory, not a symlink');
  }
  const canonicalDir = realpathSync(manifestDir);
  const validated = validateApprovedProfileManifest(manifest);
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
    closeSync(fd);
    if (incomplete) {
      try {
        unlinkSync(targetPath);
      } catch (cleanupErr) {
        if (!(isErrno(cleanupErr) && cleanupErr.code === 'ENOENT')) {
          if (hasPrimaryError) {
            throw new AggregateError(
              [primaryError, cleanupErr],
              'Failed to install manifest and clean up partial file',
            );
          }
          throw cleanupErr;
        }
      }
    }
  }

  const canonicalTarget = realpathSync(targetPath);
  if (dirname(canonicalTarget) !== canonicalDir) {
    throw new Error('installed manifest escaped target directory');
  }
  return canonicalTarget;
}

export function assertIsolatedLoopbackBoundary(
  boundary: ApprovedSandboxBoundary | undefined,
  manifest: ApprovedProfileManifest,
): P3BoundaryCompatibility {
  if (!boundary) {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'isolated loopback sandbox boundary is missing',
    };
  }
  if (manifest.isolation.network !== 'loopback_isolated') {
    return {
      compatible: false,
      reason: 'sandbox_denied',
      detail: 'manifest isolation.network must be loopback_isolated',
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
  const isPositiveFinite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (
    !isPositiveFinite(boundary.maxMemoryMb) ||
    !isPositiveFinite(boundary.maxCpus) ||
    !isPositiveFinite(boundary.maxPidsLimit) ||
    !isPositiveFinite(boundary.maxOutputBytes) ||
    !isPositiveFinite(manifest.resourceBounds.memoryMb) ||
    !isPositiveFinite(manifest.resourceBounds.cpus) ||
    !isPositiveFinite(manifest.resourceBounds.pidsLimit) ||
    !isPositiveFinite(manifest.resourceBounds.maxOutputBytes) ||
    manifest.resourceBounds.memoryMb > boundary.maxMemoryMb ||
    manifest.resourceBounds.cpus > boundary.maxCpus ||
    manifest.resourceBounds.pidsLimit > boundary.maxPidsLimit ||
    manifest.resourceBounds.maxOutputBytes > boundary.maxOutputBytes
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

export function createP3ProbeRegistry(params: {
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly browserExecutableInSandbox: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly probeRef?: string;
  readonly executorRef?: string;
}): ApprovedProbeHandlerRegistry {
  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const probeRef = params.probeRef ?? P3_PROBE_REF;
  const executorRef = params.executorRef ?? P3_EXECUTOR_REF;

  if (!isAbsolute(nodeExecutablePath) || CONTROL_CHARS.test(nodeExecutablePath)) {
    throw new Error('nodeExecutablePath must be a valid absolute path');
  }
  if (!isAbsolute(driverScriptPath) || CONTROL_CHARS.test(driverScriptPath)) {
    throw new Error('driverScriptPath must be a valid absolute path');
  }
  if (
    !isAbsolute(params.browserExecutableInSandbox) ||
    CONTROL_CHARS.test(params.browserExecutableInSandbox)
  ) {
    throw new Error('browserExecutableInSandbox must be a valid absolute path');
  }

  return {
    probes: {
      [probeRef]: {
        executablePath: nodeExecutablePath,
        args: [
          driverScriptPath,
          '--mode=probe',
          '--browser-bin',
          params.browserExecutableInSandbox,
        ],
        readOnlyFiles: [driverScriptPath],
      },
    },
    executors: new Set([executorRef]),
    sandboxBoundaries: {
      [params.boundary.id]: params.boundary,
    },
  };
}
