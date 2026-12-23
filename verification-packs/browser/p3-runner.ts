import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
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
import { assertIsolatedLoopbackBoundary } from './p3-manifest';

export interface P3RunParams {
  readonly manifest: ApprovedProfileManifest;
  readonly boundary: ApprovedSandboxBoundary | undefined;
  readonly siteFixturePath: string;
  readonly browserExecutableInSandbox: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly cleanupScratch?: (dir: string) => void;
}

export type P3RunOutcome =
  | {
      readonly kind: 'observation';
      readonly observation: Record<string, unknown>;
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
const EXECUTION_CLAIM_KEYS = [
  'trusted',
  'baseline',
  'samples',
  'browserVersion',
  'browserRuntimeDigest',
  'fixtureBundleDigest',
  'isolationNetworkMode',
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

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p3-loopback-driver.mjs', import.meta.url));
}

function defaultCheckoutRoots(): readonly string[] {
  return [fileURLToPath(new URL('../..', import.meta.url)), process.cwd()];
}

export async function executeP3IsolatedLoopbackRun(params: P3RunParams): Promise<P3RunOutcome> {
  const manifest = validateApprovedProfileManifest(params.manifest);

  const compatibility = assertIsolatedLoopbackBoundary(params.boundary, manifest);
  if (!compatibility.compatible || !params.boundary) {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }
  const boundary = params.boundary;

  if (
    typeof params.browserExecutableInSandbox !== 'string' ||
    !isAbsolute(params.browserExecutableInSandbox) ||
    CONTROL_CHARS.test(params.browserExecutableInSandbox)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
  }

  let canonicalFixturePath: string;
  try {
    if (
      typeof params.siteFixturePath !== 'string' ||
      !isAbsolute(params.siteFixturePath) ||
      CONTROL_CHARS.test(params.siteFixturePath)
    ) {
      return { kind: 'unavailable', reason: 'fixture_unavailable' };
    }
    const fixtureStat = lstatSync(params.siteFixturePath);
    if (fixtureStat.isSymbolicLink() || !fixtureStat.isFile()) {
      return { kind: 'unavailable', reason: 'fixture_unavailable' };
    }
    canonicalFixturePath = realpathSync(params.siteFixturePath);
  } catch {
    return { kind: 'unavailable', reason: 'fixture_unavailable' };
  }

  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  if (
    typeof nodeExecutablePath !== 'string' ||
    !isAbsolute(nodeExecutablePath) ||
    CONTROL_CHARS.test(nodeExecutablePath) ||
    typeof driverScriptPath !== 'string' ||
    !isAbsolute(driverScriptPath) ||
    CONTROL_CHARS.test(driverScriptPath)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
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

  const cleanupScratch =
    params.cleanupScratch ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));

  let scratchDir = '';
  let cleanupFailed = false;
  let outcome: P3RunOutcome;

  try {
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-p3-run-'));
    chmodSync(scratchDir, 0o700);
    const canonicalScratchDir = realpathSync(scratchDir);

    const launchOutcome = await boundary.runBounded({
      executablePath: nodeExecutablePath,
      args: [
        driverScriptPath,
        '--mode=execute',
        '--browser-bin',
        params.browserExecutableInSandbox,
        '--site-fixture-path',
        canonicalFixturePath,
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
      } else if (
        parsed['trusted'] !== true ||
        !isPlainRecord(parsed['baseline']) ||
        !Array.isArray(parsed['samples'])
      ) {
        outcome = { kind: 'unknown', reason: 'untrusted_observation' };
      } else {
        outcome = { kind: 'observation', observation: parsed };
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
