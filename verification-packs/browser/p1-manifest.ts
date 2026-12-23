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

export const P1_CHECK_ID = 'browser.acceptance-viewport-p1';
export const P1_PROFILE_VERSION = '1.0.0';
export const P1_PROBE_REF = 'probe.browser-acceptance-p1';
export const P1_EXECUTOR_REF = 'exec.browser-acceptance-p1';
export const P1_DEFAULT_SANDBOX_BOUNDARY = 'linux-browser-bwrap-v1';

export interface P1ManifestViewportInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface P1ManifestParams {
  readonly checkId?: string;
  readonly profileVersion?: string;
  readonly browserVersion: string;
  readonly browserRuntimeDigest: string;
  readonly fixtureName: 'fitting' | 'wrapping';
  readonly fixtureDigest: string;
  readonly viewports: readonly P1ManifestViewportInput[];
  readonly sandboxBoundary?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly resourceBounds?: Partial<ProfileResourceBounds>;
}

const DEFAULT_RESOURCE_BOUNDS: ProfileResourceBounds = Object.freeze({
  timeoutMs: 25_000,
  memoryMb: 1024,
  cpus: 1,
  pidsLimit: 128,
  maxOutputBytes: 64 * 1024,
});

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_VIEWPORT_ID = /^[A-Za-z0-9._-]+$/;

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHARS.test(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p1-browser-driver.mjs', import.meta.url));
}

export function createP1ApprovedManifest(params: P1ManifestParams): ApprovedProfileManifest {
  if (!isNonEmptySafeString(params.browserVersion)) {
    throw new Error('browserVersion must be a non-empty string without control characters');
  }
  if (!SHA256_HEX_PATTERN.test(params.browserRuntimeDigest)) {
    throw new Error('browserRuntimeDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (params.fixtureName !== 'fitting' && params.fixtureName !== 'wrapping') {
    throw new Error('fixtureName must be fitting or wrapping');
  }
  if (!SHA256_HEX_PATTERN.test(params.fixtureDigest)) {
    throw new Error('fixtureDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!Array.isArray(params.viewports) || params.viewports.length === 0) {
    throw new Error('viewports must be a non-empty array');
  }

  const seenIds = new Set<string>();
  const normalizedViewports = params.viewports.map((vp) => {
    if (
      !isNonEmptySafeString(vp.id) ||
      !SAFE_VIEWPORT_ID.test(vp.id) ||
      seenIds.has(vp.id) ||
      !Number.isInteger(vp.width) ||
      vp.width <= 0 ||
      !Number.isInteger(vp.height) ||
      vp.height <= 0
    ) {
      throw new Error('viewport entry is invalid or duplicated');
    }
    seenIds.add(vp.id);
    return {
      height: vp.height,
      id: vp.id,
      width: vp.width,
    };
  });

  const inputs = {
    browserRuntimeDigest: params.browserRuntimeDigest,
    browserVersion: params.browserVersion,
    coverageMode: 'css_viewport_emulation_only',
    fixtureDigest: params.fixtureDigest,
    fixtureName: params.fixtureName,
    physicalDeviceClaimed: false,
    viewports: normalizedViewports,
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
    checkId: params.checkId ?? P1_CHECK_ID,
    profileVersion: params.profileVersion ?? P1_PROFILE_VERSION,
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
      sandboxBoundary: params.sandboxBoundary ?? P1_DEFAULT_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [
      {
        kind: 'browser_viewport_geometry',
        requiredDigests: ['geometry', 'screenshots', 'fixture', 'runtime'],
      },
    ],
    probeRef: P1_PROBE_REF,
    executorRef: P1_EXECUTOR_REF,
  };

  const profileDigest = computeProfileDigest(body);
  return validateApprovedProfileManifest({
    ...body,
    profileDigest,
  });
}

export function installP1PackManifest(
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

export function createP1ProbeRegistry(params: {
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly browserExecutableInSandbox: string;
  readonly boundary: ApprovedSandboxBoundary;
  readonly probeRef?: string;
  readonly executorRef?: string;
}): ApprovedProbeHandlerRegistry {
  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const probeRef = params.probeRef ?? P1_PROBE_REF;
  const executorRef = params.executorRef ?? P1_EXECUTOR_REF;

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
