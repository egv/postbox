import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import {
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  resolveCheckReadinessStatus,
  type ApprovedProbeHandlerRegistry,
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
  P4_EXECUTOR_REF,
  P4_PROBE_REF,
  createP4ApprovedManifest,
  createP4ProbeRegistry,
  createP4TrustedPackConfig,
  getP4SyntheticFixture,
  installP4PackManifest,
  probeP4AndroidReadiness,
  runP4AndroidSpecialistCheck,
  type P4EvidenceReport,
  type P4PinnedLibrary,
} from '../../../verification-packs/android';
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
} from '../../../verification-packs/specguard';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NOW_ISO = '2026-12-21T12:00:00.000Z';
const BASE_SHA = 'a'.repeat(40);
const COMMIT_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const SOURCE_DIGEST = '4'.repeat(64);
const POLICY_DIGEST = '5'.repeat(64);
const REQUIRED_CHECKS_DIGEST = '6'.repeat(64);

// P2 synthetic constants
const PYTHON_VERSION = '3.12.7';
const PYTHON_RUNTIME_DIGEST = computePythonRuntimeDigest({
  pythonVersion: PYTHON_VERSION,
  implementation: 'CPython',
  executableDigest: '1'.repeat(64),
});
const PYTHON_BIN = '/usr/bin/python3';
const P2_SCRATCH_SHA256 = 'd'.repeat(64);
const GHERKIN_DEPS: readonly P2GherkinDependencySpec[] = Object.freeze([
  Object.freeze({ name: 'gherkin', version: '29.0.0', digest: '2'.repeat(64) }),
]);

// P4 synthetic constants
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
const REQUIRED_LIBS: readonly P4PinnedLibrary[] = Object.freeze([
  Object.freeze({ name: 'libc++.so', version: '17.0.6', digest: '3'.repeat(64) }),
  Object.freeze({ name: 'libvulkan.so.1', version: '1.3.280', digest: '4'.repeat(64) }),
]);

const HYGIENE_SCAN_ROOTS = [
  'verification-packs/specguard',
  'tests/verification-packs/specguard',
  'verification-packs/android',
  'tests/verification-packs/android',
] as const;

const GENERATED_DIR_NAMES = new Set(['__pycache__']);
const GENERATED_FILE_SUFFIXES = ['.pyc', '.pyo'] as const;
const GENERATED_FILE_NAMES = new Set(['.DS_Store']);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
// Non-disclosing SHA-256 denylist of normalized forbidden private tokens.
// Do NOT embed plaintext private names, host values, or credentials here.
const APPROVED_PRIVATE_TOKEN_DIGESTS: ReadonlySet<string> = new Set<string>([
  'd4d8ca26c5176114cdb87e54deb0b363742a6cd0c5f3e80b55d899109320a563',
]);

const HYGIENE_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  {
    label: 'POSIX host home directory path',
    regex: new RegExp(`/${'(?:home|Users)'}/[A-Za-z0-9._-]+`),
  },
  {
    label: 'Windows host home directory path',
    regex: new RegExp(`[A-Za-z]:${'\\\\Users\\\\'}[A-Za-z0-9._-]+`, 'i'),
  },
  {
    label: 'embedded private key header',
    regex: new RegExp(`-----BEGIN ${'(?:RSA |EC |OPENSSH )?'}PRIVATE KEY-----`),
  },
  {
    label: 'explicit 32-hex machine/boot identifier',
    regex: /\b(?:machine|boot)[-_]?id\s*[:=]\s*["']?[0-9a-f]{32}\b/i,
  },
  {
    label: 'explicit UUID machine/host/device identifier',
    regex:
      /\b(?:machine|host|device)[-_]?id\s*[:=]\s*["']?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  },
];

const ajv = new Ajv({
  strict: false,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
  validateFormats: false,
});
ajv.addSchema({ $id: 'urn:test:p2-p4-combined-shared', $defs: sharedSchemaDefinitions });

function assertValidVerificationCheckResult(value: unknown): void {
  const validate = ajv.getSchema('urn:test:p2-p4-combined-shared#/$defs/VerificationCheckResult');
  if (!validate) {
    throw new Error('Missing VerificationCheckResult schema');
  }
  const ok = validate(value);
  expect(ok, JSON.stringify(validate.errors ?? [])).toBe(true);
}

function toCheckResult(report: P2EvidenceReport | P4EvidenceReport, scopeId: string) {
  return {
    target: {
      kind: 'candidate',
      scopeId,
      runId: `run-${scopeId}`,
      taskId: `task-${scopeId}`,
      workAttempt: 0,
      originalProducerMemberId: 'member-combined',
      originalProducerUserId: 'user-combined',
      baseSha: BASE_SHA,
      commitSha: COMMIT_SHA,
      treeSha: TREE_SHA,
      sourceDigest: SOURCE_DIGEST,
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

function makeP2Boundary(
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

function makeP4Boundary(
  launchImpl: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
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
    runBounded: launchImpl,
    ...overrides,
  };
}

function makeP2ObservationStdout(fixtureName: P2FixtureName, extra: Record<string, unknown> = {}) {
  const fixture = getP2SyntheticFixture(fixtureName);
  const scenarios = fixture.scenarioNames.map((name, index) => ({
    name,
    status: fixtureName === 'failing' && index === 1 ? 'failed' : 'passed',
    assertionCount: 2,
  }));
  const passed = scenarios.filter((entry) => entry.status === 'passed').length;
  const failed = scenarios.filter((entry) => entry.status === 'failed').length;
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
      sha256: P2_SCRATCH_SHA256,
      outsideReadOnlyInput: true,
    },
    inputDigestBefore: fixture.contentDigest,
    inputDigestAfter: fixture.contentDigest,
    inputUnchanged: true,
    scenarioCounts: { total: scenarios.length, passed, failed, skipped: 0 },
    scenarios,
    ...extra,
  });
}

function makeP4Manifest(fixtureName: 'known_ready' | 'assertion_failing'): ApprovedProfileManifest {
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

function makeP4Observation(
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

function mergeProbeRegistries(
  first: ApprovedProbeHandlerRegistry,
  second: ApprovedProbeHandlerRegistry,
): ApprovedProbeHandlerRegistry {
  for (const key of Object.keys(second.probes)) {
    expect(key in first.probes, `Colliding probeRef: ${key}`).toBe(false);
  }
  for (const executor of second.executors) {
    expect(first.executors.has(executor), `Colliding executorRef: ${executor}`).toBe(false);
  }
  for (const boundaryId of Object.keys(second.sandboxBoundaries)) {
    expect(
      boundaryId in first.sandboxBoundaries,
      `Colliding sandbox boundary id: ${boundaryId}`,
    ).toBe(false);
  }
  return {
    probes: { ...first.probes, ...second.probes },
    executors: new Set([...first.executors, ...second.executors]),
    sandboxBoundaries: { ...first.sandboxBoundaries, ...second.sandboxBoundaries },
  };
}

function withTempWorkspace(
  fn: (dirs: {
    root: string;
    catalogDir: string;
    scratchBase: string;
    checkoutDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-p2-p4-combined-')));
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

function assertNoLeakedTokens(value: unknown, tokens: readonly string[]): void {
  const serialized = JSON.stringify(value);
  for (const token of tokens) {
    expect(serialized).not.toContain(token);
  }
}

interface CollectedFiles {
  readonly files: string[];
  readonly symlinks: string[];
}

function isGeneratedArtifact(entry: string): boolean {
  if (GENERATED_FILE_NAMES.has(entry)) return true;
  return GENERATED_FILE_SUFFIXES.some((suffix) => entry.endsWith(suffix));
}

function collectDeliverableFiles(baseDir: string, relativeDir: string): CollectedFiles {
  const segments = relativeDir.split(/[\\/]+/).filter((part) => part.length > 0 && part !== '.');
  if (segments.length === 0 || segments.some((part) => part === '..')) {
    throw new Error(`Invalid relative scan root`);
  }
  // Refuse symlink components at any intermediate parent or starting root before enumeration.
  let currentPath = baseDir;
  let currentRel = '';
  for (const segment of segments) {
    currentPath = join(currentPath, segment);
    currentRel = currentRel === '' ? segment : join(currentRel, segment);
    const componentStat = lstatSync(currentPath);
    if (componentStat.isSymbolicLink()) {
      return { files: [], symlinks: [currentRel] };
    }
    if (!componentStat.isDirectory()) {
      return { files: [], symlinks: [] };
    }
  }
  const files: string[] = [];
  const symlinks: string[] = [];
  for (const entry of readdirSync(currentPath)) {
    if (GENERATED_DIR_NAMES.has(entry)) continue;
    const fullPath = join(currentPath, entry);
    const relPath = join(currentRel, entry);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      symlinks.push(relPath);
      continue;
    }
    if (st.isDirectory()) {
      const nested = collectDeliverableFiles(baseDir, relPath);
      files.push(...nested.files);
      symlinks.push(...nested.symlinks);
    } else if (st.isFile() && !isGeneratedArtifact(entry)) {
      files.push(relPath);
    }
  }
  return { files: files.sort(), symlinks: symlinks.sort() };
}

function loadPrivateTokenDigestDenylist(): ReadonlySet<string> {
  const denylist = new Set<string>(APPROVED_PRIVATE_TOKEN_DIGESTS);
  const rawEnv = process.env['POSTBOX_HYGIENE_DENY_DIGESTS'] ?? '';
  for (const part of rawEnv.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (SHA256_HEX_PATTERN.test(normalized)) {
      denylist.add(normalized);
    }
  }
  return denylist;
}

function extractNormalizedTokens(content: string): Set<string> {
  const tokens = new Set<string>();
  const rawTokens = content.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}/g) ?? [];
  for (const raw of rawTokens) {
    const lower = raw.toLowerCase();
    tokens.add(lower);
    for (const dotted of lower.split('.')) {
      if (dotted.length >= 2) {
        tokens.add(dotted);
      }
      for (const piece of dotted.split(/[_-]+/)) {
        if (piece.length >= 2) {
          tokens.add(piece);
        }
      }
    }
  }
  return tokens;
}

function findHygieneViolations(
  fileLabel: string,
  content: string,
  forbiddenTokenDigests: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  for (const rule of HYGIENE_PATTERNS) {
    if (rule.regex.test(content)) {
      violations.push(`${fileLabel}: matched ${rule.label}`);
    }
  }
  if (forbiddenTokenDigests.size > 0) {
    for (const token of extractNormalizedTokens(content)) {
      const digest = createHash('sha256').update(token, 'utf8').digest('hex');
      if (forbiddenTokenDigests.has(digest)) {
        violations.push(`${fileLabel}: matched forbidden private token digest`);
        break;
      }
    }
  }
  return violations;
}

describe('Combined P2 Spec Guard + P4 Android specialist pack acceptance', () => {
  it('installs P2 and P4 into one #79 catalog with disjoint refs and evaluates readiness independently', async () => {
    await withTempWorkspace(async ({ root, catalogDir, scratchBase, checkoutDir }) => {
      const now = new Date(NOW_ISO);
      const p2ReadyBoundary = makeP2Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: 'e'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const p4ReadyBoundary = makeP4Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ ready: true, evidenceDigest: 'f'.repeat(64) }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));

      const p2Config = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: p2ReadyBoundary,
      });
      const p4Manifest = makeP4Manifest('known_ready');
      const p4Registry = createP4ProbeRegistry({
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        probeFixturePath: PROBE_FIXTURE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        boundary: p4ReadyBoundary,
      });
      const p4Config = createP4TrustedPackConfig({
        manifest: p4Manifest,
        boundary: p4ReadyBoundary,
        emulatorExecutableInSandbox: EMULATOR_BIN,
        adbExecutableInSandbox: ADB_BIN,
        avdImageInSandbox: AVD_IMAGE_PATH,
        libraryDirInSandbox: LIBRARY_DIR,
        probeFixturePath: PROBE_FIXTURE_PATH,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
        now: () => now,
      });

      // Disjoint profile identifiers
      expect(P2_CHECK_ID).not.toBe(P4_CHECK_ID);
      expect(P2_PROBE_REF).not.toBe(P4_PROBE_REF);
      expect(P2_EXECUTOR_REF).not.toBe(P4_EXECUTOR_REF);

      const p2ManifestPath = installP2PackManifest(
        catalogDir,
        'p2-specguard.json',
        p2Config.manifest,
      );
      const p4ManifestPath = installP4PackManifest(catalogDir, 'p4-android.json', p4Manifest);
      try {
        const mergedRegistry = mergeProbeRegistries(p2Config.registry, p4Registry);
        const catalog = loadApprovedProfileCatalog(catalogDir, mergedRegistry);

        expect(catalog.size).toBe(2);
        expect(catalog.get(P2_CHECK_ID)?.profileDigest).toBe(p2Config.manifest.profileDigest);
        expect(catalog.get(P4_CHECK_ID)?.profileDigest).toBe(p4Manifest.profileDigest);

        // Both ready independently on compatible boundaries
        const p2ReadyProbe = await probeP2SpecGuardReadiness(p2Config, {
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        });
        const p4ReadyProbe = await probeP4AndroidReadiness(p4Config);
        expect(p2ReadyProbe.status).toBe('ready');
        expect(p4ReadyProbe.status).toBe('ready');

        const bothReadyProbes = new Map<string, ProfileProbeResult>([
          [P2_CHECK_ID, p2ReadyProbe],
          [P4_CHECK_ID, p4ReadyProbe],
        ]);
        expect(
          resolveCheckReadinessStatus(P2_CHECK_ID, catalog, bothReadyProbes, { now }).status,
        ).toBe('ready');
        expect(
          resolveCheckReadinessStatus(P4_CHECK_ID, catalog, bothReadyProbes, { now }).status,
        ).toBe('ready');

        // P4 denied on #79 network:'none' boundary while P2 remains independently ready
        const bwrapNetworkNone = createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY);
        const p4DeniedConfig = createP4TrustedPackConfig({
          manifest: p4Manifest,
          boundary: bwrapNetworkNone,
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          probeFixturePath: PROBE_FIXTURE_PATH,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
          now: () => now,
        });
        const p4DeniedProbe = await probeP4AndroidReadiness(p4DeniedConfig);
        expect(p4DeniedProbe.status).toBe('unready');
        expect(p4DeniedProbe.outcome).toBe('unavailable');
        expect(p4DeniedProbe.reason).toBe('sandbox_denied');
        assertNoLeakedTokens(p4DeniedProbe, [root, scratchBase, checkoutDir]);

        const mixedProbes = new Map<string, ProfileProbeResult>([
          [P2_CHECK_ID, p2ReadyProbe],
          [P4_CHECK_ID, p4DeniedProbe],
        ]);
        const p2MixedStatus = resolveCheckReadinessStatus(P2_CHECK_ID, catalog, mixedProbes, {
          now,
        });
        const p4MixedStatus = resolveCheckReadinessStatus(P4_CHECK_ID, catalog, mixedProbes, {
          now,
        });
        expect(p2MixedStatus.status).toBe('ready');
        expect(p4MixedStatus).toEqual({
          status: 'temporarily_unavailable',
          checkId: P4_CHECK_ID,
          reason: 'sandbox_denied',
          waitable: true,
          failClosed: true,
        });

        // Unknown check remains unconfigured_profile
        expect(
          resolveCheckReadinessStatus('combined.unknown-check', catalog, mixedProbes, { now }),
        ).toEqual({
          status: 'unconfigured_profile',
          checkId: 'combined.unknown-check',
          reason: 'unconfigured_profile',
          waitable: false,
          failClosed: true,
        });
      } finally {
        chmodSync(p2ManifestPath, 0o600);
        chmodSync(p4ManifestPath, 0o600);
      }
    });
  });

  it('runs both packs end-to-end across pass, assertion_failure, unavailable reasons, and scratch-in-checkout with valid #79 schemas and zero leaked paths/secrets', async () => {
    await withTempWorkspace(async ({ root, scratchBase, checkoutDir }) => {
      const secretMarker = 'COMBINED_SECRET_TOKEN_MARKER';
      const leakedTokens = [root, scratchBase, checkoutDir, secretMarker];

      // P2 pass
      const p2PassBoundary = makeP2Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: makeP2ObservationStdout('passing', { note: `${secretMarker} ${scratchBase}` }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const p2PassConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: p2PassBoundary,
      });
      const p2Pass = await runP2SpecGuardCheck({
        config: p2PassConfig,
        boundary: p2PassBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(p2Pass.report.classification.outcome).toBe('pass');
      expect(p2Pass.report.classification.isTrustedPass).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(p2Pass.report, 'scope-p2-pass'));
      assertNoLeakedTokens(p2Pass, leakedTokens);

      // P2 assertion_failure
      const p2FailBoundary = makeP2Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: makeP2ObservationStdout('failing', { note: `${secretMarker} ${checkoutDir}` }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const p2FailConfig = createP2TrustedPackConfig({
        fixtureName: 'failing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: p2FailBoundary,
      });
      const p2Fail = await runP2SpecGuardCheck({
        config: p2FailConfig,
        boundary: p2FailBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(p2Fail.report.classification.outcome).toBe('assertion_failure');
      expect(p2Fail.report.classification.isRetainedProductFailure).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(p2Fail.report, 'scope-p2-fail'));
      assertNoLeakedTokens(p2Fail, leakedTokens);

      // P2 missing module unavailable
      const p2MissingModBoundary = makeP2Boundary(async () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ unavailable: true, reason: 'dependency_unavailable' }),
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      }));
      const p2MissingModConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: p2MissingModBoundary,
      });
      const p2MissingMod = await runP2SpecGuardCheck({
        config: p2MissingModConfig,
        boundary: p2MissingModBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: scratchBase,
        checkoutRoots: [checkoutDir],
      });
      expect(p2MissingMod.report.classification.outcome).toBe('unavailable');
      expect(p2MissingMod.report.classification.reason).toBe('dependency_unavailable');
      assertValidVerificationCheckResult(toCheckResult(p2MissingMod.report, 'scope-p2-dep'));
      assertNoLeakedTokens(p2MissingMod, leakedTokens);

      // P2 scratch-in-checkout fails closed before launch
      let p2CheckoutLaunched = false;
      const p2CheckoutBoundary = makeP2Boundary(async () => {
        p2CheckoutLaunched = true;
        return {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: makeP2ObservationStdout('passing'),
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        };
      });
      const p2CheckoutConfig = createP2TrustedPackConfig({
        fixtureName: 'passing',
        pythonVersion: PYTHON_VERSION,
        pythonRuntimeDigest: PYTHON_RUNTIME_DIGEST,
        gherkinDependencies: GHERKIN_DEPS,
        pythonExecutablePath: PYTHON_BIN,
        boundary: p2CheckoutBoundary,
      });
      const p2CheckoutDenied = await runP2SpecGuardCheck({
        config: p2CheckoutConfig,
        boundary: p2CheckoutBoundary,
        pythonExecutablePath: PYTHON_BIN,
        scratchBaseDir: checkoutDir,
        checkoutRoots: [checkoutDir],
      });
      expect(p2CheckoutLaunched).toBe(false);
      expect(p2CheckoutDenied.report.classification.outcome).toBe('unavailable');
      expect(p2CheckoutDenied.report.classification.reason).toBe('sandbox_denied');
      assertValidVerificationCheckResult(
        toCheckResult(p2CheckoutDenied.report, 'scope-p2-checkout'),
      );
      assertNoLeakedTokens(p2CheckoutDenied, leakedTokens);

      // P4 pass
      const p4Pass = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeP4Manifest('known_ready'),
          boundary: makeP4Boundary(async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify(
              makeP4Observation('known_ready', { note: `${secretMarker} ${scratchBase}` }),
            ),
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
      expect(p4Pass.report.classification.outcome).toBe('pass');
      expect(p4Pass.report.classification.isTrustedPass).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(p4Pass.report, 'scope-p4-pass'));
      assertNoLeakedTokens(p4Pass, leakedTokens);

      // P4 assertion_failure
      const p4Fail = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeP4Manifest('assertion_failing'),
          boundary: makeP4Boundary(async () => ({
            kind: 'exited',
            exitCode: 1,
            signal: null,
            stdout: JSON.stringify(
              makeP4Observation('assertion_failing', { note: `${secretMarker} ${checkoutDir}` }),
            ),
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
      expect(p4Fail.report.classification.outcome).toBe('assertion_failure');
      expect(p4Fail.report.classification.isRetainedProductFailure).toBe(true);
      assertValidVerificationCheckResult(toCheckResult(p4Fail.report, 'scope-p4-fail'));
      assertNoLeakedTokens(p4Fail, leakedTokens);

      // P4 incompatible boundary (network:'none')
      const p4Incompatible = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeP4Manifest('known_ready'),
          boundary: createLinuxCgroupBwrapBoundary(P4_DEFAULT_SANDBOX_BOUNDARY),
          emulatorExecutableInSandbox: EMULATOR_BIN,
          adbExecutableInSandbox: ADB_BIN,
          avdImageInSandbox: AVD_IMAGE_PATH,
          libraryDirInSandbox: LIBRARY_DIR,
          scratchBaseDir: scratchBase,
          checkoutRoots: [checkoutDir],
        }),
      );
      expect(p4Incompatible.runOutcome).toEqual({ kind: 'unavailable', reason: 'sandbox_denied' });
      expect(p4Incompatible.report.classification.outcome).toBe('unavailable');
      expect(p4Incompatible.report.classification.reason).toBe('sandbox_denied');
      assertValidVerificationCheckResult(toCheckResult(p4Incompatible.report, 'scope-p4-incompat'));
      assertNoLeakedTokens(p4Incompatible, leakedTokens);

      // P4 missing library & denied socket unavailable
      for (const reason of ['dependency_unavailable', 'sandbox_denied'] as const) {
        const p4Unavail = await runP4AndroidSpecialistCheck(
          createP4TrustedPackConfig({
            manifest: makeP4Manifest('known_ready'),
            boundary: makeP4Boundary(async () => ({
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
        expect(p4Unavail.runOutcome).toEqual({ kind: 'unavailable', reason });
        expect(p4Unavail.report.classification.outcome).toBe('unavailable');
        expect(p4Unavail.report.classification.reason).toBe(reason);
        assertValidVerificationCheckResult(toCheckResult(p4Unavail.report, `scope-p4-${reason}`));
        assertNoLeakedTokens(p4Unavail, leakedTokens);
      }

      // P4 scratch-in-checkout fails closed before launch
      let p4CheckoutLaunched = false;
      const p4CheckoutDenied = await runP4AndroidSpecialistCheck(
        createP4TrustedPackConfig({
          manifest: makeP4Manifest('known_ready'),
          boundary: makeP4Boundary(async () => {
            p4CheckoutLaunched = true;
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify(makeP4Observation('known_ready')),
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
      expect(p4CheckoutLaunched).toBe(false);
      expect(p4CheckoutDenied.runOutcome).toEqual({
        kind: 'unavailable',
        reason: 'sandbox_denied',
      });
      assertValidVerificationCheckResult(
        toCheckResult(p4CheckoutDenied.report, 'scope-p4-checkout'),
      );
      assertNoLeakedTokens(p4CheckoutDenied, leakedTokens);
    });
  });

  it('passes deterministic runner-independent public-hygiene audit with positive and negative controls across all deliverable P2 and P4 files', () => {
    const samplePosixHome = `/${'ho'}${'me'}/synthetic-user`;
    const sampleWinHome = `C:${'\\Us'}${'ers\\'}synthetic-user`;
    const sampleKeyHeader = `-----BEGIN ${'PRI'}VATE KEY-----`;
    const sampleMachineHex = `machine-id: ${'a'.repeat(32)}`;
    const sampleUuidValue = ['12345678', '1234', '1234', '1234', '123456789abc'].join('-');
    const sampleDeviceUuid = `device_id=${sampleUuidValue}`;
    const syntheticPrivateToken = 'synthetic-private-project-alpha';
    const syntheticTokenDigest = createHash('sha256')
      .update(syntheticPrivateToken, 'utf8')
      .digest('hex');
    const syntheticDenylist = new Set<string>([syntheticTokenDigest]);

    // Negative controls: generic runner/sandbox words must never trigger violations.
    const cleanSample = [
      'const scratchRoot = "/work/sandbox";',
      'const role = "runner";',
      'const serial = "emulator-5554";',
      'const component = "synthetic.fixture.p4";',
      'const loopback = "127.0.0.1";',
    ].join('\n');
    expect(findHygieneViolations('controls/clean.ts', cleanSample, syntheticDenylist)).toEqual([]);

    // Positive controls: explicit host paths, key headers, machine IDs, and denylisted token digests.
    const positiveCases: readonly {
      readonly label: string;
      readonly content: string;
      readonly leaked: string;
    }[] = [
      {
        label: 'POSIX host home directory path',
        content: samplePosixHome,
        leaked: samplePosixHome,
      },
      { label: 'Windows host home directory path', content: sampleWinHome, leaked: sampleWinHome },
      { label: 'embedded private key header', content: sampleKeyHeader, leaked: sampleKeyHeader },
      {
        label: 'explicit 32-hex machine/boot identifier',
        content: sampleMachineHex,
        leaked: 'a'.repeat(32),
      },
      {
        label: 'explicit UUID machine/host/device identifier',
        content: sampleDeviceUuid,
        leaked: sampleUuidValue,
      },
      {
        label: 'forbidden private token digest',
        content: `const origin = "${syntheticPrivateToken}";`,
        leaked: syntheticPrivateToken,
      },
    ];
    for (const tc of positiveCases) {
      const found = findHygieneViolations('control[0]', tc.content, syntheticDenylist);
      expect(found.length, tc.label).toBeGreaterThan(0);
      expect(found.join('\n'), tc.label).toContain(tc.label);
      expect(found.join('\n'), tc.label).not.toContain(tc.leaked);
    }

    // Extension-independent, generated-excluded, symlink-safe collector controls (including root & intermediate links).
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-hygiene-ctrl-')));
    const outsideDir = join(tempRoot, 'outside');
    const outsideSub = join(outsideDir, 'sub');
    const scanDir = join(tempRoot, 'pack');
    const pycacheDir = join(scanDir, '__pycache__');
    const rootLinkParent = join(tempRoot, 'parent');
    mkdirSync(outsideDir);
    mkdirSync(outsideSub);
    mkdirSync(scanDir);
    mkdirSync(pycacheDir);
    mkdirSync(rootLinkParent);
    try {
      const outsideSecret = join(outsideDir, 'secret.txt');
      writeFileSync(outsideSecret, samplePosixHome, 'utf8');
      writeFileSync(join(outsideSub, 'nested.txt'), samplePosixHome, 'utf8');
      writeFileSync(join(scanDir, 'sample.feature'), `Feature: ${samplePosixHome}\n`, 'utf8');
      writeFileSync(join(scanDir, 'machine-marker'), sampleMachineHex, 'utf8');
      writeFileSync(
        join(scanDir, `${syntheticPrivateToken}.txt`),
        `const origin = "${syntheticPrivateToken}";\n`,
        'utf8',
      );
      writeFileSync(join(pycacheDir, 'ignored.pyc'), samplePosixHome, 'utf8');
      writeFileSync(join(scanDir, 'ignored.pyo'), samplePosixHome, 'utf8');
      symlinkSync(outsideSecret, join(scanDir, 'escape-link.txt'));
      symlinkSync(outsideDir, join(rootLinkParent, 'root-link'));
      symlinkSync(outsideDir, join(tempRoot, 'intermediate-link'));

      // Root symlink refused before enumeration.
      const rootLinked = collectDeliverableFiles(tempRoot, 'parent/root-link');
      expect(rootLinked.files).toEqual([]);
      expect(rootLinked.symlinks).toEqual(['parent/root-link']);

      // Intermediate parent symlink refused before enumeration.
      const intermediateLinked = collectDeliverableFiles(tempRoot, 'intermediate-link/sub');
      expect(intermediateLinked.files).toEqual([]);
      expect(intermediateLinked.symlinks).toEqual(['intermediate-link']);

      const collected = collectDeliverableFiles(tempRoot, 'pack');
      expect(collected.files.length).toBe(3);
      expect(collected.symlinks).toEqual(['pack/escape-link.txt']);
      const ctrlViolations = collected.files.flatMap((relPath, idx) => [
        ...findHygieneViolations(`ctrl[${idx}]:path`, relPath, syntheticDenylist),
        ...findHygieneViolations(
          `ctrl[${idx}]`,
          readFileSync(join(tempRoot, relPath), 'utf8'),
          syntheticDenylist,
        ),
      ]);
      expect(ctrlViolations.join('\n')).not.toContain(syntheticPrivateToken);
      expect(ctrlViolations).toEqual([
        'ctrl[0]: matched explicit 32-hex machine/boot identifier',
        'ctrl[1]: matched POSIX host home directory path',
        'ctrl[2]:path: matched forbidden private token digest',
        'ctrl[2]: matched forbidden private token digest',
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }

    // Default no-env policy must stay active in CI without relying on POSTBOX_HYGIENE_DENY_DIGESTS.
    const prevDenyEnv = process.env['POSTBOX_HYGIENE_DENY_DIGESTS'];
    let defaultDenylist: ReadonlySet<string>;
    try {
      delete process.env['POSTBOX_HYGIENE_DENY_DIGESTS'];
      defaultDenylist = loadPrivateTokenDigestDenylist();
    } finally {
      if (prevDenyEnv === undefined) {
        delete process.env['POSTBOX_HYGIENE_DENY_DIGESTS'];
      } else {
        process.env['POSTBOX_HYGIENE_DENY_DIGESTS'] = prevDenyEnv;
      }
    }
    expect(defaultDenylist.size).toBeGreaterThanOrEqual(1);
    expect(
      defaultDenylist.has('d4d8ca26c5176114cdb87e54deb0b363742a6cd0c5f3e80b55d899109320a563'),
    ).toBe(true);
    expect(findHygieneViolations('control[default]', cleanSample, defaultDenylist)).toEqual([]);

    // Real deliverable tree scan (all non-generated regular files, no extension allowlist, no symlinks).
    const activeDenylist = loadPrivateTokenDigestDenylist();
    const scannedFiles: string[] = [];
    const foundSymlinks: string[] = [];
    for (const rootDir of HYGIENE_SCAN_ROOTS) {
      const collected = collectDeliverableFiles(REPO_ROOT, rootDir);
      scannedFiles.push(...collected.files);
      foundSymlinks.push(...collected.symlinks);
    }
    scannedFiles.sort();
    expect(foundSymlinks).toEqual([]);
    expect(scannedFiles.length).toBeGreaterThanOrEqual(23);
    expect(scannedFiles).toContain('verification-packs/specguard/scripts/p2-specguard-driver.py');
    expect(scannedFiles).toContain('verification-packs/android/scripts/p4-android-driver.mjs');
    expect(scannedFiles).toContain('verification-packs/specguard/README.md');
    expect(scannedFiles).toContain('verification-packs/android/README.md');

    const violations: string[] = [];
    for (const [idx, relPath] of scannedFiles.entries()) {
      violations.push(...findHygieneViolations(`file[${idx}]:path`, relPath, activeDenylist));
      const raw = readFileSync(join(REPO_ROOT, relPath));
      if (raw.includes(0)) continue;
      violations.push(
        ...findHygieneViolations(`file[${idx}]`, raw.toString('utf8'), activeDenylist),
      );
    }

    expect(violations).toEqual([]);
  });
});
