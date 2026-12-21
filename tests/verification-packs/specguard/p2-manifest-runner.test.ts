import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  computeInputsDigest,
  computeProfileDigest,
  validateApprovedProfileManifest,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../../src/adapters/verification-profiles';
import {
  evaluateP2Execution,
  type P2GherkinDependencySpec,
} from '../../../verification-packs/specguard/p2-evidence';
import {
  getP2SyntheticFixture,
  materializeReadOnlyP2Fixture,
} from '../../../verification-packs/specguard/p2-fixtures';
import {
  P2_CHECK_ID,
  P2_DEFAULT_SANDBOX_BOUNDARY,
  P2_EXECUTOR_REF,
  P2_PROBE_REF,
  P2_PROFILE_VERSION,
  assertP2IsolationBoundary,
  computePythonRuntimeDigest,
  createP2ApprovedManifest,
  createP2ProbeRegistry,
  installP2PackManifest,
} from '../../../verification-packs/specguard/p2-manifest';
import { executeP2IsolatedSpecGuardRun } from '../../../verification-packs/specguard/p2-runner';

const PYTHON_VERSION = '3.12.7';
const PYTHON_EXEC_DIGEST = '1'.repeat(64);
const PYTHON_RUNTIME_DIGEST = computePythonRuntimeDigest({
  pythonVersion: PYTHON_VERSION,
  implementation: 'CPython',
  executableDigest: PYTHON_EXEC_DIGEST,
});
const PYTHON_BIN = '/usr/bin/python3';
const SCRATCH_SHA256 = 'd'.repeat(64);
const ENABLE_PYTHON_DRIVER_TESTS = process.env['POSTBOX_ENABLE_P2_PYTHON_TESTS'] === '1';
const DRIVER_SCRIPT_PATH = fileURLToPath(
  new URL('../../../verification-packs/specguard/scripts/p2-specguard-driver.py', import.meta.url),
);

const GHERKIN_DEPS: readonly P2GherkinDependencySpec[] = Object.freeze([
  Object.freeze({ name: 'behave', version: '1.2.6', digest: '2'.repeat(64) }),
  Object.freeze({ name: 'parse', version: '1.20.2', digest: '3'.repeat(64) }),
]);

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function makeBoundary(
  overrides: Partial<ApprovedSandboxBoundary> = {},
  launchImpl?: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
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
    runBounded:
      launchImpl ??
      (async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: '{}',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      })),
    ...overrides,
  };
}

function makePassingManifest() {
  const fixture = getP2SyntheticFixture('passing');
  return createP2ApprovedManifest({
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  });
}

function makeFailingManifest() {
  const fixture = getP2SyntheticFixture('failing');
  return createP2ApprovedManifest({
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
  });
}

function makePassingDriverObject(): Record<string, unknown> {
  const fixture = getP2SyntheticFixture('passing');
  return {
    trusted: true,
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    scratchTempFileCreated: {
      verified: true,
      relativeFileName: 'catalog-scratch.json',
      byteLength: 142,
      sha256: SCRATCH_SHA256,
      outsideReadOnlyInput: true,
    },
    inputDigestBefore: fixture.contentDigest,
    inputDigestAfter: fixture.contentDigest,
    inputUnchanged: true,
    scenarioCounts: { total: 3, passed: 3, failed: 0, skipped: 0 },
    scenarios: fixture.scenarioNames.map((name) => ({
      name,
      status: 'passed',
      assertionCount: 2,
    })),
  };
}

function makePassingDriverStdout(): string {
  return JSON.stringify(makePassingDriverObject());
}

function makeFailingDriverStdout(): string {
  const fixture = getP2SyntheticFixture('failing');
  return JSON.stringify({
    trusted: true,
    pythonVersion: PYTHON_VERSION,
    pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
    gherkinDependencies: GHERKIN_DEPS,
    fixtureName: fixture.name,
    fixtureDigest: fixture.contentDigest,
    scratchTempFileCreated: {
      verified: true,
      relativeFileName: 'catalog-scratch.json',
      byteLength: 142,
      sha256: SCRATCH_SHA256,
      outsideReadOnlyInput: true,
    },
    inputDigestBefore: fixture.contentDigest,
    inputDigestAfter: fixture.contentDigest,
    inputUnchanged: true,
    scenarioCounts: { total: 3, passed: 2, failed: 1, skipped: 0 },
    scenarios: fixture.scenarioNames.map((name, index) => ({
      name,
      status: index === 1 ? 'failed' : 'passed',
      assertionCount: 2,
    })),
  });
}

function makeTamperedRawManifest(
  overrides: ApprovedProfileManifest['inputs'],
  bodyOverrides: Partial<
    Pick<ApprovedProfileManifest, 'probeRef' | 'executorRef' | 'isolation'>
  > = {},
): ApprovedProfileManifest {
  const base = makePassingManifest();
  const nextInputs = { ...base.inputs, ...overrides };
  const nextInputsDigest = computeInputsDigest(nextInputs);
  const body = {
    checkId: base.checkId,
    profileVersion: base.profileVersion,
    inputs: nextInputs,
    inputsDigest: nextInputsDigest,
    requiredCapabilities: base.requiredCapabilities,
    resourceBounds: base.resourceBounds,
    isolation: bodyOverrides.isolation ?? base.isolation,
    expectedEvidence: base.expectedEvidence,
    probeRef: bodyOverrides.probeRef ?? base.probeRef,
    executorRef: bodyOverrides.executorRef ?? base.executorRef,
  };
  return validateApprovedProfileManifest({
    ...body,
    profileDigest: computeProfileDigest(body),
  });
}

function withTempWorkspace(
  fn: (dirs: {
    root: string;
    fixtureDir: string;
    scratchBase: string;
    checkoutDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p2-runner-test-')));
  const fixtureDir = join(root, 'fixtures');
  const scratchBase = join(root, 'scratch');
  const checkoutDir = join(root, 'checkout');
  mkdirSync(fixtureDir);
  mkdirSync(scratchBase);
  mkdirSync(checkoutDir);
  const done = () => {
    rmSync(root, { recursive: true, force: true });
  };
  return Promise.resolve()
    .then(() => fn({ root, fixtureDir, scratchBase, checkoutDir }))
    .finally(done);
}

function inspectLocalPythonRuntime(): {
  readonly version: string;
  readonly implementation: string;
  readonly executableDigest: string;
  readonly runtimeDigest: string;
} {
  const raw = execFileSync(
    'python3',
    [
      '-c',
      'import hashlib, json, os, platform, sys; p = os.path.realpath(sys.executable); h = hashlib.sha256(open(p, "rb").read()).hexdigest(); i = sys.version_info; print(json.dumps({"version": f"{i.major}.{i.minor}.{i.micro}", "implementation": platform.python_implementation(), "executableDigest": h}))',
    ],
    {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    },
  );
  const parsed = JSON.parse(raw) as {
    version: string;
    implementation: string;
    executableDigest: string;
  };
  return {
    ...parsed,
    runtimeDigest: computePythonRuntimeDigest({
      pythonVersion: parsed.version,
      implementation: parsed.implementation,
      executableDigest: parsed.executableDigest,
    }),
  };
}

function runPythonDriver(
  args: readonly string[],
  stdinPayload: Record<string, unknown>,
  envOverrides: Record<string, string> = {},
): Record<string, unknown> {
  const stdout = execFileSync('python3', [DRIVER_SCRIPT_PATH, ...args], {
    input: JSON.stringify(stdinPayload),
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      PYTHONDONTWRITEBYTECODE: '1',
      ...envOverrides,
    },
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

/** Minimal synthetic gherkin.parser.Parser module for portable driver contract tests only (not real gherkin-official smoke). */
const SYNTHETIC_GHERKIN_PARSER_PY = `__version__ = "9.9.9-synthetic-test"

class Parser:
    def parse(self, text):
        feature_name = ""
        children = []
        current = None
        for raw in text.splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("Feature:"):
                feature_name = line[len("Feature:"):].strip()
            elif line.startswith("Scenario:"):
                current = {"scenario": {"name": line[len("Scenario:"):].strip(), "steps": []}}
                children.append(current)
            elif current is not None:
                parts = line.split(" ", 1)
                if len(parts) != 2 or parts[0] not in ("Given", "When", "Then", "And", "But"):
                    raise ValueError(f"Unsupported synthetic Gherkin syntax: {line}")
                current["scenario"]["steps"].append({"keyword": parts[0] + " ", "text": parts[1].strip()})
        if not feature_name or not children:
            raise ValueError("Missing feature or scenario")
        return {"feature": {"name": feature_name, "children": children}}
`;

describe('P2 Spec Guard manifest, boundary validation, and isolated runner', () => {
  it('pins manifest digests, denies incompatible boundaries and scratch-in-checkout, and distinguishes missing module from passing and assertion-failure runs', async () => {
    const manifest = makePassingManifest();
    expect(manifest.checkId).toBe(P2_CHECK_ID);
    expect(manifest.profileVersion).toBe(P2_PROFILE_VERSION);
    expect(manifest.probeRef).toBe(P2_PROBE_REF);
    expect(manifest.executorRef).toBe(P2_EXECUTOR_REF);
    expect(manifest.isolation.network).toBe('none');
    expect(manifest.isolation.readOnlyInput).toBe(true);
    expect(manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(manifest.isolation.noGitMetadata).toBe(true);
    expect(manifest.isolation.noHostCredentials).toBe(true);
    expect(manifest.isolation.sandboxBoundary).toBe(P2_DEFAULT_SANDBOX_BOUNDARY);
    expect(validateApprovedProfileManifest(manifest).profileDigest).toBe(manifest.profileDigest);

    // Incompatible boundary denied before launch.
    const badBoundary = makeBoundary({ id: 'different-boundary' });
    expect(assertP2IsolationBoundary(badBoundary, manifest)).toEqual({
      ok: false,
      reason: 'sandbox_denied',
    });

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath } = materializeReadOnlyP2Fixture(fixtureDir, 'passing');
      const { filePath: failingPath } = materializeReadOnlyP2Fixture(fixtureDir, 'failing');

      let launched = false;
      const deniedOutcome = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary({ id: 'different-boundary' }, async () => {
          launched = true;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makePassingDriverStdout(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(deniedOutcome).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(launched).toBe(false);

      // Scratch inside checkout denied before launch.
      const scratchInCheckout = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => {
          launched = true;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makePassingDriverStdout(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: checkoutDir,
        checkoutRoots: [checkoutDir],
      });
      expect(scratchInCheckout).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(launched).toBe(false);

      // Missing Gherkin module reported as unavailable dependency_unavailable.
      const missingModule = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({ unavailable: true, reason: 'dependency_unavailable' }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(missingModule).toEqual({ kind: 'unavailable', reason: 'dependency_unavailable' });

      // Passing run captures scrubbed env, readOnlyFiles, and evaluates cleanly via #79.
      let capturedSpec: SandboxLaunchSpec | undefined;
      const passingRun = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async (spec) => {
          capturedSpec = spec;
          return {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makePassingDriverStdout(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(passingRun.kind).toBe('observation');
      expect(capturedSpec?.readOnlyFiles).toContain(filePath);
      expect(capturedSpec?.readOnlyFiles?.length).toBe(2);
      expect(capturedSpec?.env).toEqual({
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        HOME: '/work',
        TMPDIR: '/work',
        PYTHONDONTWRITEBYTECODE: '1',
      });
      if (passingRun.kind === 'observation') {
        const evalPass = evaluateP2Execution({
          checkId: manifest.checkId,
          profileVersion: manifest.profileVersion,
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
          expectedFixtureDigest: getP2SyntheticFixture('passing').contentDigest,
          expectedPythonVersion: PYTHON_VERSION,
          expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
          expectedGherkinDependencies: GHERKIN_DEPS,
          observation: passingRun.observation,
        });
        expect(evalPass.classification.outcome).toBe('pass');
        expect(evalPass.classification.isTrustedPass).toBe(true);
      }

      // Failing catalog run preserves assertion_failure via #79.
      const failingFixture = getP2SyntheticFixture('failing');
      const failingManifest = makeFailingManifest();
      const failingRun = await executeP2IsolatedSpecGuardRun({
        manifest: failingManifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeFailingDriverStdout(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(failingRun.kind).toBe('observation');
      if (failingRun.kind === 'observation') {
        const evalFail = evaluateP2Execution({
          checkId: failingManifest.checkId,
          profileVersion: failingManifest.profileVersion,
          profileDigest: failingManifest.profileDigest,
          inputsDigest: failingManifest.inputsDigest,
          expectedFixtureDigest: failingFixture.contentDigest,
          expectedPythonVersion: PYTHON_VERSION,
          expectedPythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
          expectedGherkinDependencies: GHERKIN_DEPS,
          observation: failingRun.observation,
        });
        expect(evalFail.classification.outcome).toBe('assertion_failure');
        expect(evalFail.classification.isRetainedProductFailure).toBe(true);
      }
    });
  });

  it('installs validated manifest read-only 0o444 and rejects symlinked, trailing-separator, intermediate-symlink dirs, overwrites, swapped fixture pins, and missing parser pins', async () => {
    const manifest = makePassingManifest();
    const failingFixture = getP2SyntheticFixture('failing');
    const swappedManifest = makeTamperedRawManifest({
      fixtureDigest: failingFixture.contentDigest,
    });
    const noParserManifest = makeTamperedRawManifest({
      gherkinDependencies: [{ name: 'parse', version: '1.20.2', digest: '3'.repeat(64) }],
    });

    // Creation denies swapped fixture digest and missing supported Gherkin parser.
    expect(() =>
      createP2ApprovedManifest({
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        fixtureName: 'passing',
        fixtureDigest: failingFixture.contentDigest,
      }),
    ).toThrow();
    expect(() =>
      createP2ApprovedManifest({
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: [{ name: 'parse', version: '1.20.2', digest: '3'.repeat(64) }],
        fixtureName: 'passing',
        fixtureDigest: getP2SyntheticFixture('passing').contentDigest,
      }),
    ).toThrow();

    await withTempWorkspace(async ({ root, fixtureDir, scratchBase, checkoutDir }) => {
      const targetDir = join(root, 'manifests');
      mkdirSync(targetDir);

      // Installation denies swapped fixture digest and missing parser without writing files.
      expect(() => installP2PackManifest(targetDir, 'swapped.json', swappedManifest)).toThrow();
      expect(() => installP2PackManifest(targetDir, 'noparser.json', noParserManifest)).toThrow();
      expect(existsSync(join(targetDir, 'swapped.json'))).toBe(false);
      expect(existsSync(join(targetDir, 'noparser.json'))).toBe(false);

      // Runner consumption denies swapped fixture digest and missing parser before launch.
      const { filePath } = materializeReadOnlyP2Fixture(fixtureDir, 'passing');
      let launched = false;
      const boundary = makeBoundary(undefined, async () => {
        launched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makePassingDriverStdout(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const swappedRun = await executeP2IsolatedSpecGuardRun({
        manifest: swappedManifest,
        boundary,
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(swappedRun).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });
      const noParserRun = await executeP2IsolatedSpecGuardRun({
        manifest: noParserManifest,
        boundary,
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(noParserRun).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Recomputed-digest substitutions for Android probe/executor refs and loopback_isolated network must fail closed at install and run before launch.
      const swappedRefsManifest = makeTamperedRawManifest(
        {},
        {
          probeRef: 'probe.android-specialist-p4',
          executorRef: 'exec.android-specialist-p4',
        },
      );
      const loopbackManifest = makeTamperedRawManifest(
        {},
        {
          isolation: { ...manifest.isolation, network: 'loopback_isolated' },
        },
      );
      expect(() =>
        installP2PackManifest(targetDir, 'android-refs.json', swappedRefsManifest),
      ).toThrow();
      expect(() => installP2PackManifest(targetDir, 'loopback.json', loopbackManifest)).toThrow();
      expect(existsSync(join(targetDir, 'android-refs.json'))).toBe(false);
      expect(existsSync(join(targetDir, 'loopback.json'))).toBe(false);
      expect(
        await executeP2IsolatedSpecGuardRun({
          manifest: swappedRefsManifest,
          boundary,
          fixturePath: filePath,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      ).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });
      expect(
        await executeP2IsolatedSpecGuardRun({
          manifest: loopbackManifest,
          boundary,
          fixturePath: filePath,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      ).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });
      expect(launched).toBe(false);

      const installed = installP2PackManifest(targetDir, 'p2-specguard.json', manifest);
      try {
        expect(statSync(installed).mode & 0o777).toBe(0o444);
        const loaded = JSON.parse(readFileSync(installed, 'utf8'));
        expect(validateApprovedProfileManifest(loaded).profileDigest).toBe(manifest.profileDigest);

        // Overwrite rejected (O_EXCL).
        expect(() => installP2PackManifest(targetDir, 'p2-specguard.json', manifest)).toThrow();
      } finally {
        chmodSync(installed, 0o600);
      }

      // Trailing separator, non-json basename, and path traversal rejected.
      expect(() => installP2PackManifest(`${targetDir}/`, 'second.json', manifest)).toThrow();
      expect(() => installP2PackManifest(targetDir, 'sub/second.json', manifest)).toThrow();
      expect(() => installP2PackManifest(targetDir, 'second.txt', manifest)).toThrow();

      // Symlink dir and intermediate symlink rejected without writing through.
      const linkDir = join(root, 'manifests-link');
      symlinkSync(checkoutDir, linkDir);
      expect(() => installP2PackManifest(linkDir, 'via-link.json', manifest)).toThrow();
      expect(() => installP2PackManifest(`${linkDir}/`, 'via-link.json', manifest)).toThrow();
      expect(existsSync(join(checkoutDir, 'via-link.json'))).toBe(false);

      const childDir = join(checkoutDir, 'child');
      mkdirSync(childDir);
      expect(() =>
        installP2PackManifest(join(linkDir, 'child'), 'via-mid.json', manifest),
      ).toThrow();
      expect(existsSync(join(childDir, 'via-mid.json'))).toBe(false);
    });
  });

  it('rejects missing, NaN, non-positive, network-widened, and over-limit isolation boundaries and builds a valid probe registry', () => {
    const manifest = makePassingManifest();
    const boundary = makeBoundary();

    expect(assertP2IsolationBoundary(undefined, manifest)).toEqual({
      ok: false,
      reason: 'sandbox_denied',
    });
    expect(assertP2IsolationBoundary(makeBoundary({ supportsNetworkModes: [] }), manifest)).toEqual(
      {
        ok: false,
        reason: 'sandbox_denied',
      },
    );
    expect(
      assertP2IsolationBoundary(
        makeBoundary({ enforcesReadOnlyInput: false as unknown as true }),
        manifest,
      ),
    ).toEqual({
      ok: false,
      reason: 'sandbox_denied',
    });
    expect(assertP2IsolationBoundary(makeBoundary({ maxMemoryMb: 128 }), manifest)).toEqual({
      ok: false,
      reason: 'sandbox_denied',
    });

    for (const field of ['maxMemoryMb', 'maxCpus', 'maxPidsLimit', 'maxOutputBytes'] as const) {
      for (const badValue of [undefined, Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
        expect(
          assertP2IsolationBoundary(
            makeBoundary({ [field]: badValue as unknown as number }),
            manifest,
          ),
          `${field}=${String(badValue)}`,
        ).toEqual({
          ok: false,
          reason: 'sandbox_denied',
        });
      }
    }

    expect(
      assertP2IsolationBoundary(boundary, {
        ...manifest,
        isolation: { ...manifest.isolation, network: 'loopback_isolated' },
      }),
    ).toEqual({
      ok: false,
      reason: 'sandbox_denied',
    });
    expect(assertP2IsolationBoundary(boundary, manifest)).toEqual({ ok: true });

    const registry = createP2ProbeRegistry({
      pythonExecutablePath: PYTHON_BIN,
      boundary,
    });
    expect(registry.probes[P2_PROBE_REF]?.executablePath).toBe(PYTHON_BIN);
    expect(registry.probes[P2_PROBE_REF]?.args).toContain('--mode=probe');
    expect(registry.probes[P2_PROBE_REF]?.readOnlyFiles).toHaveLength(1);
    expect(registry.executors.has(P2_EXECUTOR_REF)).toBe(true);
    expect(registry.sandboxBoundaries[boundary.id]).toBe(boundary);
    expect(validateApprovedProfileManifest(manifest, registry).profileDigest).toBe(
      manifest.profileDigest,
    );
    expect(() =>
      createP2ProbeRegistry({
        pythonExecutablePath: PYTHON_BIN,
        boundary,
        probeRef: 'probe.android-specialist-p4',
      }),
    ).toThrow();
    expect(() =>
      createP2ProbeRegistry({
        pythonExecutablePath: PYTHON_BIN,
        boundary,
        executorRef: 'exec.android-specialist-p4',
      }),
    ).toThrow();
  });

  it('fails closed on unreaped processes, truncation, abnormal exits, unexpected exceptions, malformed payloads, and cleanup failures while preserving verified assertion failures', async () => {
    const manifest = makePassingManifest();
    const failingManifest = makeFailingManifest();

    await withTempWorkspace(async ({ fixtureDir, scratchBase, checkoutDir }) => {
      const { filePath } = materializeReadOnlyP2Fixture(fixtureDir, 'passing');
      const { filePath: failingPath } = materializeReadOnlyP2Fixture(fixtureDir, 'failing');

      const cases: readonly {
        readonly name: string;
        readonly manifest?: ApprovedProfileManifest;
        readonly fixturePath?: string;
        readonly outcome: SandboxLaunchOutcome;
        readonly expected: Record<string, unknown>;
      }[] = [
        {
          name: 'unreaped becomes nonretryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: makePassingDriverStdout(),
            outputTruncated: false,
            timedOut: false,
            reaped: false,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'spawn EACCES stays verified startup denial',
          outcome: { kind: 'spawn_error', code: 'EACCES', reaped: true },
          expected: { kind: 'unavailable', reason: 'sandbox_denied' },
        },
        {
          name: 'spawn ENOENT stays verified startup denial',
          outcome: { kind: 'spawn_error', code: 'ENOENT', reaped: true },
          expected: { kind: 'unavailable', reason: 'runtime_unavailable' },
        },
        {
          name: 'spawn error while unreaped becomes nonretryable unknown',
          outcome: { kind: 'spawn_error', code: 'EACCES', reaped: false },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'timeout reaped',
          outcome: {
            kind: 'exited',
            exitCode: null,
            signal: 'SIGKILL',
            stdout: '',
            outputTruncated: false,
            timedOut: true,
            reaped: true,
          },
          expected: { kind: 'unavailable', reason: 'execution_timed_out' },
        },
        {
          name: 'truncated becomes nonretryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: '',
            outputTruncated: true,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'untrusted_observation' },
        },
        {
          name: 'generic abnormal exit becomes nonretryable unknown',
          outcome: {
            kind: 'exited',
            exitCode: 2,
            signal: null,
            stdout: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'abnormal exit with pass stdout rejected as contradictory unknown',
          outcome: {
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: makePassingDriverStdout(),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'contradictory unavailable+trusted',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              unavailable: true,
              reason: 'dependency_unavailable',
              trusted: true,
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'unavailable with extra unknown field rejected',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              unavailable: true,
              reason: 'dependency_unavailable',
              extraField: 'unexpected',
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'observation with empty scratch/count/scenarios rejected',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...makePassingDriverObject(),
              scratchTempFileCreated: {},
              scenarioCounts: {},
              scenarios: [],
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'observation with missing identity rejected',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...makePassingDriverObject(),
              pythonRuntimeDigest: undefined,
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'observation with extra unknown field rejected',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...makePassingDriverObject(),
              extraClaim: true,
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'all-green observation on failing fixture rejected as contradictory',
          manifest: failingManifest,
          fixturePath: failingPath,
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              ...makePassingDriverObject(),
              fixtureName: 'failing',
              fixtureDigest: getP2SyntheticFixture('failing').contentDigest,
              inputDigestBefore: getP2SyntheticFixture('failing').contentDigest,
              inputDigestAfter: getP2SyntheticFixture('failing').contentDigest,
            }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'caller-claim-only reply',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ trusted: true }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'contradictory_observation' },
        },
        {
          name: 'invalid json',
          outcome: {
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: 'not json',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          },
          expected: { kind: 'unknown', reason: 'untrusted_observation' },
        },
      ];

      for (const testCase of cases) {
        const result = await executeP2IsolatedSpecGuardRun({
          manifest: testCase.manifest ?? manifest,
          boundary: makeBoundary(undefined, async () => testCase.outcome),
          fixturePath: testCase.fixturePath ?? filePath,
          pythonExecutablePath: PYTHON_BIN,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        });
        expect(result, testCase.name).toEqual(testCase.expected);
      }

      // Abnormal exit with verified assertion_failure stdout preserves product failure.
      const exitOneFailure = await executeP2IsolatedSpecGuardRun({
        manifest: failingManifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 1,
          signal: null,
          stdout: makeFailingDriverStdout(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(exitOneFailure.kind).toBe('observation');

      // Unexpected exception thrown during runBounded becomes nonretryable unknown.
      const thrownRun = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => {
          throw new Error('unexpected boundary error');
        }),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(thrownRun).toEqual({ kind: 'unknown', reason: 'contradictory_observation' });

      // Scratch cleanup failure on a passing run becomes nonretryable unknown (not retryable unavailable).
      const cleanupFailedOnPass = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makePassingDriverStdout(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        cleanupScratch: () => {
          throw new Error('simulated cleanup failure');
        },
      });
      expect(cleanupFailedOnPass).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });

      // Scratch cleanup failure on a verified assertion failure preserves the product failure.
      const cleanupFailedOnAssertionFailure = await executeP2IsolatedSpecGuardRun({
        manifest: failingManifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeFailingDriverStdout(),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        cleanupScratch: () => {
          throw new Error('simulated cleanup failure');
        },
      });
      expect(cleanupFailedOnAssertionFailure.kind).toBe('observation');
      if (cleanupFailedOnAssertionFailure.kind === 'observation') {
        expect(cleanupFailedOnAssertionFailure.diagnosticCode).toBe('scratch_cleanup_failed');
      }

      // Driver-emitted non-retryable cleanup failure fails closed as unknown with diagnosticCode.
      const driverCleanupUnknown = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            unknown: true,
            reason: 'contradictory_observation',
            diagnosticCode: 'scratch_cleanup_failed',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(driverCleanupUnknown).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });

      // Driver-emitted cleanup failure on verified passing observation fails closed as non-retryable unknown.
      const driverCleanupPass = await executeP2IsolatedSpecGuardRun({
        manifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ...makePassingDriverObject(),
            diagnosticCode: 'scratch_cleanup_failed',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: filePath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(driverCleanupPass).toEqual({
        kind: 'unknown',
        reason: 'contradictory_observation',
        diagnosticCode: 'scratch_cleanup_failed',
      });

      // Driver-emitted cleanup failure on verified assertion failure preserves the product failure.
      const driverCleanupFail = await executeP2IsolatedSpecGuardRun({
        manifest: failingManifest,
        boundary: makeBoundary(undefined, async () => ({
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            ...(JSON.parse(makeFailingDriverStdout()) as Record<string, unknown>),
            diagnosticCode: 'scratch_cleanup_failed',
          }),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
        fixturePath: failingPath,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(driverCleanupFail.kind).toBe('observation');
      if (driverCleanupFail.kind === 'observation') {
        expect(driverCleanupFail.diagnosticCode).toBe('scratch_cleanup_failed');
        expect(driverCleanupFail.observation['diagnosticCode']).toBeUndefined();
      }
    });
  });

  it.skipIf(!ENABLE_PYTHON_DRIVER_TESTS)(
    'derives real Python runtime digest in p2-specguard-driver.py and parses fixtures via verified Gherkin parser API only (opt-in POSTBOX_ENABLE_P2_PYTHON_TESTS=1)',
    async () => {
      const runtime = inspectLocalPythonRuntime();
      const passing = getP2SyntheticFixture('passing');
      const failing = getP2SyntheticFixture('failing');

      await withTempWorkspace(({ root, fixtureDir, scratchBase }) => {
        const pyPathDir = join(root, 'synthetic-gherkin-pkg');
        const gherkinDir = join(pyPathDir, 'gherkin');
        mkdirSync(gherkinDir, { recursive: true });
        writeFileSync(join(gherkinDir, '__init__.py'), '__version__ = "9.9.9-synthetic-test"\n');
        const parserPath = join(gherkinDir, 'parser.py');
        writeFileSync(parserPath, SYNTHETIC_GHERKIN_PARSER_PY);
        const parserDigest = sha256Hex(SYNTHETIC_GHERKIN_PARSER_PY);

        const { filePath: passingPath } = materializeReadOnlyP2Fixture(fixtureDir, 'passing');
        const { filePath: failingPath } = materializeReadOnlyP2Fixture(fixtureDir, 'failing');

        const baseDeps = [
          { name: 'gherkin', version: '9.9.9-synthetic-test', digest: parserDigest },
        ];

        // Mismatched pythonRuntimeDigest (same pythonVersion) must be rejected before readiness or execution.
        const wrongRuntimeDigest = 'f'.repeat(64);
        const probeWrongRuntime = runPythonDriver(
          ['--mode=probe', '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: wrongRuntimeDigest,
              gherkinDependencies: baseDeps,
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        expect(probeWrongRuntime).toEqual({
          ready: false,
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
        });

        const runWrongRuntime = runPythonDriver(
          ['--mode=run', '--fixture-path', passingPath, '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: wrongRuntimeDigest,
              gherkinDependencies: baseDeps,
              fixtureName: 'passing',
              fixtureDigest: passing.contentDigest,
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        expect(runWrongRuntime).toEqual({ unavailable: true, reason: 'runtime_unavailable' });

        // Stub package without gherkin.parser.Parser must fail closed as dependency_unavailable.
        const stubDir = join(root, 'stub-pkg');
        const stubGherkinDir = join(stubDir, 'gherkin');
        mkdirSync(stubGherkinDir, { recursive: true });
        const stubInit = '__version__ = "9.9.9-synthetic-test"\n';
        writeFileSync(join(stubGherkinDir, '__init__.py'), stubInit);
        const probeStub = runPythonDriver(
          ['--mode=probe', '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: [
                { name: 'gherkin', version: '9.9.9-synthetic-test', digest: sha256Hex(stubInit) },
              ],
            },
          },
          { PYTHONPATH: stubDir },
        );
        expect(probeStub).toEqual({
          ready: false,
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
        });

        // Manifest without supported Gherkin parser (only 'parse') must fail closed.
        const parseOnlyDir = join(root, 'parse-only');
        mkdirSync(parseOnlyDir, { recursive: true });
        const parseContent = '__version__ = "1.20.2"\n';
        writeFileSync(join(parseOnlyDir, 'parse.py'), parseContent);
        const probeParseOnly = runPythonDriver(
          ['--mode=probe', '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: [
                { name: 'parse', version: '1.20.2', digest: sha256Hex(parseContent) },
              ],
            },
          },
          { PYTHONPATH: parseOnlyDir },
        );
        expect(probeParseOnly).toEqual({
          ready: false,
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
        });

        // Real runtime digest + synthetic parser API: probe succeeds, passing run passes, failing run fails.
        const probeOk = runPythonDriver(
          ['--mode=probe', '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: baseDeps,
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        expect(probeOk['ready']).toBe(true);
        expect(probeOk['evidenceDigest']).toMatch(/^[0-9a-f]{64}$/);

        const runPass = runPythonDriver(
          ['--mode=run', '--fixture-path', passingPath, '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: baseDeps,
              fixtureName: 'passing',
              fixtureDigest: passing.contentDigest,
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        const evalPass = evaluateP2Execution({
          checkId: P2_CHECK_ID,
          profileVersion: P2_PROFILE_VERSION,
          profileDigest: 'a'.repeat(64),
          inputsDigest: 'b'.repeat(64),
          expectedFixtureDigest: passing.contentDigest,
          expectedPythonVersion: runtime.version,
          expectedPythonRuntimeDigest: runtime.runtimeDigest,
          expectedGherkinDependencies: baseDeps,
          observation: runPass,
        });
        expect(evalPass.classification.outcome).toBe('pass');
        expect(evalPass.classification.isTrustedPass).toBe(true);

        const runFail = runPythonDriver(
          ['--mode=run', '--fixture-path', failingPath, '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: baseDeps,
              fixtureName: 'failing',
              fixtureDigest: failing.contentDigest,
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        const evalFail = evaluateP2Execution({
          checkId: P2_CHECK_ID,
          profileVersion: P2_PROFILE_VERSION,
          profileDigest: 'a'.repeat(64),
          inputsDigest: 'b'.repeat(64),
          expectedFixtureDigest: failing.contentDigest,
          expectedPythonVersion: runtime.version,
          expectedPythonRuntimeDigest: runtime.runtimeDigest,
          expectedGherkinDependencies: baseDeps,
          observation: runFail,
        });
        expect(evalFail.classification.outcome).toBe('assertion_failure');
        expect(evalFail.classification.isRetainedProductFailure).toBe(true);

        // Unsupported step must fail closed (fixture_unavailable).
        const unsupportedPath = join(fixtureDir, 'unsupported.feature');
        const unsupportedContent = `Feature: Unsupported\n  Scenario: Bad step\n    Given an unsupported synthetic clause\n    When nothing happens\n    Then nothing matches\n`;
        writeFileSync(unsupportedPath, unsupportedContent);
        const runUnsupported = runPythonDriver(
          ['--mode=run', '--fixture-path', unsupportedPath, '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: baseDeps,
              fixtureName: 'passing',
              fixtureDigest: sha256Hex(unsupportedContent),
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        expect(runUnsupported).toEqual({ unavailable: true, reason: 'fixture_unavailable' });

        // Missing step must fail closed (fixture_unavailable).
        const missingStepPath = join(fixtureDir, 'missing-step.feature');
        const missingStepContent = `Feature: Missing\n  Scenario: Catalog lists available public item\n    Given a synthetic catalog with item "CAT-001" priced at 10\n    When the catalog entry is validated\n`;
        writeFileSync(missingStepPath, missingStepContent);
        const runMissingStep = runPythonDriver(
          ['--mode=run', '--fixture-path', missingStepPath, '--scratch-dir', scratchBase],
          {
            inputs: {
              pythonVersion: runtime.version,
              pythonRuntimeDigest: runtime.runtimeDigest,
              gherkinDependencies: baseDeps,
              fixtureName: 'passing',
              fixtureDigest: sha256Hex(missingStepContent),
            },
          },
          { PYTHONPATH: pyPathDir },
        );
        expect(runMissingStep).toEqual({ unavailable: true, reason: 'fixture_unavailable' });

        // Ownership & cleanup regressions via in-memory Python mocks:
        const ownershipCheckScript = [
          'import importlib.util, io, json, os, sys',
          'from unittest import mock',
          `spec = importlib.util.spec_from_file_location("p2_driver", ${JSON.stringify(DRIVER_SCRIPT_PATH)})`,
          'mod = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(mod)',
          `scratch = ${JSON.stringify(scratchBase)}`,
          `scratch_fail = ${JSON.stringify(join(scratchBase, 'fail-sub'))}`,
          `scratch_pass = ${JSON.stringify(join(scratchBase, 'pass-sub'))}`,
          'os.makedirs(scratch_fail, exist_ok=True); os.makedirs(scratch_pass, exist_ok=True)',
          'unlinks = []',
          'def rec_unlink(p): unlinks.append(p)',
          'with mock.patch.object(mod.os, "open", side_effect=FileExistsError("exists")), mock.patch.object(mod.os, "unlink", side_effect=rec_unlink):',
          '    excl_res = mod.create_and_verify_scratch_file(scratch, b"abc")',
          'excl_unlinks = len(unlinks)',
          'unlinks.clear()',
          'def rec_perm_unlink(p): unlinks.append(p); raise PermissionError("denied")',
          'buf = io.BytesIO(b"abc")',
          'class FakeFile:',
          '    def __enter__(self): return buf',
          '    def __exit__(self, *a): return False',
          'with mock.patch.object(mod.os, "open", return_value=42), mock.patch.object(mod.os, "write", return_value=3), mock.patch.object(mod.os, "fsync"), mock.patch.object(mod.os, "close"), mock.patch("builtins.open", return_value=FakeFile()), mock.patch.object(mod.os, "unlink", side_effect=rec_perm_unlink):',
          '    perm_res = mod.create_and_verify_scratch_file(scratch, b"abc")',
          'perm_unlinks = len(unlinks)',
          '# handle_run on failing fixture + unlink PermissionError preserves verified product failure with diagnosticCode.',
          `sys.path.insert(0, ${JSON.stringify(pyPathDir)})`,
          'out_fail = io.StringIO()',
          `payload_fail = {"inputs": {"pythonVersion": ${JSON.stringify(runtime.version)}, "pythonRuntimeDigest": ${JSON.stringify(runtime.runtimeDigest)}, "gherkinDependencies": ${JSON.stringify(baseDeps)}, "fixtureName": "failing", "fixtureDigest": ${JSON.stringify(failing.contentDigest)}}}`,
          'with mock.patch.object(mod.os, "unlink", side_effect=PermissionError("denied")), mock.patch.object(mod.sys, "stdout", out_fail):',
          `    mod.handle_run(payload_fail, ${JSON.stringify(failingPath)}, scratch_fail)`,
          'out_pass = io.StringIO()',
          `payload_pass = {"inputs": {"pythonVersion": ${JSON.stringify(runtime.version)}, "pythonRuntimeDigest": ${JSON.stringify(runtime.runtimeDigest)}, "gherkinDependencies": ${JSON.stringify(baseDeps)}, "fixtureName": "passing", "fixtureDigest": ${JSON.stringify(passing.contentDigest)}}}`,
          'with mock.patch.object(mod.os, "unlink", side_effect=PermissionError("denied")), mock.patch.object(mod.sys, "stdout", out_pass):',
          `    mod.handle_run(payload_pass, ${JSON.stringify(passingPath)}, scratch_pass)`,
          'print(json.dumps({"excl_res": excl_res, "excl_unlinks": excl_unlinks, "perm_res": perm_res, "perm_unlinks": perm_unlinks, "fail_emit": json.loads(out_fail.getvalue()), "pass_emit": json.loads(out_pass.getvalue())}))',
        ].join('\n');
        const ownershipRaw = execFileSync('python3', ['-c', ownershipCheckScript], {
          encoding: 'utf8',
          timeout: 5_000,
          maxBuffer: 64 * 1024,
          env: {
            PATH: process.env['PATH'] ?? '/usr/bin:/bin',
            LANG: 'C.UTF-8',
            LC_ALL: 'C.UTF-8',
            PYTHONDONTWRITEBYTECODE: '1',
          },
        });
        const ownership = JSON.parse(ownershipRaw) as {
          excl_res: unknown;
          excl_unlinks: number;
          perm_res: unknown;
          perm_unlinks: number;
          fail_emit: Record<string, unknown>;
          pass_emit: Record<string, unknown>;
        };
        expect(ownership.excl_res).toBeNull();
        expect(ownership.excl_unlinks).toBe(0);
        expect(ownership.perm_res).toBeNull();
        expect(ownership.perm_unlinks).toBe(1);
        expect(ownership.pass_emit).toEqual({
          unknown: true,
          reason: 'contradictory_observation',
          diagnosticCode: 'scratch_cleanup_failed',
        });
        expect(ownership.fail_emit['diagnosticCode']).toBe('scratch_cleanup_failed');
        expect((ownership.fail_emit['scenarioCounts'] as { failed: number }).failed).toBe(1);
      });
    },
  );
});
