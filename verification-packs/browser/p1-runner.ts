import { timingSafeEqual } from 'node:crypto';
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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateApprovedProfileManifest,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
} from '../../src/adapters/verification-profiles';
import {
  isUnavailableVerificationReason,
  type UnavailableVerificationReason,
} from '../../src/domain/verification';
import { MAX_PNG_ARTIFACT_BYTES, validatePngScreenshotBytes } from './p1-evidence';

export interface P1RunParams {
  readonly manifest: ApprovedProfileManifest;
  readonly boundary: ApprovedSandboxBoundary;
  readonly fixturePath: string;
  readonly browserExecutableInSandbox: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly cleanupScratch?: (dir: string) => void;
}

export type P1RunOutcome =
  | {
      readonly kind: 'observation';
      readonly observation: Record<string, unknown>;
      readonly screenshots: Readonly<Record<string, Uint8Array>>;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UnavailableVerificationReason;
      readonly diagnosticCode?: 'scratch_cleanup_failed';
    }
  | {
      readonly kind: 'unknown';
      readonly reason: 'untrusted_observation' | 'contradictory_observation';
    };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_VIEWPORT_ID = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const EXECUTION_CLAIM_KEYS = [
  'trusted',
  'viewports',
  'screenshots',
  'coverageMode',
  'physicalDeviceClaimed',
  'fixtureDigest',
  'browserVersion',
  'browserRuntimeDigest',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== '..';
}

function hasExecutionClaimFields(record: Record<string, unknown>): boolean {
  return EXECUTION_CLAIM_KEYS.some((key) => record[key] !== undefined);
}

function canonicalJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function boundarySatisfiesManifest(
  boundary: ApprovedSandboxBoundary,
  manifest: ApprovedProfileManifest,
): boolean {
  return (
    boundary.id === manifest.isolation.sandboxBoundary &&
    manifest.isolation.network === 'none' &&
    boundary.supportsNetworkModes.includes('none') &&
    boundary.enforcesReadOnlyInput === true &&
    boundary.enforcesDisposableScratchOutsideCheckout === true &&
    boundary.enforcesNoGitMetadata === true &&
    boundary.enforcesNoHostCredentials === true &&
    manifest.resourceBounds.memoryMb <= boundary.maxMemoryMb &&
    manifest.resourceBounds.cpus <= boundary.maxCpus &&
    manifest.resourceBounds.pidsLimit <= boundary.maxPidsLimit &&
    manifest.resourceBounds.maxOutputBytes <= boundary.maxOutputBytes &&
    typeof boundary.runBounded === 'function'
  );
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p1-browser-driver.mjs', import.meta.url));
}

function defaultCheckoutRoots(): readonly string[] {
  return [fileURLToPath(new URL('../..', import.meta.url)), process.cwd()];
}

function readScreenshotFromScratch(
  scratchDir: string,
  viewportId: string,
): { bytes: Uint8Array; sha256: string } | null {
  if (!SAFE_VIEWPORT_ID.test(viewportId)) return null;
  const candidate = join(scratchDir, `${viewportId}.png`);
  let fd: number;
  try {
    const entry = lstatSync(candidate);
    if (entry.isSymbolicLink() || !entry.isFile()) return null;
    if (entry.size <= 0 || entry.size > MAX_PNG_ARTIFACT_BYTES) return null;
    fd = openSync(candidate, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      const resolved = realpathSync(candidate);
      if (
        !opened.isFile() ||
        opened.dev !== entry.dev ||
        opened.ino !== entry.ino ||
        dirname(resolved) !== scratchDir
      ) {
        return null;
      }
      const bytes = new Uint8Array(readFileSync(fd));
      const validated = validatePngScreenshotBytes(bytes, viewportId);
      if (!validated) return null;
      return { bytes, sha256: validated.sha256 };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export async function executeP1IsolatedBrowserRun(params: P1RunParams): Promise<P1RunOutcome> {
  const manifest = validateApprovedProfileManifest(params.manifest);

  if (!boundarySatisfiesManifest(params.boundary, manifest)) {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }

  if (
    typeof params.browserExecutableInSandbox !== 'string' ||
    !isAbsolute(params.browserExecutableInSandbox) ||
    CONTROL_CHARS.test(params.browserExecutableInSandbox)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
  }

  let canonicalFixturePath: string;
  try {
    if (!isAbsolute(params.fixturePath) || CONTROL_CHARS.test(params.fixturePath)) {
      return { kind: 'unavailable', reason: 'fixture_unavailable' };
    }
    const fixtureStat = lstatSync(params.fixturePath);
    if (fixtureStat.isSymbolicLink() || !fixtureStat.isFile()) {
      return { kind: 'unavailable', reason: 'fixture_unavailable' };
    }
    canonicalFixturePath = realpathSync(params.fixturePath);
  } catch {
    return { kind: 'unavailable', reason: 'fixture_unavailable' };
  }

  let scratchBase: string;
  try {
    scratchBase = realpathSync(params.scratchBaseDir ?? tmpdir());
  } catch {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }

  const guardedRoots = [...defaultCheckoutRoots(), ...(params.checkoutRoots ?? [])];
  for (const root of guardedRoots) {
    try {
      const canonicalRoot = realpathSync(root);
      if (isPathInside(canonicalRoot, scratchBase)) {
        return { kind: 'unavailable', reason: 'sandbox_denied' };
      }
    } catch {
      return { kind: 'unavailable', reason: 'sandbox_denied' };
    }
  }

  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const cleanupScratch =
    params.cleanupScratch ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));

  let scratchDir = '';
  let cleanupFailed = false;
  let outcome: P1RunOutcome;

  try {
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-p1-run-'));
    chmodSync(scratchDir, 0o700);
    const canonicalScratchDir = realpathSync(scratchDir);

    const launchOutcome = await params.boundary.runBounded({
      executablePath: nodeExecutablePath,
      args: [
        driverScriptPath,
        '--mode=execute',
        '--browser-bin',
        params.browserExecutableInSandbox,
        '--fixture-path',
        canonicalFixturePath,
        '--screenshots-dir',
        '/work',
      ],
      readOnlyFiles: [driverScriptPath, canonicalFixturePath],
      cwd: canonicalScratchDir,
      env: Object.freeze({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: canonicalScratchDir,
        TMPDIR: canonicalScratchDir,
      }),
      stdinJson: canonicalJson({
        inputs: manifest.inputs,
        inputsDigest: manifest.inputsDigest,
        resourceBounds: manifest.resourceBounds,
        isolation: manifest.isolation,
      }),
      resourceBounds: manifest.resourceBounds,
      isolation: manifest.isolation,
    });

    if (!launchOutcome.reaped) {
      outcome = { kind: 'unavailable', reason: 'execution_interrupted' };
    } else if (launchOutcome.kind === 'spawn_error') {
      const reason: UnavailableVerificationReason =
        launchOutcome.code === 'EACCES' || launchOutcome.code === 'EPERM'
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      outcome = { kind: 'unavailable', reason };
    } else if (launchOutcome.timedOut) {
      outcome = { kind: 'unavailable', reason: 'execution_timed_out' };
    } else if (launchOutcome.outputTruncated) {
      outcome = { kind: 'unavailable', reason: 'runtime_unavailable' };
    } else if (launchOutcome.exitCode !== 0 || launchOutcome.signal !== null) {
      outcome = { kind: 'unavailable', reason: 'runtime_unavailable' };
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(launchOutcome.stdout);
      } catch {
        parsed = null;
      }

      if (!isPlainRecord(parsed)) {
        outcome = { kind: 'unknown', reason: 'untrusted_observation' };
      } else if (parsed['unavailable'] !== undefined) {
        if (
          parsed['unavailable'] !== true ||
          hasExecutionClaimFields(parsed) ||
          parsed['ready'] !== undefined ||
          parsed['outcome'] !== undefined
        ) {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        } else {
          const reason = parsed['reason'];
          outcome = isUnavailableVerificationReason(reason)
            ? { kind: 'unavailable', reason }
            : { kind: 'unknown', reason: 'contradictory_observation' };
        }
      } else if (parsed['ready'] !== undefined || parsed['outcome'] !== undefined) {
        outcome = { kind: 'unknown', reason: 'contradictory_observation' };
      } else if (parsed['trusted'] !== true || !Array.isArray(parsed['screenshots'])) {
        outcome = { kind: 'unknown', reason: 'untrusted_observation' };
      } else {
        const screenshots: Record<string, Uint8Array> = {};
        let artifactValid = true;
        for (const entry of parsed['screenshots']) {
          if (
            !isPlainRecord(entry) ||
            typeof entry['viewportId'] !== 'string' ||
            entry['mimeType'] !== 'image/png' ||
            typeof entry['byteLength'] !== 'number' ||
            typeof entry['sha256'] !== 'string' ||
            !SHA256_HEX_PATTERN.test(entry['sha256'])
          ) {
            artifactValid = false;
            break;
          }
          const read = readScreenshotFromScratch(canonicalScratchDir, entry['viewportId']);
          if (
            !read ||
            read.bytes.byteLength !== entry['byteLength'] ||
            !timingSafeEqual(Buffer.from(read.sha256, 'utf8'), Buffer.from(entry['sha256'], 'utf8'))
          ) {
            artifactValid = false;
            break;
          }
          screenshots[entry['viewportId']] = read.bytes;
        }
        outcome = artifactValid
          ? { kind: 'observation', observation: parsed, screenshots }
          : { kind: 'unknown', reason: 'contradictory_observation' };
      }
    }
  } catch (err) {
    const reason: UnavailableVerificationReason =
      isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM')
        ? 'sandbox_denied'
        : 'runtime_unavailable';
    outcome = { kind: 'unavailable', reason };
  } finally {
    if (scratchDir !== '') {
      try {
        cleanupScratch(scratchDir);
      } catch {
        cleanupFailed = true;
      }
    }
  }

  if (cleanupFailed) {
    return {
      kind: 'unavailable',
      reason: 'runtime_unavailable',
      diagnosticCode: 'scratch_cleanup_failed',
    };
  }
  return outcome;
}
