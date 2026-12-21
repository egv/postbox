import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import {
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  resolveCheckReadinessStatus,
  validateApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import { sharedSchemaDefinitions } from '../../../src/contracts/shared';
import {
  P2_CHECK_ID,
  P2_DEFAULT_SANDBOX_BOUNDARY,
  P2_EXECUTOR_REF,
  P2_PROBE_REF,
  computePythonRuntimeDigest,
  createP2TrustedPackConfig,
  getP2SyntheticFixture,
  installP2PackManifest,
  probeP2SpecGuardReadiness,
  runP2SpecGuardCheck,
  type P2EvidenceReport,
  type P2FixtureName,
  type P2GherkinDependencySpec,
  type P2TrustedPackConfig,
} from '../../../verification-packs/specguard';

const PYTHON_VERSION = '3.12.7';
const PYTHON_RUNTIME_DIGEST = computePythonRuntimeDigest({
  pythonVersion: PYTHON_VERSION,
  implementation: 'CPython',
  executableDigest: '1'.repeat(64),
});
const PYTHON_BIN = '/usr/bin/python3';
const SCRATCH_SHA256 = 'd'.repeat(64);
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

const GHERKIN_DEPS: readonly P2GherkinDependencySpec[] = Object.freeze([
  Object.freeze({ name: 'gherkin', version: '29.0.0', digest: '2'.repeat(64) }),
]);

const ajv = new Ajv({
  strict: false,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
  validateFormats: false,
});
ajv.addSchema({ $id: 'urn:test:p2-acceptance-shared', $defs: sharedSchemaDefinitions });

function assertValidVerificationCheckResult(value: unknown): void {
  const validate = ajv.getSchema('urn:test:p2-acceptance-shared#/$defs/VerificationCheckResult');
  if (!validate) throw new Error('Missing VerificationCheckResult schema');
  const ok = validate(value);
  expect(ok, JSON.stringify(validate.errors ?? [])).toBe(true);
}

function toCheckResult(report: P2EvidenceReport) {
  return {
    target: {
      kind: 'candidate',
      scopeId: 'scope-p2',
      runId: 'run-p2',
      taskId: 'task-p2',
      workAttempt: 0,
      originalProducerMemberId: 'member-1',
      originalProducerUserId: 'user-1',
      baseSha: SHA_A,
      commitSha: SHA_B,
      treeSha: SHA_C,
      sourceDigest: '4'.repeat(64),
    },
    stage: 'work',
    checkId: report.checkId,
    profileVersion: report.profileVersion,
    profileDigest: report.profileDigest,
    policyDigest: '5'.repeat(64),
    inputDigest: report.inputsDigest,
    assignmentGeneration: 1,
    requiredChecksDigest: '6'.repeat(64),
    evidenceDigest: report.evidenceDigest,
    outcome: report.classification.outcome,
    reason: report.classification.reason,
  };
}

function makeBoundary(
  launchImpl: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
  overrides: Partial<ApprovedSandboxBoundary> = {},
): ApprovedSandboxBoundary {
  return {
    id: P2_DEFAULT_SANDBOX_BOUNDARY,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 1024,
    maxCpus: 2,
    maxPidsLimit: 128,
    maxOutputBytes: 128 * 1024,
    runBounded: launchImpl,
    ...overrides,
  };
}

function makeObservationStdout(fixtureName: P2FixtureName): string {
  const fixture = getP2SyntheticFixture(fixtureName);
  const scenarios = fixture.scenarioNames.map((name, index) => ({
    name,
    status: fixtureName === 'failing' && index === 1 ? 'failed' : 'passed',
    assertionCount: 2,
  }));
  const passed = scenarios.filter((s) => s.status === 'passed').length;
  const failed = scenarios.filter((s) => s.status === 'failed').length;
  return JSON.stringify({
    trusted: true,
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    scratchTempFileCreated: {
      verified: true,
      relativeFileName: 'specguard-work.json',
      byteLength: 128,
      sha256: SCRATCH_SHA256,
      outsideReadOnlyInput: true,
    },
    inputDigestBefore: fixture.contentDigest,
    inputDigestAfter: fixture.contentDigest,
    inputUnchanged: true,
    scenarioCounts: { total: scenarios.length, passed, failed, skipped: 0 },
    scenarios,
  });
}

function withTempWorkspace(
  fn: (dirs: {
    root: string;
    catalogDir: string;
    scratchBase: string;
    checkoutDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p2-accept-')));
  const catalogDir = join(root, 'catalog');
  const scratchBase = join(root, 'scratch');
  const checkoutDir = join(root, 'checkout');
  mkdirSync(catalogDir);
  mkdirSync(scratchBase);
  mkdirSync(checkoutDir);
  return Promise.resolve()
    .then(() => fn({ root, catalogDir, scratchBase, checkoutDir }))
    .finally(() => {
      rmSync(root, { recursive: true, force: true });
    });
}

function assertNoLeakedHostPaths(value: unknown, secretPaths: readonly string[]): void {
  const serialized = JSON.stringify(value);
  for (const pathToken of secretPaths) {
    expect(serialized).not.toContain(pathToken);
  }
}

describe('P2 Spec Guard portable acceptance', () => {
  it('installs manifest into #79 catalog, probes readiness, and resolves ready, temporarily_unavailable, and unconfigured_profile', async () => {
    await withTempWorkspace(async ({ root, catalogDir, scratchBase, checkoutDir }) => {
      const readyBoundary = makeBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: readyBoundary,
      });

      const installedPath = installP2PackManifest(catalogDir, 'p2-specguard.json', config.manifest);
      try {
        const catalog = loadApprovedProfileCatalog(catalogDir, config.registry);
        expect(catalog.get(P2_CHECK_ID)?.profileDigest).toBe(config.manifest.profileDigest);
        expect(config.manifest.probeRef).toBe(P2_PROBE_REF);
        expect(config.manifest.executorRef).toBe(P2_EXECUTOR_REF);

        const now = () => new Date('2026-12-21T12:00:00.000Z');
        const readyProbe = await probeP2SpecGuardReadiness(config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now,
        });
        expect(readyProbe.status).toBe('ready');
        const readyRes = resolveCheckReadinessStatus(
          P2_CHECK_ID,
          catalog,
          new Map([[P2_CHECK_ID, readyProbe]]),
          { now: now() },
        );
        expect(readyRes.status).toBe('ready');

        const unconfiguredRes = resolveCheckReadinessStatus(
          'specguard.unknown-check',
          catalog,
          new Map([[P2_CHECK_ID, readyProbe]]),
          { now: now() },
        );
        expect(unconfiguredRes.status).toBe('unconfigured_profile');

        for (const reason of [
          'dependency_unavailable',
          'runtime_unavailable',
          'sandbox_denied',
        ] as const) {
          const unavailableBoundary = makeBoundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ ready: false, outcome: 'unavailable', reason }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          }));
          const unavailableConfig = createP2TrustedPackConfig({
            fixtureName: 'passing',
            pythonVersion: PYTHON_VERSION,
            pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
            gherkinDependencies: GHERKIN_DEPS,
            pythonExecutablePath: PYTHON_BIN,
            boundary: unavailableBoundary,
          });
          const probe = await probeP2SpecGuardReadiness(unavailableConfig, {
            scratchBaseDir: scratchBase,
            checkoutRoots: [checkoutDir],
            now,
          });
          expect(probe.status).toBe('unready');
          const res = resolveCheckReadinessStatus(
            P2_CHECK_ID,
            catalog,
            new Map([[P2_CHECK_ID, probe]]),
            { now: now() },
          );
          expect(res.status).toBe('temporarily_unavailable');
          if (res.status === 'temporarily_unavailable') {
            expect(res.reason).toBe(reason);
          }
          assertNoLeakedHostPaths(probe, [root, scratchBase, checkoutDir]);
        }

        // Scratch inside checkout is denied before probe launch.
        const deniedProbe = await probeP2SpecGuardReadiness(config, {
          scratchBaseDir: checkoutDir,
          checkoutRoots: [checkoutDir],
          now,
        });
        expect(deniedProbe.status).toBe('unready');
        if (deniedProbe.status === 'unready') {
          expect(deniedProbe.reason).toBe('sandbox_denied');
        }
      } finally {
        chmodSync(installedPath, 0o600);
      }
    });
  });

  it('validates passing and assertion-failing catalogs against VerificationCheckResult Ajv schema and keeps scratch outside read-only input', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const passBoundary = makeBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: makeObservationStdout('passing'),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const passConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: passBoundary,
      });
      const passRes = await runP2SpecGuardCheck({
        config: passConfig,
        boundary: passBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(passRes.report.classification.outcome).toBe('pass');
      expect(passRes.report.classification.isTrustedPass).toBe(true);
      expect(passRes.report.scratchTempFileCreated?.outsideReadOnlyInput).toBe(true);
      expect(passRes.report.inputUnchanged).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(passRes.report));
      assertNoLeakedHostPaths(passRes, [root, scratchBase, checkoutDir]);

      const failBoundary = makeBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: makeObservationStdout('failing'),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const failConfig = createP2TrustedPackConfig({
        fixtureName: 'failing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: failBoundary,
      });
      const failRes = await runP2SpecGuardCheck({
        config: failConfig,
        boundary: failBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(failRes.report.classification.outcome).toBe('assertion_failure');
      expect(failRes.report.classification.isRetainedProductFailure).toBe(true);
      expect(failRes.report.classification.isRetryableUnavailable).toBe(false);
      assertValidVerificationCheckResult(toCheckResult(failRes.report));
      assertNoLeakedHostPaths(failRes, [root, scratchBase, checkoutDir]);
    });
  });

  it('returns unavailable for missing module, missing runtime, scratch-in-checkout, and incompatible boundary', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      for (const reason of ['dependency_unavailable', 'runtime_unavailable'] as const) {
        const boundary = makeBoundary(async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        }));
        const config = createP2TrustedPackConfig({
          fixtureName: 'passing',
          pythonVersion: PYTHON_VERSION,
          pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
          gherkinDependencies: GHERKIN_DEPS,
          pythonExecutablePath: PYTHON_BIN,
          boundary,
        });
        const res = await runP2SpecGuardCheck({
          config,
          boundary,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(res.report.classification.outcome).toBe('unavailable');
        expect(res.report.classification.reason).toBe(reason);
        expect(res.report.classification.isRetryableUnavailable).toBe(true);
        assertValidVerificationCheckResult(toCheckResult(res.report));
        assertNoLeakedHostPaths(res, [root, scratchBase, checkoutDir]);
      }

      const boundary = makeBoundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: makeObservationStdout('passing'),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary,
      });

      const scratchInCheckout = await runP2SpecGuardCheck({
        config,
        boundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: checkoutDir,
        checkoutRoots: [checkoutDir],
      });
      expect(scratchInCheckout.report.classification.outcome).toBe('unavailable');
      expect(scratchInCheckout.report.classification.reason).toBe('sandbox_denied');
      assertValidVerificationCheckResult(toCheckResult(scratchInCheckout.report));

      const badBoundary = makeBoundary(
        async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        }),
        { id: 'different-boundary' },
      );
      const deniedBoundary = await runP2SpecGuardCheck({
        config,
        boundary: badBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(deniedBoundary.report.classification.outcome).toBe('unavailable');
      expect(deniedBoundary.report.classification.reason).toBe('sandbox_denied');
      assertValidVerificationCheckResult(toCheckResult(deniedBoundary.report));
    });
  });

  it('rejects substituted boundary, interpreter, driver, and runBounded mutation, preserves configured custom driver, and resists in-flight nested mutation', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const customDriver = join(root, 'custom-driver.py');
      const otherDriver = join(root, 'other-driver.py');
      writeFileSync(customDriver, '# synthetic custom driver\n', { mode: 0o444 });
      writeFileSync(otherDriver, '# synthetic decoy driver\n', { mode: 0o444 });

      let launchedArgs: readonly string[] = [];
      let trustedLaunched = false;
      const trustedBoundary = makeBoundary(async (spec) => {
        trustedLaunched = true;
        launchedArgs = spec.args;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        driverScriptPath: customDriver,
        boundary: trustedBoundary,
      });

      // 1. Different same-id boundary object must be rejected before launch.
      let decoyBoundaryLaunched = false;
      const decoyBoundary = makeBoundary(async () => {
        decoyBoundaryLaunched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const subBoundaryRes = await runP2SpecGuardCheck({
        config,
        boundary: decoyBoundary,
        pythonExecutablePath: PYTHON_BIN,
        driverScriptPath: customDriver,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(decoyBoundaryLaunched).toBe(false);
      expect(trustedLaunched).toBe(false);
      expect(subBoundaryRes.report.classification.outcome).toBe('unknown');
      assertValidVerificationCheckResult(toCheckResult(subBoundaryRes.report));

      // 2. Different Python executable path must be rejected before launch.
      const subPythonRes = await runP2SpecGuardCheck({
        config,
        boundary: trustedBoundary,
        pythonExecutablePath: '/usr/local/bin/other-python3',
        driverScriptPath: customDriver,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(trustedLaunched).toBe(false);
      expect(subPythonRes.report.classification.outcome).toBe('unknown');
      assertValidVerificationCheckResult(toCheckResult(subPythonRes.report));

      // 3. Different driver script path must be rejected before launch.
      const subDriverRes = await runP2SpecGuardCheck({
        config,
        boundary: trustedBoundary,
        pythonExecutablePath: PYTHON_BIN,
        driverScriptPath: otherDriver,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(trustedLaunched).toBe(false);
      expect(subDriverRes.report.classification.outcome).toBe('unknown');
      assertValidVerificationCheckResult(toCheckResult(subDriverRes.report));

      // 4. Omitting driverScriptPath uses the configured custom driver (not default driver).
      const omittedDriverRes = await runP2SpecGuardCheck({
        config,
        boundary: trustedBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(trustedLaunched).toBe(true);
      expect(launchedArgs[0]).toBe(customDriver);
      expect(omittedDriverRes.report.classification.outcome).toBe('pass');

      // 5. Mutating runBounded on the original boundary object after config creation is rejected.
      let mutatedLaunched = false;
      const mutableBoundary = makeBoundary(async () => {
        mutatedLaunched = false;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const mutableBoundaryConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        driverScriptPath: customDriver,
        boundary: mutableBoundary,
      });
      (mutableBoundary as { runBounded: ApprovedSandboxBoundary['runBounded'] }).runBounded =
        async () => {
          mutatedLaunched = true;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeObservationStdout('passing'),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        };
      const mutatedRunBoundedRes = await runP2SpecGuardCheck({
        config: mutableBoundaryConfig,
        boundary: mutableBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(mutatedLaunched).toBe(false);
      expect(mutatedRunBoundedRes.report.classification.outcome).toBe('unknown');

      // 6. Real in-flight nested mutation during await cannot alter snapshotted evaluation.
      const callerDeps: Array<{ name: string; version: string; digest: string }> = [
        { name: 'gherkin', version: '29.0.0', digest: '2'.repeat(64) },
      ];
      const callerCheckoutRoots = [checkoutDir];
      const inflightNetworkModes: Array<'none' | 'host'> = ['none'];
      const inflightBoundary = makeBoundary(
        async () => {
          await Promise.resolve();
          callerDeps[0]!.digest = '9'.repeat(64);
          callerCheckoutRoots.push(scratchBase);
          inflightNetworkModes[0] = 'host';
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makeObservationStdout('passing'),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        },
        {
          supportsNetworkModes:
            inflightNetworkModes as unknown as ApprovedSandboxBoundary['supportsNetworkModes'],
        },
      );
      const inflightConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: callerDeps,
        pythonExecutablePath: PYTHON_BIN,
        boundary: inflightBoundary,
      });
      const inflightRes = await runP2SpecGuardCheck({
        config: inflightConfig,
        boundary: inflightBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: callerCheckoutRoots,
      });
      expect(inflightRes.report.classification.outcome).toBe('pass');
      expect(inflightRes.report.gherkinDependencies[0]?.digest).toBe('2'.repeat(64));
    });
  });

  it('enforces shipped P2 driver probe reply shape strictly and emits no offer on extra/mixed/untrusted fields', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const invalidPayloads: readonly Record<string, unknown>[] = [
        { ready: true, evidenceDigest: 'e'.repeat(64), unavailable: true, trusted: false },
        { ready: true, evidenceDigest: 'e'.repeat(64), trusted: false },
        { ready: true, evidenceDigest: 'e'.repeat(64), extra: 1 },
        {
          ready: false,
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
          extra: true,
        },
        { ready: true },
        { ready: false, outcome: 'unavailable', reason: 'not_a_real_reason' },
      ];

      for (const payload of invalidPayloads) {
        const boundary = makeBoundary(async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(payload),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        }));
        const config = createP2TrustedPackConfig({
          fixtureName: 'passing',
          pythonVersion: PYTHON_VERSION,
          pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
          gherkinDependencies: GHERKIN_DEPS,
          pythonExecutablePath: PYTHON_BIN,
          boundary,
        });
        const probe = await probeP2SpecGuardReadiness(config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(probe.status, JSON.stringify(payload)).toBe('unready');
        expect(probe.outcome, JSON.stringify(payload)).toBe('unknown');
        expect(probe.isFailClosed, JSON.stringify(payload)).toBe(true);
        expect('offer' in probe ? probe.offer : undefined).toBeUndefined();
        assertNoLeakedHostPaths(probe, [root, scratchBase, checkoutDir]);
      }
    });
  });

  it('fails closed as unknown on fixture overwrite, delete, or mode change during run regardless of reported outcome', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const cases: ReadonlyArray<{
        name: string;
        mutate: (fixtureFile: string) => void;
        stdout: string;
      }> = [
        {
          name: 'replace-and-unlink-on-run',
          mutate: (fixtureFile) => {
            chmodSync(fixtureFile, 0o600);
            unlinkSync(fixtureFile);
            writeFileSync(fixtureFile, 'Feature: Tampered\n', { mode: 0o444 });
          },
          stdout: makeObservationStdout('passing'),
        },
        {
          name: 'overwrite-during-dependency-unavailable',
          mutate: (fixtureFile) => {
            chmodSync(fixtureFile, 0o600);
            writeFileSync(fixtureFile, 'Feature: Overwritten\n', { mode: 0o444 });
          },
          stdout: JSON.stringify({ unavailable: true, reason: 'dependency_unavailable' }),
        },
        {
          name: 'delete-during-dependency-unavailable',
          mutate: (fixtureFile) => {
            chmodSync(fixtureFile, 0o600);
            unlinkSync(fixtureFile);
          },
          stdout: JSON.stringify({ unavailable: true, reason: 'dependency_unavailable' }),
        },
        {
          name: 'chmod-writable-0600-on-pass',
          mutate: (fixtureFile) => {
            chmodSync(fixtureFile, 0o600);
          },
          stdout: makeObservationStdout('passing'),
        },
      ];

      for (const tc of cases) {
        const boundary = makeBoundary(async (spec) => {
          const fixtureFile = spec.readOnlyFiles?.find((f) => f.endsWith('.feature'));
          if (fixtureFile) {
            tc.mutate(fixtureFile);
          }
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: tc.stdout,
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        });
        const config = createP2TrustedPackConfig({
          fixtureName: 'passing',
          pythonVersion: PYTHON_VERSION,
          pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
          gherkinDependencies: GHERKIN_DEPS,
          pythonExecutablePath: PYTHON_BIN,
          boundary,
        });
        const res = await runP2SpecGuardCheck({
          config,
          boundary,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(res.report.classification.outcome, tc.name).toBe('unknown');
        expect(res.report.classification.isTrustedPass, tc.name).toBe(false);
        expect(res.report.classification.isRetryableUnavailable, tc.name).toBe(false);
        assertValidVerificationCheckResult(toCheckResult(res.report));
        assertNoLeakedHostPaths(res, [root, scratchBase, checkoutDir]);
      }
    });
  });

  it('suppresses unvalidated config sentinels and handles missing/mutated registry entries without rejecting', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const sentinel = 'SENTINEL_PRIVATE_PATH_TOKEN_987654';
      let launched = false;
      const boundary = makeBoundary(async () => {
        launched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const baseConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary,
      });

      const badPinConfig: P2TrustedPackConfig = {
        ...baseConfig,
        pythonVersion: sentinel,
        manifest: {
          ...baseConfig.manifest,
          checkId: `specguard.${sentinel}`,
        },
      };

      const badRunRes = await runP2SpecGuardCheck({
        config: badPinConfig,
        boundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(launched).toBe(false);
      expect(badRunRes.report.classification.outcome).toBe('unknown');
      expect(JSON.stringify(badRunRes)).not.toContain(sentinel);
      assertValidVerificationCheckResult(toCheckResult(badRunRes.report));
      assertNoLeakedHostPaths(badRunRes, [root, scratchBase, checkoutDir]);

      const badProbeRes = await probeP2SpecGuardReadiness(badPinConfig, {
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(badProbeRes.status).toBe('unready');
      expect(badProbeRes.outcome).toBe('unknown');
      expect(JSON.stringify(badProbeRes)).not.toContain(sentinel);

      // Missing/mutated registry entries must resolve cleanly (never reject).
      const mutatedConfigs: readonly P2TrustedPackConfig[] = [
        { ...baseConfig, registry: {} as P2TrustedPackConfig['registry'] },
        {
          ...baseConfig,
          registry: {
            probes: {},
            executors: new Set([P2_EXECUTOR_REF]),
            sandboxBoundaries: { [P2_DEFAULT_SANDBOX_BOUNDARY]: boundary },
          },
        },
        {
          ...baseConfig,
          registry: {
            probes: baseConfig.registry.probes,
            executors: 'not-a-set' as unknown as ReadonlySet<string>,
            sandboxBoundaries: { [P2_DEFAULT_SANDBOX_BOUNDARY]: boundary },
          },
        },
        {
          ...baseConfig,
          registry: {
            probes: baseConfig.registry.probes,
            executors: new Set([P2_EXECUTOR_REF]),
            sandboxBoundaries: null as unknown as Record<string, ApprovedSandboxBoundary>,
          },
        },
      ];
      for (const badConfig of mutatedConfigs) {
        const probeRes = await probeP2SpecGuardReadiness(badConfig, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(probeRes.status).toBe('unready');
        expect(probeRes.outcome).toBe('unknown');

        const runRes = await runP2SpecGuardCheck({
          config: badConfig,
          boundary,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(runRes.report.classification.outcome).toBe('unknown');
        assertValidVerificationCheckResult(toCheckResult(runRes.report));
      }

      // Valid registry with missing boundary entry resolves as unavailable/sandbox_denied.
      const missingBoundaryConfig: P2TrustedPackConfig = {
        ...baseConfig,
        registry: {
          probes: baseConfig.registry.probes,
          executors: new Set([P2_EXECUTOR_REF]),
          sandboxBoundaries: {},
        },
      };
      const missingBoundaryProbe = await probeP2SpecGuardReadiness(missingBoundaryConfig, {
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(missingBoundaryProbe.status).toBe('unready');
      expect(missingBoundaryProbe.outcome).toBe('unavailable');
      expect(missingBoundaryProbe.reason).toBe('sandbox_denied');
    });
  });

  it('rejects unrecognized replacement registry copies with zero decoy launches and keeps factory registry.executors immutable', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      let trustedLaunched = 0;
      const trustedBoundary = makeBoundary(async () => {
        trustedLaunched += 1;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: trustedBoundary,
      });

      // 1. Valid-looking copied config with replacement same-id decoy registry MUST NOT launch decoy.
      let decoyLaunched = 0;
      const decoyBoundary = makeBoundary(async () => {
        decoyLaunched += 1;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ ready: true, evidenceDigest: 'f'.repeat(64) }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const spoofedConfig: P2TrustedPackConfig = {
        ...config,
        registry: {
          ...config.registry,
          sandboxBoundaries: { [P2_DEFAULT_SANDBOX_BOUNDARY]: decoyBoundary },
        },
      };

      const spoofedProbe = await probeP2SpecGuardReadiness(spoofedConfig, {
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(decoyLaunched).toBe(0);
      expect(trustedLaunched).toBe(0);
      expect(spoofedProbe.status).toBe('unready');
      expect(spoofedProbe.outcome).toBe('unknown');
      expect(spoofedProbe.reason).toBe('contradictory_observation');
      assertNoLeakedHostPaths(spoofedProbe, [root, scratchBase, checkoutDir]);

      const spoofedRun = await runP2SpecGuardCheck({
        config: spoofedConfig,
        boundary: decoyBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(decoyLaunched).toBe(0);
      expect(trustedLaunched).toBe(0);
      expect(spoofedRun.report.classification.outcome).toBe('unknown');
      assertValidVerificationCheckResult(toCheckResult(spoofedRun.report));
      assertNoLeakedHostPaths(spoofedRun, [root, scratchBase, checkoutDir]);

      // 2. Original factory registry.executors cannot lose membership (even via Set.prototype.clear.call).
      expect(() => {
        (config.registry.executors as Set<string>).clear();
      }).toThrow();
      expect(() => {
        (config.registry.executors as Set<string>).delete(P2_EXECUTOR_REF);
      }).toThrow();
      expect(() => {
        (config.registry.executors as Set<string>).add('exec.extra');
      }).toThrow();
      expect(() => {
        Set.prototype.clear.call(config.registry.executors);
      }).toThrow();
      expect(config.registry.executors.has(P2_EXECUTOR_REF)).toBe(true);
      expect(config.registry.executors.size).toBe(1);
      expect(validateApprovedProfileManifest(config.manifest, config.registry).profileDigest).toBe(
        config.manifest.profileDigest,
      );

      // 3. Shallow copy with empty executors Set MUST fail closed before launch in both probe and run.
      const emptyExecutorsCopy: P2TrustedPackConfig = {
        ...config,
        registry: {
          ...config.registry,
          executors: new Set<string>(),
        },
      };
      const emptyExecProbe = await probeP2SpecGuardReadiness(emptyExecutorsCopy, {
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(trustedLaunched).toBe(0);
      expect(emptyExecProbe.status).toBe('unready');
      expect(emptyExecProbe.outcome).toBe('unknown');

      const emptyExecRun = await runP2SpecGuardCheck({
        config: emptyExecutorsCopy,
        boundary: trustedBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(trustedLaunched).toBe(0);
      expect(emptyExecRun.report.classification.outcome).toBe('unknown');
      assertValidVerificationCheckResult(toCheckResult(emptyExecRun.report));
    });
  });
});

describe.skipIf(process.env['POSTBOX_SPECGUARD_REAL_SMOKE'] !== '1')(
  'P2 Spec Guard real isolated smoke (env-gated)',
  () => {
    it('runs inside linux-cgroup-bwrap boundary, distinguishes denial/unavailable from verified pass, and rejects unexpected unknown', async (ctx) => {
      const pythonBin = process.env['POSTBOX_SPECGUARD_PYTHON_BIN'];
      const pythonVersion = process.env['POSTBOX_SPECGUARD_PYTHON_VERSION'];
      const pythonRuntimeDigest = process.env['POSTBOX_SPECGUARD_PYTHON_RUNTIME_DIGEST'];
      const depsRaw = process.env['POSTBOX_SPECGUARD_GHERKIN_DEPS_JSON'];
      if (!pythonBin || !pythonVersion || !pythonRuntimeDigest || !depsRaw) {
        throw new Error(
          'POSTBOX_SPECGUARD_REAL_SMOKE=1 requires POSTBOX_SPECGUARD_PYTHON_BIN, POSTBOX_SPECGUARD_PYTHON_VERSION, POSTBOX_SPECGUARD_PYTHON_RUNTIME_DIGEST, and POSTBOX_SPECGUARD_GHERKIN_DEPS_JSON',
        );
      }
      const gherkinDependencies = JSON.parse(depsRaw) as readonly P2GherkinDependencySpec[];
      const boundary = createLinuxCgroupBwrapBoundary(P2_DEFAULT_SANDBOX_BOUNDARY);
      const config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion,
        pythonRuntimeDigest,
        gherkinDependencies,
        pythonExecutablePath: pythonBin,
        boundary,
      });

      await withTempWorkspace(async ({ scratchBase, checkoutDir }) => {
        const probe = await probeP2SpecGuardReadiness(config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        if (probe.status !== 'ready') {
          expect(probe.isFailClosed).toBe(true);
          expect(probe.outcome).toBe('unavailable');
          console.warn(`[skipped] P2 real isolated smoke probe unavailable: ${probe.reason}`);
          ctx.skip();
          return;
        }
        const run = await runP2SpecGuardCheck({
          config,
          boundary,
          pythonExecutablePath: pythonBin,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        assertValidVerificationCheckResult(toCheckResult(run.report));
        expect(run.report.classification.outcome).not.toBe('unknown');
        if (run.report.classification.outcome === 'unavailable') {
          expect(run.report.classification.isRetryableUnavailable).toBe(true);
          expect(run.report.classification.isTrustedPass).toBe(false);
          console.warn(
            `[skipped] P2 real isolated smoke run unavailable: ${run.report.classification.reason}`,
          );
          ctx.skip();
          return;
        }
        expect(run.report.classification.outcome).toBe('pass');
        expect(run.report.classification.isTrustedPass).toBe(true);
        expect(run.report.classification.reason).toBe('verified_pass');
        expect(run.report.inputUnchanged).toBe(true);
        expect(run.report.scratchTempFileCreated?.verified).toBe(true);
        expect(run.report.scratchTempFileCreated?.outsideReadOnlyInput).toBe(true);
        expect(run.report.scenarioCounts?.total ?? 0).toBeGreaterThan(0);
        expect(run.report.scenarioCounts?.failed).toBe(0);
        expect(run.report.scenarioCounts?.passed).toBe(run.report.scenarioCounts?.total);
        expect(run.diagnosticCode).toBeUndefined();
      });
    });
  },
);
