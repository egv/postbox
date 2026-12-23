import Ajv from 'ajv';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fsHooks: {
  onCloseSync?: (fd: number, realCloseSync: (fd: number) => void) => void;
  onOpenSync?: (
    args: Parameters<typeof import('node:fs').openSync>,
    realOpenSync: typeof import('node:fs').openSync,
  ) => number;
  onReadSync?: () => void;
} = {};

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    closeSync: (fd: number) => {
      if (fsHooks.onCloseSync) {
        fsHooks.onCloseSync(fd, actual.closeSync);
        return;
      }
      actual.closeSync(fd);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (fsHooks.onOpenSync) {
        return fsHooks.onOpenSync(args, actual.openSync);
      }
      return actual.openSync(...args);
    },
    readSync: (...args: Parameters<typeof actual.readSync>) => {
      if (fsHooks.onReadSync) {
        fsHooks.onReadSync();
      }
      return actual.readSync(...args);
    },
  };
});

import {
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  resolveCheckReadinessStatus,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProfileProbeResult,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { sharedSchemaDefinitions } from '../../../src/contracts/shared';
import {
  P4_CHECK_ID,
  P4_DEFAULT_SANDBOX_BOUNDARY,
  createP4ApprovedManifest,
  createP4ProbeRegistry,
  createP4TrustedPackConfig,
  getP4SyntheticFixture,
  installP4PackManifest,
  probeP4AndroidReadiness,
  runP4AndroidSpecialistCheck,
  type P4EvidenceReport,
  type P4PinnedLibrary,
  type P4TrustedPackConfig,
} from '../../../verification-packs/android';

const EMULATOR_VERSION = '35.1.21';
const EMULATOR_DIGEST = '1'.repeat(64);
const ADB_DIGEST = '5'.repeat(64);
const AVD_IMAGE_DIGEST = '2'.repeat(64);
const AVD_NAME = 'p4-synthetic-avd';
const EMULATOR_PORT = 5554;
const EXPECTED_SERIAL = `emulator-${EMULATOR_PORT}`;
const INSTRUMENTATION_COMPONENT =
  'synthetic.fixture.p4/synthetic.fixture.p4.P4FixtureInstrumentation';
const SCOPED_ADB_PORT = 15554;
const EMULATOR_BIN = '/opt/android-sdk/emulator/emulator';
const ADB_BIN = '/opt/android-sdk/platform-tools/adb';
const AVD_IMAGE_PATH = '/opt/android-sdk/avd/system.img';
const LIBRARY_DIR = '/opt/android-sdk/emulator/lib64';
const PROBE_FIXTURE_PATH = '/opt/android-sdk/fixtures/p4-known-ready.json';
const POLICY_DIGEST = 'a'.repeat(64);
const REQUIRED_CHECKS_DIGEST = 'b'.repeat(64);
const BASE_SHA = 'c'.repeat(40);
const CANDIDATE_SHA = 'd'.repeat(40);

const REQUIRED_LIBS: readonly P4PinnedLibrary[] = Object.freeze([
  Object.freeze({ name: 'libc++.so', version: '17.0.6', digest: '3'.repeat(64) }),
  Object.freeze({ name: 'libvulkan.so.1', version: '1.3.280', digest: '4'.repeat(64) }),
]);

const ajv = new Ajv({
  strict: false,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
  validateFormats: false,
});
ajv.addSchema({ $id: 'urn:test:p4-acceptance-shared', $defs: sharedSchemaDefinitions });

afterEach(() => {
  delete fsHooks.onCloseSync;
  delete fsHooks.onOpenSync;
  delete fsHooks.onReadSync;
});

function assertValidVerificationCheckResult(value: unknown): void {
  const validate = ajv.getSchema('urn:test:p4-acceptance-shared#/$defs/VerificationCheckResult');
  if (!validate) throw new Error('Missing VerificationCheckResult schema');
  const ok = validate(value);
  expect(ok, JSON.stringify(validate.errors ?? [])).toBe(true);
}

function toCheckResult(report: P4EvidenceReport) {
  return {
    target: {
      kind: 'candidate',
      scopeId: 'scope-p4',
      runId: 'run-p4',
      taskId: 'task-p4',
      workAttempt: 1,
      originalProducerMemberId: 'member-p4',
      originalProducerUserId: 'user-p4',
      baseSha: BASE_SHA,
      commitSha: CANDIDATE_SHA,
      treeSha: 'f'.repeat(40),
      sourceDigest: '0'.repeat(64),
    },
    stage: 'work',
    checkId: report.checkId,
    profileVersion: report.profileVersion,
    profileDigest: report.profileDigest,
    policyDigest: POLICY_DIGEST,
    inputDigest: report.inputsDigest,
    assignmentGeneration: 1,
    requiredChecksDigest: REQUIRED_CHECKS_DIGEST,
    evidenceDigest: report.evidenceDigest,
    outcome: report.classification.outcome,
    reason: report.classification.reason,
  };
}

function makeManifest(fixtureName: 'known_ready' | 'assertion_failing'): ApprovedProfileManifest {
  const fixture = getP4SyntheticFixture(fixtureName);
  return createP4ApprovedManifest({
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    adbDigest: ADB_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    avdName: AVD_NAME,
    emulatorPort: EMULATOR_PORT,
    instrumentationComponent: INSTRUMENTATION_COMPONENT,
    requiredLibraries: REQUIRED_LIBS,
    scopedAdbPort: SCOPED_ADB_PORT,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  });
}

function makeObservation(
  fixtureName: 'known_ready' | 'assertion_failing',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const fixture = getP4SyntheticFixture(fixtureName);
  return {
    trusted: true,
    emulatorVersion: EMULATOR_VERSION,
    emulatorDigest: EMULATOR_DIGEST,
    avdImageDigest: AVD_IMAGE_DIGEST,
    requiredLibraries: REQUIRED_LIBS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    emulatorBooted: true,
    bootElapsedMs: 1200,
    scopedPrivateAdb: true,
    hostAdbAccessed: false,
    physicalOrSharedDeviceAttached: false,
    observedDeviceSerial: EXPECTED_SERIAL,
    observedDeviceCount: 1,
    fixtureReady: true,
    assertions: fixture.payload.assertions.map((entry) => ({
      assertionId: entry.assertionId,
      passed: entry.fixtureValue === entry.expected,
      expected: entry.expected,
      actual: entry.fixtureValue,
    })),
    ...overrides,
  };
}

function makeSpecialistBoundary(
  launchImpl?: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
  overrides: Partial<ApprovedSandboxBoundary> = {},
): ApprovedSandboxBoundary {
  return {
    id: P4_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['loopback_isolated'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 4096,
    maxCpus: 4,
    maxPidsLimit: 256,
    maxOutputBytes: 128 * 1024,
    runBounded:
      launchImpl ??
      (async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify(makeObservation('known_ready')),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      })),
    ...overrides,
  };
}

function withTempWorkspace(
  fn: (dirs: {
    root: string;
    manifestDir: string;
    scratchBase: string;
    checkoutDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p4-accept-')));
  const manifestDir = join(root, 'profiles');
  const scratchBase = join(root, 'scratch');
  const checkoutDir = join(root, 'checkout');
  mkdirSync(manifestDir);
  mkdirSync(scratchBase);
  mkdirSync(checkoutDir);
  const cleanup = () => {
    rmSync(root, { recursive: true, force: true });
  };
  return Promise.resolve()
    .then(() => fn({ root, manifestDir, scratchBase, checkoutDir }))
    .finally(cleanup);
}

describe('P4 Android specialist pack acceptance (portable deterministic suite)', () => {
  it('installs manifest into #79 catalog, probes readiness, and resolves ready / temporarily_unavailable / unconfigured_profile', async () => {
    await withTempWorkspace(async ({ manifestDir, scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      installP4PackManifest(manifestDir, 'android-p4.json', manifest);
      const readyBoundary = makeSpecialistBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const registry = createP4ProbeRegistry({
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        probeFixturePath: PROBE_FIXTURE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        boundary: readyBoundary,
      });
      const catalog = loadApprovedProfileCatalog(manifestDir, registry);
      const loaded = catalog.get(P4_CHECK_ID);
      expect(loaded?.profileDigest).toBe(manifest.profileDigest);

      const now = new Date('2026-12-21T12:00:00.000Z');
      const readyConfig = createP4TrustedPackConfig({
        manifest: loaded!,
        boundary: readyBoundary,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        probeFixturePath: PROBE_FIXTURE_PATH,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      });

      const probeReady = await probeP4AndroidReadiness(readyConfig);
      expect(probeReady.status).toBe('ready');
      expect(probeReady.outcome).toBe('pass');
      expect(probeReady.isFailClosed).toBe(false);

      const probeMap = new Map<string, ProfileProbeResult>([[P4_CHECK_ID, probeReady]]);
      const resolvedReady = resolveCheckReadinessStatus(P4_CHECK_ID, catalog, probeMap, { now });
      expect(resolvedReady.status).toBe('ready');
      expect(resolvedReady.failClosed).toBe(false);

      const bwrapBoundary = createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY);
      const bwrapConfig: P4TrustedPackConfig = {
        ...readyConfig,
        boundary: bwrapBoundary,
      };
      const probeDenied = await probeP4AndroidReadiness(bwrapConfig);
      expect(probeDenied.status).toBe('unready');
      expect(probeDenied.outcome).toBe('unavailable');
      expect(probeDenied.reason).toBe('sandbox_denied');
      expect(probeDenied.isFailClosed).toBe(true);

      const deniedMap = new Map<string, ProfileProbeResult>([[P4_CHECK_ID, probeDenied]]);
      const resolvedDenied = resolveCheckReadinessStatus(P4_CHECK_ID, catalog, deniedMap, { now });
      expect(resolvedDenied).toEqual({
        status: 'temporarily_unavailable',
        checkId: P4_CHECK_ID,
        reason: 'sandbox_denied',
        waitable: true,
        failClosed: true,
      });

      const resolvedMissing = resolveCheckReadinessStatus(
        'android.unknown-profile',
        catalog,
        probeMap,
        { now },
      );
      expect(resolvedMissing).toEqual({
        status: 'unconfigured_profile',
        checkId: 'android.unknown-profile',
        reason: 'unconfigured_profile',
        waitable: false,
        failClosed: true,
      });
    });
  });

  it('validates healthy pass and assertion_failure reports against #79 VerificationCheckResult Ajv schema', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const passRes = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('known_ready'),
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(makeObservation('known_ready')),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(passRes.runOutcome.kind).toBe('observation');
      expect(passRes.report.classification.outcome).toBe('pass');
      expect(passRes.report.classification.isTrustedPass).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(passRes.report));

      const failRes = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('assertion_failing'),
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: JSON.stringify(makeObservation('assertion_failing')),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(failRes.runOutcome.kind).toBe('observation');
      expect(failRes.report.classification.outcome).toBe('assertion_failure');
      expect(failRes.report.classification.isRetainedProductFailure).toBe(true);
      expect(failRes.report.classification.isTrustedPass).toBe(false);
      assertValidVerificationCheckResult(toCheckResult(failRes.report));
    });
  });

  it('prevents readiness and reports typed unavailable reasons for missing library, denied socket, boot failure, missing device/fixture, incompatible boundary, and scratch-in-checkout', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');

      for (const reason of [
        'dependency_unavailable',
        'sandbox_denied',
        'runtime_unavailable',
        'fixture_unavailable',
      ] as const) {
        const probeRes = await probeP4AndroidReadiness(
          createP4TrustedPackConfig({
            manifest,
            boundary: makeSpecialistBoundary(async () => ({
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: false, outcome: 'unavailable', reason }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            })),
            emulatorExecutableInSandbox: EMULATOR_BIN,
            adbExecutableInSandbox: ADB_BIN,
            avdImageInSandbox: AVD_IMAGE_PATH,
            libraryDirInSandbox: LIBRARY_DIR,
            probeFixturePath: PROBE_FIXTURE_PATH,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
            now: () => now,
          }),
        );
        expect(probeRes.status, reason).toBe('unready');
        expect(probeRes.outcome, reason).toBe('unavailable');
        expect(probeRes.reason, reason).toBe(reason);

        const runRes = await runP4AndroidSpecialistCheck(
          createP4TrustedPackConfig({
            manifest,
            boundary: makeSpecialistBoundary(async () => ({
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ unavailable: true, reason }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            })),
            emulatorExecutableInSandbox: EMULATOR_BIN,
            adbExecutableInSandbox: ADB_BIN,
            avdImageInSandbox: AVD_IMAGE_PATH,
            libraryDirInSandbox: LIBRARY_DIR,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
          }),
        );
        expect(runRes.runOutcome, reason).toEqual({ kind: 'unavailable', reason });
        expect(runRes.report.classification.outcome, reason).toBe('unavailable');
        expect(runRes.report.classification.reason, reason).toBe(reason);
        assertValidVerificationCheckResult(toCheckResult(runRes.report));
      }

      let launched = false;
      const bwrapRun = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(bwrapRun.runOutcome).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(bwrapRun.report.classification.reason).toBe('sandbox_denied');

      const missingBoundaryProbe = await probeP4AndroidReadiness({
        manifest,
        boundary: undefined as unknown as ApprovedSandboxBoundary,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      });
      expect(missingBoundaryProbe.status).toBe('unready');
      expect(missingBoundaryProbe.outcome).toBe('unavailable');
      expect(missingBoundaryProbe.reason).toBe('sandbox_denied');

      const checkoutScratchRun = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => {
            launched = true;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(makeObservation('known_ready')),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: checkoutDir,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(checkoutScratchRun.runOutcome).toEqual({
        kind: 'unavailable',
        reason: 'sandbox_denied',
      });
      expect(launched).toBe(false);
    });
  });

  it('fails closed as unknown on mismatched pins, host/shared device claims, tampered read-only fixture, in-flight config mutation, cleanup failure, and contradictory probe output without leaking paths or secrets', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');
      const secretMarker = 'SECRET_CREDENTIAL_TOKEN_VALUE';

      const badObservations: readonly {
        readonly label: string;
        readonly payload: Record<string, unknown>;
      }[] = [
        {
          label: 'unapproved emulator digest',
          payload: makeObservation('known_ready', { emulatorDigest: 'f'.repeat(64) }),
        },
        {
          label: 'mismatched library version',
          payload: makeObservation('known_ready', {
            requiredLibraries: [
              { name: 'libc++.so', version: '99.0.0', digest: '3'.repeat(64) },
              { name: 'libvulkan.so.1', version: '1.3.280', digest: '4'.repeat(64) },
            ],
          }),
        },
        {
          label: 'host adb accessed claim',
          payload: makeObservation('known_ready', { hostAdbAccessed: true }),
        },
        {
          label: 'physical or shared device attached claim',
          payload: makeObservation('known_ready', { physicalOrSharedDeviceAttached: true }),
        },
        {
          label: 'wrong device serial',
          payload: makeObservation('known_ready', { observedDeviceSerial: 'emulator-5588' }),
        },
        {
          label: 'caller-claimed-only pass without trusted observation',
          payload: {
            ready: true,
            note: `${secretMarker} ${scratchBase}`,
          },
        },
      ];

      for (const tc of badObservations) {
        const res = await runP4AndroidSpecialistCheck(
          createP4TrustedPackConfig({
            manifest,
            boundary: makeSpecialistBoundary(async () => ({
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(tc.payload),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            })),
            emulatorExecutableInSandbox: EMULATOR_BIN,
            adbExecutableInSandbox: ADB_BIN,
            avdImageInSandbox: AVD_IMAGE_PATH,
            libraryDirInSandbox: LIBRARY_DIR,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
          }),
        );
        expect(res.runOutcome.kind, tc.label).toBe('unknown');
        expect(res.report.classification.outcome, tc.label).toBe('unknown');
        expect(res.report.classification.isTrustedPass, tc.label).toBe(false);
        const serialized = JSON.stringify(res);
        expect(serialized, tc.label).not.toContain(secretMarker);
        expect(serialized, tc.label).not.toContain(scratchBase);
        assertValidVerificationCheckResult(toCheckResult(res.report));
      }

      // Contradictory probe output fails closed as unready/unknown without leaking secret/path.
      const contradictoryProbe = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ready: true,
              outcome: 'unavailable',
              reason: 'runtime_unavailable',
              detail: `${secretMarker} ${scratchBase}`,
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          probeFixturePath: PROBE_FIXTURE_PATH,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(contradictoryProbe.status).toBe('unready');
      expect(contradictoryProbe.outcome).toBe('unknown');
      expect(contradictoryProbe.isFailClosed).toBe(true);
      expect(JSON.stringify(contradictoryProbe)).not.toContain(secretMarker);
      expect(JSON.stringify(contradictoryProbe)).not.toContain(scratchBase);

      // Probe rejects assertion_failing manifest even if boundary claims ready:true.
      let probeLaunched = false;
      const negFixtureProbe = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest: makeManifest('assertion_failing'),
          boundary: makeSpecialistBoundary(async () => {
            probeLaunched = true;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(negFixtureProbe.status).toBe('unready');
      expect(negFixtureProbe.outcome).toBe('unknown');
      expect(negFixtureProbe.reason).toBe('contradictory_observation');
      expect(probeLaunched).toBe(false);

      // Tampered read-only fixture during execution caught via held O_NOFOLLOW fd + (dev, ino) + SHA-256.
      let observedFixturePath = '';
      const tamperedFixtureRes = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async (spec) => {
            const fixturePath = spec.readOnlyFiles?.find((p) => p.endsWith('p4-known-ready.json'));
            if (!fixturePath) throw new Error('missing fixture path');
            observedFixturePath = fixturePath;
            chmodSync(fixturePath, 0o600);
            unlinkSync(fixturePath);
            writeFileSync(fixturePath, '{"tampered":true}\n', { mode: 0o444 });
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(makeObservation('known_ready')),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(observedFixturePath).not.toBe('');
      expect(existsSync(observedFixturePath)).toBe(false);
      expect(tamperedFixtureRes.runOutcome).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
      });
      expect(tamperedFixtureRes.report.classification.outcome).toBe('unknown');
      expect(tamperedFixtureRes.report.classification.isTrustedPass).toBe(false);

      // In-flight mutation of source inputs after factory capture does not corrupt frozen snapshot.
      const mutableManifest = makeManifest('known_ready');
      const mutableInputs = mutableManifest.inputs as Record<string, unknown>;
      const mutableRoots = [checkoutDir];
      let decoyCalls = 0;
      const decoyBoundary = makeSpecialistBoundary(async () => {
        decoyCalls += 1;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(makeObservation('known_ready')),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const sourceConfig: {
        manifest: ApprovedProfileManifest;
        boundary: ApprovedSandboxBoundary;
        emulatorExecutableInSandbox: string;
        adbExecutableInSandbox: string;
        avdImageInSandbox: string;
        libraryDirInSandbox: string;
        scratchBaseDir: string;
        checkoutRoots: string[];
      } = {
        manifest: mutableManifest,
        boundary: makeSpecialistBoundary(async () => {
          mutableInputs['emulatorDigest'] = 'f'.repeat(64);
          mutableRoots.length = 0;
          sourceConfig.boundary = decoyBoundary;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(makeObservation('known_ready')),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: mutableRoots,
      };
      const frozenConfig = createP4TrustedPackConfig(sourceConfig);
      mutableInputs['avdName'] = 'mutated-avd';
      sourceConfig.boundary = decoyBoundary;
      const mutatedRunRes = await runP4AndroidSpecialistCheck(frozenConfig);
      expect(mutatedRunRes.report.classification.outcome).toBe('pass');
      expect(mutatedRunRes.report.classification.isTrustedPass).toBe(true);
      expect(decoyCalls).toBe(0);

      // Cleanup failure fails closed on pass, while retaining assertion_failure with diagnosticCode.
      const passCleanupFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(makeObservation('known_ready')),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: () => {
            throw new Error('cleanup failed');
          },
        }),
      );
      expect(passCleanupFail.runOutcome.kind).toBe('unknown');
      expect(passCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(passCleanupFail.report.classification.outcome).toBe('unknown');

      const failCleanupFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('assertion_failing'),
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: JSON.stringify(makeObservation('assertion_failing')),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: () => {
            throw new Error('cleanup failed');
          },
        }),
      );
      expect(failCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(failCleanupFail.report.classification.outcome).toBe('assertion_failure');
      expect(failCleanupFail.report.classification.isRetainedProductFailure).toBe(true);
    });
  });

  it('rejects copied or plain configs with compatible decoy boundaries before launch (zero decoy calls)', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');
      let factoryCalls = 0;
      const factoryConfig = createP4TrustedPackConfig({
        manifest,
        boundary: makeSpecialistBoundary(async () => {
          factoryCalls += 1;
          throw new Error('factory boundary must not succeed');
        }),
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      });

      let decoyCalls = 0;
      const sameIdDecoy = makeSpecialistBoundary(async (spec) => {
        decoyCalls += 1;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(
            spec.args.includes('--mode=probe')
              ? { ready: true, evidenceDigest: 'e'.repeat(64) }
              : makeObservation('known_ready'),
          ),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });

      const copiedConfig: P4TrustedPackConfig = { ...factoryConfig, boundary: sameIdDecoy };
      const copiedProbe = await probeP4AndroidReadiness(copiedConfig);
      expect(copiedProbe.status).toBe('unready');
      expect(copiedProbe.outcome).toBe('unknown');
      expect(copiedProbe.reason).toBe('contradictory_observation');
      expect(copiedProbe.offer).toBeUndefined();

      const copiedRun = await runP4AndroidSpecialistCheck(copiedConfig);
      expect(copiedRun.runOutcome.kind).toBe('unknown');
      expect(copiedRun.report.classification.outcome).toBe('unknown');
      expect(copiedRun.report.classification.isTrustedPass).toBe(false);

      const plainConfig: P4TrustedPackConfig = {
        manifest,
        boundary: sameIdDecoy,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      };
      const plainProbe = await probeP4AndroidReadiness(plainConfig);
      expect(plainProbe.status).toBe('unready');
      expect(plainProbe.outcome).toBe('unknown');
      expect(plainProbe.offer).toBeUndefined();

      const plainRun = await runP4AndroidSpecialistCheck(plainConfig);
      expect(plainRun.runOutcome.kind).toBe('unknown');
      expect(plainRun.report.classification.outcome).toBe('unknown');

      expect(decoyCalls).toBe(0);
      expect(factoryCalls).toBe(0);

      expect(() =>
        createP4TrustedPackConfig({
          manifest,
          boundary: sameIdDecoy,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          probeRef: 'probe.other',
        }),
      ).toThrow();
      expect(() =>
        createP4TrustedPackConfig({
          manifest,
          boundary: sameIdDecoy,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          executorRef: 'exec.other',
        }),
      ).toThrow();
    });
  });

  it('rejects mixed, untrusted, or host-device probe replies even with a valid evidenceDigest (no offer)', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');
      const mixedReplies: readonly { readonly label: string; readonly payload: unknown }[] = [
        {
          label: 'ready with untrusted/unavailable/hostAdbAccessed',
          payload: {
            ready: true,
            evidenceDigest: 'e'.repeat(64),
            trusted: false,
            unavailable: true,
            hostAdbAccessed: true,
          },
        },
        {
          label: 'ready with physicalOrSharedDeviceAttached',
          payload: {
            ready: true,
            evidenceDigest: 'e'.repeat(64),
            physicalOrSharedDeviceAttached: true,
          },
        },
        {
          label: 'ready without evidenceDigest',
          payload: { ready: true },
        },
        {
          label: 'ready with invalid evidenceDigest',
          payload: { ready: true, evidenceDigest: 'not-a-digest' },
        },
        {
          label: 'unavailable with extra field',
          payload: {
            ready: false,
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            extra: true,
          },
        },
      ];

      for (const tc of mixedReplies) {
        const res = await probeP4AndroidReadiness(
          createP4TrustedPackConfig({
            manifest,
            boundary: makeSpecialistBoundary(async () => ({
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(tc.payload),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            })),
            emulatorExecutableInSandbox: EMULATOR_BIN,
            adbExecutableInSandbox: ADB_BIN,
            avdImageInSandbox: AVD_IMAGE_PATH,
            libraryDirInSandbox: LIBRARY_DIR,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
            now: () => now,
          }),
        );
        expect(res.status, tc.label).toBe('unready');
        expect(res.outcome, tc.label).toBe('unknown');
        expect(res.isFailClosed, tc.label).toBe(true);
        expect(res.offer, tc.label).toBeUndefined();
      }
    });
  });

  it('enforces read-only 0444 mode, replacement, and deletion pins on canonical probe and run fixtures including unavailable results', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');

      // Mode-only change (0444 -> 0600) on probe fixture during launch fails closed.
      let probeFixtureObserved = '';
      const probeModeTampered = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async (spec) => {
            const p = spec.readOnlyFiles?.find((f) => f.endsWith('p4-known-ready.json'));
            if (!p) throw new Error('missing probe fixture');
            probeFixtureObserved = p;
            chmodSync(p, 0o600);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(probeFixtureObserved).not.toBe('');
      expect(existsSync(probeFixtureObserved)).toBe(false);
      expect(probeModeTampered.status).toBe('unready');
      expect(probeModeTampered.outcome).toBe('unknown');
      expect(probeModeTampered.reason).toBe('contradictory_observation');
      expect(probeModeTampered.offer).toBeUndefined();

      // Mode-only change (0444 -> 0600) on run fixture during launch fails closed even on pass or unavailable reply.
      for (const reply of [
        makeObservation('known_ready'),
        { unavailable: true, reason: 'runtime_unavailable' },
      ]) {
        let runFixtureObserved = '';
        const runModeTampered = await runP4AndroidSpecialistCheck(
          createP4TrustedPackConfig({
            manifest,
            boundary: makeSpecialistBoundary(async (spec) => {
              const p = spec.readOnlyFiles?.find((f) => f.endsWith('p4-known-ready.json'));
              if (!p) throw new Error('missing run fixture');
              runFixtureObserved = p;
              chmodSync(p, 0o600);
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify(reply),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            }),
            emulatorExecutableInSandbox: EMULATOR_BIN,
            adbExecutableInSandbox: ADB_BIN,
            avdImageInSandbox: AVD_IMAGE_PATH,
            libraryDirInSandbox: LIBRARY_DIR,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
          }),
        );
        expect(runFixtureObserved).not.toBe('');
        expect(existsSync(runFixtureObserved)).toBe(false);
        expect(runModeTampered.runOutcome).toEqual({
          kind: 'unknown',
          reason: 'contradictory_observation',
        });
        expect(runModeTampered.report.classification.isTrustedPass).toBe(false);
      }

      // Deleted probe fixture during launch fails closed.
      const deletedProbe = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async (spec) => {
            const p = spec.readOnlyFiles?.find((f) => f.endsWith('p4-known-ready.json'));
            if (!p) throw new Error('missing probe fixture');
            chmodSync(p, 0o600);
            unlinkSync(p);
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(deletedProbe.status).toBe('unready');
      expect(deletedProbe.outcome).toBe('unknown');
      expect(deletedProbe.offer).toBeUndefined();

      // Externally supplied probeFixturePath is neither bypassed as unpinned nor deleted.
      const externalFixture = join(root, 'external-fixture.json');
      writeFileSync(externalFixture, '{"external":true}\n', { mode: 0o444 });
      let seenProbePath = '';
      const externalProbeRes = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async (spec) => {
            seenProbePath = spec.readOnlyFiles?.find((f) => f.endsWith('.json')) ?? '';
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          probeFixturePath: externalFixture,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(externalProbeRes.status).toBe('ready');
      expect(seenProbePath).not.toBe(externalFixture);
      expect(existsSync(externalFixture)).toBe(true);
    });
  });

  it('propagates closeSync failures during post-launch verification and setup cleanup without swallowing errors', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');

      // Probe post-launch checkFd closeSync failure must prevent ready.
      let injectNextCloseError = false;
      fsHooks.onCloseSync = (fd, realCloseSync) => {
        if (injectNextCloseError) {
          injectNextCloseError = false;
          realCloseSync(fd);
          throw new Error('injected check fd close failure');
        }
        realCloseSync(fd);
      };
      const probeCloseFail = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => {
            injectNextCloseError = true;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(probeCloseFail.status).toBe('unready');
      expect(probeCloseFail.outcome).toBe('unknown');
      expect(probeCloseFail.reason).toBe('contradictory_observation');
      expect(probeCloseFail.offer).toBeUndefined();
      expect(probeCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');

      // Run pass post-launch checkFd closeSync failure must prevent trusted pass.
      const runCloseFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => {
            injectNextCloseError = true;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(makeObservation('known_ready')),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(runCloseFail.runOutcome.kind).toBe('unknown');
      expect(runCloseFail.report.classification.outcome).toBe('unknown');
      expect(runCloseFail.report.classification.isTrustedPass).toBe(false);
      expect(runCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');

      // Run assertion_failure post-launch checkFd closeSync failure retains assertion_failure with diagnosticCode.
      const failCloseFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('assertion_failing'),
          boundary: makeSpecialistBoundary(async () => {
            injectNextCloseError = true;
            return {
              kind: 'exited',
              exitCode: 1,
              signal: null,
              stdout: JSON.stringify(makeObservation('assertion_failing')),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(failCloseFail.report.classification.outcome).toBe('assertion_failure');
      expect(failCloseFail.report.classification.isRetainedProductFailure).toBe(true);
      expect(failCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');

      // Setup closeSync failure surfaces as nonretryable unknown + scratch_cleanup_failed (not retryable fixture_unavailable).
      fsHooks.onReadSync = () => {
        delete fsHooks.onReadSync;
        throw new Error('injected setup read failure');
      };
      let setupCloseCalls = 0;
      fsHooks.onCloseSync = (fd, realCloseSync) => {
        setupCloseCalls += 1;
        realCloseSync(fd);
        if (setupCloseCalls === 2) {
          throw new Error('injected setup close failure');
        }
      };
      const setupCloseFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(setupCloseFail.runOutcome).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });
      expect(setupCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(setupCloseFail.report.classification.outcome).toBe('unknown');

      // Setup scratch cleanup failure surfaces as nonretryable unknown + scratch_cleanup_failed.
      delete fsHooks.onCloseSync;
      fsHooks.onReadSync = () => {
        delete fsHooks.onReadSync;
        throw new Error('injected setup read failure');
      };
      const setupCleanupFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: () => {
            throw new Error('injected setup cleanup failure');
          },
        }),
      );
      expect(setupCleanupFail.runOutcome).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });
      expect(setupCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(setupCleanupFail.report.classification.outcome).toBe('unknown');
    });
  });

  it('sanitizes allowlisted observations and uses safe fallback metadata for invalid or malformed manifests without leaking sentinels', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const sentinel = 'PRIVATE_SENTINEL_MARKER_991';
      const pathMarker = '/private/sentinel/host-path';
      const now = new Date('2026-12-21T12:00:00.000Z');

      // Valid passing observation with note sentinel must not leak note in runOutcome.observation.
      const passWithNote = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('known_ready'),
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(makeObservation('known_ready', { note: sentinel })),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(passWithNote.report.classification.outcome).toBe('pass');
      expect(JSON.stringify(passWithNote)).not.toContain(sentinel);

      // Retained assertion_failure observation with note sentinel must not leak note either.
      const failWithNote = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeManifest('assertion_failing'),
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: JSON.stringify(makeObservation('assertion_failing', { note: sentinel })),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(failWithNote.report.classification.outcome).toBe('assertion_failure');
      expect(JSON.stringify(failWithNote)).not.toContain(sentinel);

      // Malformed manifest with path marker checkId and missing resourceBounds must not throw or reflect markers.
      const malformedConfig = {
        manifest: {
          checkId: pathMarker,
          profileVersion: sentinel,
          profileDigest: sentinel,
          inputsDigest: sentinel,
          inputs: { emulatorVersion: sentinel, emulatorDigest: pathMarker },
          requiredCapabilities: [sentinel],
        } as unknown as ApprovedProfileManifest,
        boundary: makeSpecialistBoundary(),
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      } satisfies P4TrustedPackConfig;

      const malformedProbe = await probeP4AndroidReadiness(malformedConfig);
      expect(malformedProbe.status).toBe('unready');
      expect(malformedProbe.outcome).toBe('unknown');
      expect(JSON.stringify(malformedProbe)).not.toContain(pathMarker);
      expect(JSON.stringify(malformedProbe)).not.toContain(sentinel);

      const malformedRun = await runP4AndroidSpecialistCheck(malformedConfig);
      expect(malformedRun.runOutcome.kind).toBe('unknown');
      expect(malformedRun.report.classification.outcome).toBe('unknown');
      expect(JSON.stringify(malformedRun)).not.toContain(pathMarker);
      expect(JSON.stringify(malformedRun)).not.toContain(sentinel);
    });
  });

  it('deep-freezes original factory-returned config manifest and isolates trusted launches from mutation attacks', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');
      const unapprovedAdbDigest = '9'.repeat(64);
      const sentinelCheckId = '/private/sentinel/check-id';
      const seenStdin: string[] = [];

      const configRef: { current?: P4TrustedPackConfig } = {};
      const attemptMutations = () => {
        const rawManifest = configRef.current!.manifest as unknown as Record<string, unknown>;
        const rawInputs = rawManifest['inputs'] as Record<string, unknown>;
        const rawLibs = rawInputs['requiredLibraries'] as Record<string, unknown>[];
        const rawBounds = rawManifest['resourceBounds'] as Record<string, unknown>;
        const rawIsolation = rawManifest['isolation'] as Record<string, unknown>;
        const rawCaps = rawManifest['requiredCapabilities'] as string[];
        const rawEvidence = rawManifest['expectedEvidence'] as unknown[];

        expect(() => {
          rawInputs['adbDigest'] = unapprovedAdbDigest;
          const nextInputsDigest = computeInputsDigest(rawInputs);
          rawManifest['inputsDigest'] = nextInputsDigest;
          rawManifest['profileDigest'] = computeProfileDigest({
            checkId: rawManifest['checkId'] as string,
            profileVersion: rawManifest['profileVersion'] as string,
            inputs: rawInputs as ApprovedProfileManifest['inputs'],
            inputsDigest: nextInputsDigest,
            requiredCapabilities: rawCaps,
            resourceBounds: rawBounds as unknown as ApprovedProfileManifest['resourceBounds'],
            isolation: rawIsolation as unknown as ApprovedProfileManifest['isolation'],
            expectedEvidence: rawEvidence as ApprovedProfileManifest['expectedEvidence'],
            probeRef: rawManifest['probeRef'] as string,
            executorRef: rawManifest['executorRef'] as string,
          });
        }).toThrow(TypeError);

        expect(() => {
          rawLibs[0]!['digest'] = unapprovedAdbDigest;
        }).toThrow(TypeError);

        expect(() => {
          rawBounds['memoryMb'] = 1;
        }).toThrow(TypeError);

        expect(() => {
          rawIsolation['network'] = 'none';
        }).toThrow(TypeError);

        expect(() => {
          rawCaps.push('unapproved-cap');
        }).toThrow(TypeError);

        expect(() => {
          rawManifest['checkId'] = sentinelCheckId;
        }).toThrow(TypeError);
      };

      const frozenConfig = createP4TrustedPackConfig({
        manifest,
        boundary: makeSpecialistBoundary(async (spec) => {
          seenStdin.push(spec.stdinJson ?? '');
          attemptMutations();
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(
              spec.args.includes('--mode=probe')
                ? { ready: true, evidenceDigest: 'e'.repeat(64) }
                : makeObservation('known_ready'),
            ),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      });

      configRef.current = frozenConfig;
      expect(Object.isFrozen(frozenConfig)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest.inputs)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest.inputs['requiredLibraries'])).toBe(true);
      for (const lib of frozenConfig.manifest.inputs['requiredLibraries'] as readonly unknown[]) {
        expect(Object.isFrozen(lib)).toBe(true);
      }
      expect(Object.isFrozen(frozenConfig.manifest.resourceBounds)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest.isolation)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest.requiredCapabilities)).toBe(true);
      expect(Object.isFrozen(frozenConfig.manifest.expectedEvidence)).toBe(true);

      attemptMutations();

      expect(frozenConfig.manifest.checkId).toBe(P4_CHECK_ID);
      expect(frozenConfig.manifest.inputs['adbDigest']).toBe(ADB_DIGEST);

      const probeRes = await probeP4AndroidReadiness(frozenConfig);
      expect(probeRes.status).toBe('ready');
      expect(probeRes.outcome).toBe('pass');
      expect(probeRes.offer).toBeDefined();
      expect(JSON.stringify(probeRes)).not.toContain(unapprovedAdbDigest);
      expect(JSON.stringify(probeRes)).not.toContain(sentinelCheckId);

      const runRes = await runP4AndroidSpecialistCheck(frozenConfig);
      expect(runRes.report.classification.outcome).toBe('pass');
      expect(runRes.report.classification.isTrustedPass).toBe(true);
      expect(JSON.stringify(runRes)).not.toContain(unapprovedAdbDigest);
      expect(JSON.stringify(runRes)).not.toContain(sentinelCheckId);

      expect(seenStdin).toHaveLength(2);
      for (const payload of seenStdin) {
        expect(payload).toContain(ADB_DIGEST);
        expect(payload).not.toContain(unapprovedAdbDigest);
        expect(payload).not.toContain(sentinelCheckId);
      }
    });
  });

  it('normalizes isolated materialize closeSync failure and probe-only scratch cleanup failure to non-retryable unknown while preserving clean fixture_unavailable', async () => {
    await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
      const manifest = makeManifest('known_ready');
      const now = new Date('2026-12-21T12:00:00.000Z');

      // (i) Only the first closeSync (writer fd inside materializeReadOnlyP4Fixture) throws on probe.
      let probeCalls = 0;
      let probeCloseCalls = 0;
      const probeCleanedDirs: string[] = [];
      fsHooks.onCloseSync = (fd, realCloseSync) => {
        probeCloseCalls += 1;
        realCloseSync(fd);
        if (probeCloseCalls === 1) {
          throw new Error('injected first writer close failure');
        }
      };
      const probeFirstCloseFail = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => {
            probeCalls += 1;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: (dir) => {
            probeCleanedDirs.push(dir);
            rmSync(dir, { recursive: true, force: true });
          },
          now: () => now,
        }),
      );
      expect(probeCalls).toBe(0);
      expect(probeCleanedDirs).toHaveLength(1);
      expect(existsSync(probeCleanedDirs[0]!)).toBe(false);
      expect(probeFirstCloseFail.status).toBe('unready');
      expect(probeFirstCloseFail.outcome).toBe('unknown');
      expect(probeFirstCloseFail.reason).toBe('contradictory_observation');
      expect(probeFirstCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(probeFirstCloseFail.isFailClosed).toBe(true);
      expect(probeFirstCloseFail.offer).toBeUndefined();

      // (i) Only the first closeSync (writer fd inside materializeReadOnlyP4Fixture) throws on run.
      let runCalls = 0;
      let runCloseCalls = 0;
      const runCleanedDirs: string[] = [];
      fsHooks.onCloseSync = (fd, realCloseSync) => {
        runCloseCalls += 1;
        realCloseSync(fd);
        if (runCloseCalls === 1) {
          throw new Error('injected first writer close failure');
        }
      };
      const runFirstCloseFail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => {
            runCalls += 1;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(makeObservation('known_ready')),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            };
          }),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: (dir) => {
            runCleanedDirs.push(dir);
            rmSync(dir, { recursive: true, force: true });
          },
        }),
      );
      expect(runCalls).toBe(0);
      expect(runCleanedDirs).toHaveLength(1);
      expect(existsSync(runCleanedDirs[0]!)).toBe(false);
      expect(runFirstCloseFail.runOutcome).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });
      expect(runFirstCloseFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(runFirstCloseFail.report.classification.outcome).toBe('unknown');
      expect(runFirstCloseFail.report.classification.isTrustedPass).toBe(false);

      delete fsHooks.onCloseSync;

      // (ii) Only the first cleanupScratch (postbox-probe-*) throws while second (postbox-p4-fixture-*) succeeds.
      const seenCleanupDirs: string[] = [];
      const probeOnlyCleanupFail = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          cleanupScratch: (dir) => {
            seenCleanupDirs.push(dir);
            rmSync(dir, { recursive: true, force: true });
            if (seenCleanupDirs.length === 1) {
              throw new Error('injected probe scratch cleanup failure');
            }
          },
          now: () => now,
        }),
      );
      expect(seenCleanupDirs).toHaveLength(2);
      expect(seenCleanupDirs[0]).toContain('postbox-probe-');
      expect(seenCleanupDirs[1]).toContain('postbox-p4-fixture-');
      expect(existsSync(seenCleanupDirs[0]!)).toBe(false);
      expect(existsSync(seenCleanupDirs[1]!)).toBe(false);
      expect(probeOnlyCleanupFail.status).toBe('unready');
      expect(probeOnlyCleanupFail.outcome).toBe('unknown');
      expect(probeOnlyCleanupFail.reason).toBe('contradictory_observation');
      expect(probeOnlyCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(probeOnlyCleanupFail.isFailClosed).toBe(true);
      expect(probeOnlyCleanupFail.offer).toBeUndefined();

      // (iii) Clean non-cleanup openSync error before file creation preserves retryable fixture_unavailable.
      fsHooks.onOpenSync = () => {
        const err = new Error('injected open permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      };
      const cleanProbeDeny = await probeP4AndroidReadiness(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        }),
      );
      expect(cleanProbeDeny.status).toBe('unready');
      expect(cleanProbeDeny.outcome).toBe('unavailable');
      expect(cleanProbeDeny.reason).toBe('fixture_unavailable');
      expect(cleanProbeDeny.diagnosticCode).toBeUndefined();

      const cleanRunDeny = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest,
          boundary: makeSpecialistBoundary(),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(cleanRunDeny.runOutcome).toEqual({
        kind: 'unavailable',
        reason: 'fixture_unavailable',
      });
      expect(cleanRunDeny.diagnosticCode).toBeUndefined();
      expect(cleanRunDeny.report.classification.reason).toBe('fixture_unavailable');
    });
  });
});

// Explicitly gated denial-only smoke: never executes in default CI; verifies fail-closed denial when only #79 network:'none' is available.
describe.skipIf(process.env['POSTBOX_ANDROID_REAL_SMOKE'] !== '1')(
  'P4 Android specialist explicitly gated denial-only smoke',
  () => {
    it('fails closed as sandbox_denied when only built-in #79 network:none boundary is present', async () => {
      await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
        const manifest = makeManifest('known_ready');
        const bwrapBoundary = createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY);
        const probeRes = await probeP4AndroidReadiness(
          createP4TrustedPackConfig({
            manifest,
            boundary: bwrapBoundary,
            emulatorExecutableInSandbox: process.env['P4_EMULATOR_BIN'] ?? EMULATOR_BIN,
            adbExecutableInSandbox: process.env['P4_ADB_BIN'] ?? ADB_BIN,
            avdImageInSandbox: process.env['P4_AVD_IMAGE'] ?? AVD_IMAGE_PATH,
            libraryDirInSandbox: process.env['P4_LIBRARY_DIR'] ?? LIBRARY_DIR,
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
          }),
        );
        expect(probeRes.status).toBe('unready');
        expect(probeRes.outcome).toBe('unavailable');
        expect(probeRes.reason).toBe('sandbox_denied');
        expect(probeRes.isFailClosed).toBe(true);
      });
    });
  },
);
