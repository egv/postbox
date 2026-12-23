import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  ApprovedProfileManifest,
  ApprovedSandboxBoundary,
} from '../../src/adapters/verification-profiles';
import {
  isUnavailableVerificationReason,
  isUnknownVerificationReason,
  type UnavailableVerificationReason,
  type UnknownVerificationReason,
} from '../../src/domain/verification';
import { evaluateP4Execution, type P4EvidenceReport } from './p4-evidence';
import {
  assertAndroidSpecialistBoundary,
  validateP4ManifestBindings,
  type P4ValidatedManifestBindings,
} from './p4-manifest';

export type P4DiagnosticCode =
  | 'scratch_cleanup_failed'
  | 'emulator_teardown_failed'
  | 'adb_server_teardown_failed'
  | 'unexpected_driver_error';

export interface P4RunParams {
  readonly manifest: ApprovedProfileManifest;
  readonly boundary: ApprovedSandboxBoundary;
  readonly fixturePath: string;
  readonly emulatorExecutableInSandbox: string;
  readonly adbExecutableInSandbox: string;
  readonly avdImagePathInSandbox: string;
  readonly libraryDirInSandbox?: string;
  readonly scratchBaseDir?: string;
  readonly checkoutRoots?: readonly string[];
  readonly nodeExecutablePath?: string;
  readonly driverScriptPath?: string;
  readonly cleanupScratch?: (dir: string) => void;
}

export type P4RunOutcome =
  | {
      readonly kind: 'observation';
      readonly observation: Record<string, unknown>;
      readonly report: P4EvidenceReport;
      readonly diagnosticCode?: P4DiagnosticCode;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: UnavailableVerificationReason;
      readonly diagnosticCode?: P4DiagnosticCode;
    }
  | {
      readonly kind: 'unknown';
      readonly reason: UnknownVerificationReason;
      readonly diagnosticCode?: P4DiagnosticCode;
    };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ALLOWED_DRIVER_DIAGNOSTICS = new Set<P4DiagnosticCode>([
  'emulator_teardown_failed',
  'adb_server_teardown_failed',
  'unexpected_driver_error',
]);
const ALLOWED_DRIVER_TEARDOWN_DIAGNOSTICS = new Set<P4DiagnosticCode>([
  'emulator_teardown_failed',
  'adb_server_teardown_failed',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
  return fileURLToPath(new URL('./scripts/p4-android-driver.mjs', import.meta.url));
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  return isPlainRecord(parsed) ? parsed : null;
}

function extractDriverTeardownDiagnostic(parsed: Record<string, unknown>):
  | { readonly ok: false }
  | {
      readonly ok: true;
      readonly observation: Record<string, unknown>;
      readonly diagnosticCode?: P4DiagnosticCode;
    } {
  if (!Object.prototype.hasOwnProperty.call(parsed, 'diagnosticCode')) {
    return { ok: true, observation: parsed };
  }
  const rawCode = parsed['diagnosticCode'];
  if (
    typeof rawCode !== 'string' ||
    !ALLOWED_DRIVER_TEARDOWN_DIAGNOSTICS.has(rawCode as P4DiagnosticCode)
  ) {
    return { ok: false };
  }
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== 'diagnosticCode') {
      clean[key] = value;
    }
  }
  return { ok: true, observation: clean, diagnosticCode: rawCode as P4DiagnosticCode };
}

function tryExtractRetainedAssertionFailure(
  stdout: string,
  bindings: P4ValidatedManifestBindings,
): {
  readonly observation: Record<string, unknown>;
  readonly report: P4EvidenceReport;
  readonly diagnosticCode?: P4DiagnosticCode;
} | null {
  const parsed = parseJsonObject(stdout);
  if (
    !parsed ||
    parsed['unavailable'] !== undefined ||
    parsed['unknown'] !== undefined ||
    parsed['ready'] !== undefined ||
    parsed['outcome'] !== undefined
  ) {
    return null;
  }
  const stripped = extractDriverTeardownDiagnostic(parsed);
  if (!stripped.ok) return null;
  const expectedSerial = `emulator-${bindings.emulatorPort}`;
  if (stripped.observation['observedDeviceSerial'] !== expectedSerial) {
    return null;
  }
  const report = evaluateP4Execution({
    checkId: bindings.manifest.checkId,
    profileVersion: bindings.manifest.profileVersion,
    profileDigest: bindings.manifest.profileDigest,
    inputsDigest: bindings.manifest.inputsDigest,
    expectedPins: bindings.pins,
    observation: stripped.observation,
  });
  if (report.classification.isRetainedProductFailure) {
    return stripped.diagnosticCode
      ? { observation: stripped.observation, report, diagnosticCode: stripped.diagnosticCode }
      : { observation: stripped.observation, report };
  }
  return null;
}

export async function executeP4IsolatedAndroidRun(params: P4RunParams): Promise<P4RunOutcome> {
  let bindings: P4ValidatedManifestBindings;
  try {
    bindings = validateP4ManifestBindings(params.manifest);
  } catch {
    return { kind: 'unknown', reason: 'contradictory_observation' };
  }

  const { manifest, scopedAdbPort, pins } = bindings;

  if (!assertAndroidSpecialistBoundary(params.boundary, manifest).compatible) {
    return { kind: 'unavailable', reason: 'sandbox_denied' };
  }

  if (
    typeof params.emulatorExecutableInSandbox !== 'string' ||
    !isAbsolute(params.emulatorExecutableInSandbox) ||
    CONTROL_CHARS.test(params.emulatorExecutableInSandbox) ||
    typeof params.adbExecutableInSandbox !== 'string' ||
    !isAbsolute(params.adbExecutableInSandbox) ||
    CONTROL_CHARS.test(params.adbExecutableInSandbox) ||
    typeof params.avdImagePathInSandbox !== 'string' ||
    !isAbsolute(params.avdImagePathInSandbox) ||
    CONTROL_CHARS.test(params.avdImagePathInSandbox)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
  }

  if (
    params.libraryDirInSandbox !== undefined &&
    (typeof params.libraryDirInSandbox !== 'string' ||
      !isAbsolute(params.libraryDirInSandbox) ||
      CONTROL_CHARS.test(params.libraryDirInSandbox))
  ) {
    return { kind: 'unavailable', reason: 'dependency_unavailable' };
  }

  const canonicalFixturePath = resolveCanonicalRegularFile(params.fixturePath);
  if (canonicalFixturePath === null) {
    return { kind: 'unavailable', reason: 'fixture_unavailable' };
  }

  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  if (
    typeof nodeExecutablePath !== 'string' ||
    !isAbsolute(nodeExecutablePath) ||
    CONTROL_CHARS.test(nodeExecutablePath)
  ) {
    return { kind: 'unavailable', reason: 'runtime_unavailable' };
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
  let outcome: P4RunOutcome;

  try {
    scratchDir = mkdtempSync(join(scratchBase, 'postbox-p4-run-'));
    chmodSync(scratchDir, 0o700);
    const canonicalScratchDir = realpathSync(scratchDir);

    const args = [
      canonicalDriverPath,
      '--mode=run',
      '--emulator-bin',
      params.emulatorExecutableInSandbox,
      '--adb-bin',
      params.adbExecutableInSandbox,
      '--avd-image',
      params.avdImagePathInSandbox,
      '--fixture-path',
      canonicalFixturePath,
      '--scratch-dir',
      '/work',
    ];
    if (params.libraryDirInSandbox !== undefined) {
      args.push('--library-dir', params.libraryDirInSandbox);
    }

    const launchOutcome = await params.boundary.runBounded({
      executablePath: nodeExecutablePath,
      args,
      readOnlyFiles: [canonicalDriverPath, canonicalFixturePath],
      cwd: canonicalScratchDir,
      env: Object.freeze({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: '/work',
        TMPDIR: '/work',
        ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1',
        ANDROID_ADB_SERVER_PORT: String(scopedAdbPort),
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
      const retained =
        launchOutcome.kind === 'exited' && !launchOutcome.outputTruncated
          ? tryExtractRetainedAssertionFailure(launchOutcome.stdout, bindings)
          : null;
      outcome = retained
        ? {
            kind: 'observation',
            observation: retained.observation,
            report: retained.report,
            ...(retained.diagnosticCode ? { diagnosticCode: retained.diagnosticCode } : {}),
          }
        : { kind: 'unknown', reason: 'contradictory_observation' };
    } else if (launchOutcome.kind === 'spawn_error') {
      const reason: UnavailableVerificationReason =
        launchOutcome.code === 'EACCES' || launchOutcome.code === 'EPERM'
          ? 'sandbox_denied'
          : 'runtime_unavailable';
      outcome = { kind: 'unavailable', reason };
    } else if (launchOutcome.outputTruncated) {
      outcome = { kind: 'unknown', reason: 'contradictory_observation' };
    } else if (launchOutcome.timedOut) {
      const retained = tryExtractRetainedAssertionFailure(launchOutcome.stdout, bindings);
      if (retained) {
        outcome = {
          kind: 'observation',
          observation: retained.observation,
          report: retained.report,
          ...(retained.diagnosticCode ? { diagnosticCode: retained.diagnosticCode } : {}),
        };
      } else if (launchOutcome.stdout.trim().length === 0) {
        outcome = { kind: 'unavailable', reason: 'execution_timed_out' };
      } else {
        outcome = { kind: 'unknown', reason: 'contradictory_observation' };
      }
    } else if (launchOutcome.exitCode !== 0 || launchOutcome.signal !== null) {
      const retained = tryExtractRetainedAssertionFailure(launchOutcome.stdout, bindings);
      outcome = retained
        ? {
            kind: 'observation',
            observation: retained.observation,
            report: retained.report,
            ...(retained.diagnosticCode ? { diagnosticCode: retained.diagnosticCode } : {}),
          }
        : { kind: 'unknown', reason: 'contradictory_observation' };
    } else {
      const parsed = parseJsonObject(launchOutcome.stdout);
      if (!parsed) {
        outcome = { kind: 'unknown', reason: 'untrusted_observation' };
      } else if (parsed['unavailable'] !== undefined) {
        const keys = Object.keys(parsed);
        if (
          parsed['unavailable'] !== true ||
          keys.length !== 2 ||
          !keys.includes('unavailable') ||
          !keys.includes('reason')
        ) {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        } else {
          const reason = parsed['reason'];
          outcome = isUnavailableVerificationReason(reason)
            ? { kind: 'unavailable', reason }
            : { kind: 'unknown', reason: 'contradictory_observation' };
        }
      } else if (parsed['unknown'] !== undefined) {
        const keys = Object.keys(parsed);
        const hasDiag = Object.prototype.hasOwnProperty.call(parsed, 'diagnosticCode');
        const expectedLen = hasDiag ? 3 : 2;
        const diagVal = parsed['diagnosticCode'];
        const diagValid =
          !hasDiag ||
          (typeof diagVal === 'string' &&
            ALLOWED_DRIVER_DIAGNOSTICS.has(diagVal as P4DiagnosticCode));
        if (
          parsed['unknown'] !== true ||
          keys.length !== expectedLen ||
          !keys.includes('unknown') ||
          !keys.includes('reason') ||
          !diagValid
        ) {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        } else {
          const reason = parsed['reason'];
          if (!isUnknownVerificationReason(reason)) {
            outcome = { kind: 'unknown', reason: 'contradictory_observation' };
          } else {
            outcome = hasDiag
              ? {
                  kind: 'unknown',
                  reason,
                  diagnosticCode: diagVal as P4DiagnosticCode,
                }
              : { kind: 'unknown', reason };
          }
        }
      } else if (parsed['ready'] !== undefined || parsed['outcome'] !== undefined) {
        outcome = { kind: 'unknown', reason: 'contradictory_observation' };
      } else {
        const stripped = extractDriverTeardownDiagnostic(parsed);
        const expectedSerial = `emulator-${bindings.emulatorPort}`;
        if (!stripped.ok || stripped.observation['observedDeviceSerial'] !== expectedSerial) {
          outcome = { kind: 'unknown', reason: 'contradictory_observation' };
        } else {
          const report = evaluateP4Execution({
            checkId: manifest.checkId,
            profileVersion: manifest.profileVersion,
            profileDigest: manifest.profileDigest,
            inputsDigest: manifest.inputsDigest,
            expectedPins: pins,
            observation: stripped.observation,
          });
          if (stripped.diagnosticCode) {
            outcome = report.classification.isRetainedProductFailure
              ? {
                  kind: 'observation',
                  observation: stripped.observation,
                  report,
                  diagnosticCode: stripped.diagnosticCode,
                }
              : { kind: 'unknown', reason: 'contradictory_observation' };
          } else if (
            report.classification.outcome === 'pass' ||
            report.classification.outcome === 'assertion_failure'
          ) {
            outcome = { kind: 'observation', observation: stripped.observation, report };
          } else {
            outcome = {
              kind: 'unknown',
              reason: isUnknownVerificationReason(report.classification.reason)
                ? report.classification.reason
                : 'contradictory_observation',
            };
          }
        }
      }
    }
  } catch {
    outcome = { kind: 'unknown', reason: 'contradictory_observation' };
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
    if (outcome.kind === 'observation' && outcome.report.classification.isRetainedProductFailure) {
      return {
        ...outcome,
        diagnosticCode: 'scratch_cleanup_failed',
      };
    }
    return {
      kind: 'unknown',
      reason: 'contradictory_observation',
      diagnosticCode: 'scratch_cleanup_failed',
    };
  }
  return outcome;
}
