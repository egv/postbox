import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
} from '../../src/adapters/verification-profiles';
import {
  isUnavailableVerificationReason,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import { evaluateP2Execution, type P2GherkinDependencySpec } from './p2-evidence';
import { assertP2IsolationBoundary, validateP2ApprovedManifest } from './p2-manifest';

export interface P2RunParams {
  readonly manifest: ApprovedProfileManifest;
  readonly boundary: ApprovedSandboxBoundary;
  readonly fixturePath: string;
  readonly pythonExecutablePath: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly driverScriptPath?: string;
  readonly cleanupScratch?: (dir: string) => void;
}

export type P2RunOutcome =
  | {
      readonly kind: 'observation';
      readonly observation: Record<string, unknown>;
      readonly diagnosticCode?: 'scratch_cleanup_failed';
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UnavailableVerificationReason;
      readonly diagnosticCode?: 'scratch_cleanup_failed';
    }
  | {
      readonly kind: 'unknown';
      readonly reason: UnknownVerificationReason;
      readonly diagnosticCode?: 'scratch_cleanup_failed';
    };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ALLOWED_UNAVAILABLE_KEYS = new Set(['unavailable', 'reason']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnexpectedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).some((key) => !allowed.has(key));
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

function canonicalJson(value: unknown): string {
  const normalizeValue = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalizeValue);
    if (isPlainRecord(item)) {
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, normalizeValue(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalizeValue(value));
}

function defaultDriverScriptPath(): string {
  return fileURLToPath(new URL('./scripts/p2-specguard-driver.py', import.meta.url));
}

function defaultCheckoutRoots(): readonly string[] {
  return [fileURLToPath(new URL('../..', import.meta.url)), process.cwd()];
}

function resolveCanonicalRegularFile(filePath: string): string | null {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    !isAbsolute(filePath) ||
    CONTROL_CHARS.test(filePath) ||
    filePath.endsWith('/') ||
    filePath.includes('\\') ||
    filePath !== normalize(filePath)
  ) {
    return null;
  }
  const parts = filePath.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) return null;
  try {
    let current = '';
    for (let i = 0; i < parts.length; i += 1) {
      current = `${current}/${parts[i]}`;
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return null;
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
    }
    const canonical = realpathSync(filePath);
    return canonical === filePath ? canonical : null;
  } catch {
    return null;
  }
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function evaluateObservationPayload(
  manifest: ApprovedProfileManifest,
  parsed: Record<string, unknown>,
) {
  const inputs = manifest.inputs as Record<string, unknown>;
  return evaluateP2Execution({
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    expectedFixtureDigest: inputs['fixtureDigest'] as string,
    expectedPythonVersion: inputs['pythonVersion'] as string,
    expectedPythonRuntimeDigest: inputs['pythonRuntimeDigest'] as string,
    expectedGherkinDependencies: inputs[
      'gherkinDependencies'
    ] as readonly P2GherkinDependencySpec[],
    observation: parsed,
  });
}

export async function executeP2IsolatedSpecGuardRun(params: P2RunParams): Promise<P2RunOutcome> {
  let manifest: ApprovedProfileManifest;
  try {
    manifest = validateP2ApprovedManifest(params.manifest);
  } catch {
    return { kind: 'unknown', reason: 'contradictory_observation' };
  }

  if (!assertP2IsolationBoundary(params.boundary, manifest).ok) {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }

  if (
    typeof params.pythonExecutablePath !== 'string' ||
    !isAbsolute(params.pythonExecutablePath) ||
    CONTROL_CHARS.test(params.pythonExecutablePath)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
  }

  const canonicalFixturePath = resolveCanonicalRegularFile(params.fixturePath);
  if (canonicalFixturePath === null) {
    return { kind: 'unavailable', reason: 'fixture_unavailable' };
  }

  const driverScriptPath = params.driverScriptPath ?? defaultDriverScriptPath();
  const canonicalDriverPath = resolveCanonicalRegularFile(driverScriptPath);
  if (canonicalDriverPath === null) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
  }

  let scratchBase: string;
  try {
    scratchBase = realpathSync(params.scratchBaseDir ?? tmpdir());
  } catch {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }

  const fixtureDir = dirname(canonicalFixturePath);
  if (isPathInside(fixtureDir, scratchBase)) {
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
  let launchStarted = false;
  let isVerifiedAssertionFailure = false;
  let outcome: P2RunOutcome;

  try {
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-p2-run-'));
    chmodSync(scratchDir, 0o700);
    const canonicalScratchDir = realpathSync(scratchDir);

    launchStarted = true;
    const launchOutcome = await params.boundary.runBounded({
      executablePath: params.pythonExecutablePath,
      args: [
        canonicalDriverPath,
        '--mode=run',
        '--fixture-path',
        canonicalFixturePath,
        '--scratch-dir',
        '/work',
      ],
      readOnlyFiles: [canonicalDriverPath, canonicalFixturePath],
      cwd: canonicalScratchDir,
      env: Object.freeze({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: '/work',
        TMPDIR: '/work',
        PYTHONDONTWRITEBYTECODE: '1',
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
      // Unreaped processes must fail closed as nonretryable unknown.
      outcome = { kind: 'unknown', reason: 'contradictory_observation' };
    } else if (launchOutcome.kind === 'spawn_error') {
      const reason: UnavailableVerificationReason =
        launchOutcome.code === 'EACCES' || launchOutcome.code === 'EPERM'
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      outcome = { kind: 'unavailable', reason };
    } else if (launchOutcome.timedOut) {
      outcome = { kind: 'unavailable', reason: 'execution_timed_out' };
    } else if (launchOutcome.outputTruncated) {
      outcome = { kind: 'unknown', reason: 'untrusted_observation' };
    } else if (launchOutcome.exitCode !== 0 || launchOutcome.signal !== null) {
      // Preserve a verified completed assertion failure even on non-zero exit;
      // contain any other abnormal exit (including pass claims) as nonretryable unknown.
      const parsed = launchOutcome.signal === null ? parseJsonObject(launchOutcome.stdout) : null;
      if (parsed !== null && parsed['unavailable'] === undefined) {
        const evaluated = evaluateObservationPayload(manifest, parsed);
        if (evaluated.classification.outcome === 'assertion_failure') {
          isVerifiedAssertionFailure = true;
          outcome = { kind: 'observation', observation: parsed };
        } else {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        }
      } else {
        outcome = { kind: 'unknown', reason: 'contradictory_observation' };
      }
    } else {
      const parsed = parseJsonObject(launchOutcome.stdout);
      if (parsed === null) {
        outcome = { kind: 'unknown', reason: 'untrusted_observation' };
      } else if (parsed['unavailable'] !== undefined) {
        if (
          parsed['unavailable'] !== true ||
          hasUnexpectedKeys(parsed, ALLOWED_UNAVAILABLE_KEYS) ||
          !isUnavailableVerificationReason(parsed['reason'])
        ) {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        } else {
          outcome = { kind: 'unavailable', reason: parsed['reason'] };
        }
      } else if (parsed['diagnosticCode'] === 'scratch_cleanup_failed') {
        if (parsed['unknown'] === true) {
          outcome = {
            kind: 'unknown',
            reason: 'contradictory_observation',
            diagnosticCode: 'scratch_cleanup_failed',
          };
        } else {
          const observationWithoutDiagnostic = { ...parsed };
          delete observationWithoutDiagnostic['diagnosticCode'];
          const evaluated = evaluateObservationPayload(manifest, observationWithoutDiagnostic);
          if (evaluated.classification.outcome === 'assertion_failure') {
            isVerifiedAssertionFailure = true;
            outcome = {
              kind: 'observation',
              observation: observationWithoutDiagnostic,
              diagnosticCode: 'scratch_cleanup_failed',
            };
          } else {
            outcome = {
              kind: 'unknown',
              reason: 'contradictory_observation',
              diagnosticCode: 'scratch_cleanup_failed',
            };
          }
        }
      } else if (parsed['ready'] !== undefined || parsed['outcome'] !== undefined) {
        outcome = { kind: 'unknown', reason: 'contradictory_observation' };
      } else {
        const evaluated = evaluateObservationPayload(manifest, parsed);
        if (evaluated.classification.outcome === 'pass') {
          outcome = { kind: 'observation', observation: parsed };
        } else if (evaluated.classification.outcome === 'assertion_failure') {
          isVerifiedAssertionFailure = true;
          outcome = { kind: 'observation', observation: parsed };
        } else {
          outcome = {
            kind: 'unknown',
            reason:
              evaluated.classification.outcome === 'unknown'
                ? (evaluated.classification.reason as UnknownVerificationReason)
                : 'contradictory_observation',
          };
        }
      }
    }
  } catch (err) {
    if (!launchStarted) {
      const reason: UnavailableVerificationReason =
        isErrno(err) && (err.code === 'EACCES' || err.code === 'EPERM')
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      outcome = { kind: 'unavailable', reason };
    } else {
      // Unexpected exception after launch started fails closed as nonretryable unknown.
      outcome = { kind: 'unknown', reason: 'contradictory_observation' };
    }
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
    if (isVerifiedAssertionFailure && outcome.kind === 'observation') {
      return { ...outcome, diagnosticCode: 'scratch_cleanup_failed' };
    }
    return {
      kind: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'scratch_cleanup_failed',
    };
  }
  return outcome;
}
