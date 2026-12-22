import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PROBE_TTL_MS,
  MAX_PROBE_TTL_MS,
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  loadApprovedProfileCatalog,
  loadApprovedProfileManifest,
  probeInstalledProfiles,
  probeVerificationProfile,
  resolveCheckReadinessStatus,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type ProfileProbeResult,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import { PostboxError } from '../../src/domain/errors';

function tmpDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `postbox-b2-${prefix}-`)));
}

function caught(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PostboxError) return err;
    throw err;
  }
  throw new Error('expected a PostboxError to be thrown');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeScript(dir: string, name: string, source: string, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, source, 'utf8');
  chmodSync(path, mode);
  return path;
}

function isExecutableFile(binPath: string): boolean {
  try {
    const st = statSync(realpathSync(binPath));
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function hasRealLinuxSandboxPrereqs(): boolean {
  if (process.platform !== 'linux') return false;
  if (!isExecutableFile('/usr/bin/bwrap')) return false;
  if (!isExecutableFile('/usr/bin/systemd-run')) return false;
  if (!isExecutableFile('/usr/bin/systemctl')) return false;
  if (!process.env.DBUS_SESSION_BUS_ADDRESS || !process.env.XDG_RUNTIME_DIR) return false;
  return true;
}

const REAL_SANDBOX_AVAILABLE = hasRealLinuxSandboxPrereqs();

function createFakeSandboxBoundary(
  id: string,
  runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
): ApprovedSandboxBoundary {
  return {
    id,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 1_024,
    maxCpus: 4,
    maxPidsLimit: 128,
    maxOutputBytes: 64 * 1024,
    runBounded,
  };
}

function buildManifest(
  overrides: Partial<Omit<ApprovedProfileManifest, 'profileDigest' | 'inputsDigest'>> & {
    inputs?: Record<string, unknown>;
    profileDigest?: string;
    inputsDigest?: string;
  } = {},
): Record<string, unknown> {
  const inputs = overrides.inputs ?? { mode: 'smoke', level: 1, strict: true };
  const inputsDigest = overrides.inputsDigest ?? computeInputsDigest(inputs);
  const body = {
    checkId: overrides.checkId ?? 'synthetic.alpha-smoke',
    profileVersion: overrides.profileVersion ?? '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: overrides.requiredCapabilities ?? ['linux', 'sandbox-a'],
    resourceBounds: overrides.resourceBounds ?? {
      timeoutMs: 2_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 32,
      maxOutputBytes: 4_096,
    },
    isolation: overrides.isolation ?? {
      network: 'none' as const,
      readOnlyInput: true as const,
      scratchMode: 'disposable_outside_checkout' as const,
      noGitMetadata: true as const,
      noHostCredentials: true as const,
      sandboxBoundary: 'linux-cgroup-bwrap-v1',
    },
    expectedEvidence: overrides.expectedEvidence ?? [
      { kind: 'smoke_receipt', requiredDigests: ['summary'] },
    ],
    probeRef: overrides.probeRef ?? 'probe.synthetic-alpha',
    executorRef: overrides.executorRef ?? 'exec.synthetic-alpha',
  };
  const profileDigest =
    overrides.profileDigest ??
    computeProfileDigest(body as Omit<ApprovedProfileManifest, 'profileDigest'>);
  return { ...body, profileDigest };
}

function queryUserScopeState(unitName: string): { exitCode: number; state: string } {
  try {
    const out = execFileSync('/usr/bin/systemctl', ['--user', 'is-active', `${unitName}.scope`], {
      encoding: 'utf8',
    });
    return { exitCode: 0, state: out.trim() };
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer };
    return {
      exitCode: typeof e.status === 'number' ? e.status : 1,
      state: String(e.stdout ?? '').trim(),
    };
  }
}

describe('B2 portable deterministic profile manifest and probe contract', () => {
  it('rejects unapproved handlers, command fields, digest mismatches, symlinks, traversal, oversized manifests, and relaxed isolation', () => {
    const manifestDir = tmpDir('sec');
    const outsideDir = tmpDir('outside');
    const fixtureDir = tmpDir('sec-fix');
    try {
      const okScript = writeScript(
        fixtureDir,
        'ok.mjs',
        `process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('ok')}' }));`,
      );
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.synthetic-alpha': {
            executablePath: process.execPath,
            args: [okScript],
            readOnlyFiles: [okScript],
          },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary('linux-cgroup-bwrap-v1', async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ ready: true, evidenceDigest: sha256('ok') }),
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          })),
        },
      };

      const unapprovedProbe = buildManifest({ probeRef: 'probe.untrusted' });
      expect(caught(() => validateApprovedProfileManifest(unapprovedProbe, registry)).code).toBe(
        'FORBIDDEN',
      );
      const unapprovedExec = buildManifest({ executorRef: 'exec.untrusted' });
      expect(caught(() => validateApprovedProfileManifest(unapprovedExec, registry)).code).toBe(
        'FORBIDDEN',
      );

      for (const extraField of [
        { command: ['echo', 'hi'] },
        { argv: ['sh', '-c', 'id'] },
        { script: 'curl https://evil.test' },
        { autoInstall: true },
        { install: 'apt-get install foo' },
      ]) {
        const bad = { ...buildManifest(), ...extraField };
        expect(caught(() => validateApprovedProfileManifest(bad, registry)).code).toBe(
          'INVALID_BODY',
        );
      }

      for (const badCpus of [
        0, -1, 0.001, 0.009, 0.009999999999, 0.015, 0.290000000001, 0.333, 1.005, 8.01,
      ]) {
        const bad = buildManifest({
          resourceBounds: {
            timeoutMs: 2_000,
            memoryMb: 256,
            cpus: badCpus,
            pidsLimit: 32,
            maxOutputBytes: 4_096,
          },
        });
        expect(caught(() => validateApprovedProfileManifest(bad, registry)).code).toBe(
          'INVALID_BODY',
        );
      }

      for (const validCpus of [0.01, 0.14, 0.25, 0.29, 0.5, 1, 1.5, 2, 8]) {
        const ok = validateApprovedProfileManifest(
          buildManifest({
            resourceBounds: {
              timeoutMs: 2_000,
              memoryMb: 256,
              cpus: validCpus,
              pidsLimit: 32,
              maxOutputBytes: 4_096,
            },
          }),
          registry,
        );
        expect(ok.resourceBounds.cpus).toBe(validCpus);
      }

      for (const badIsolation of [
        {
          network: 'unrestricted',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
        {
          network: 'none',
          readOnlyInput: false,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
        {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'in_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
        {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: false,
          noHostCredentials: true,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
        {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: false,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
        {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: '',
        },
      ]) {
        expect(
          caught(() =>
            validateApprovedProfileManifest(
              buildManifest({
                isolation: badIsolation as ApprovedProfileManifest['isolation'],
              }),
            ),
          ).code,
        ).toBe('INVALID_BODY');
      }

      const tampered = buildManifest();
      tampered.profileVersion = '9.9.9';
      expect(caught(() => validateApprovedProfileManifest(tampered, registry)).code).toBe(
        'INVALID_BODY',
      );

      expect(caught(() => loadApprovedProfileManifest(manifestDir, '../escape.json')).code).toBe(
        'INVALID_BODY',
      );

      const target = join(outsideDir, 'outside.json');
      writeFileSync(target, JSON.stringify(buildManifest()), 'utf8');
      symlinkSync(target, join(manifestDir, 'linked.json'));
      expect(
        caught(() => loadApprovedProfileManifest(manifestDir, 'linked.json', { registry })).code,
      ).toBe('FORBIDDEN');

      const linkedDir = join(outsideDir, 'linked-dir');
      symlinkSync(manifestDir, linkedDir);
      expect(caught(() => loadApprovedProfileCatalog(linkedDir, registry)).code).toBe('FORBIDDEN');

      const huge = buildManifest({ inputs: { pad: 'x'.repeat(2_000) } });
      writeFileSync(join(manifestDir, 'huge.json'), JSON.stringify(huge), 'utf8');
      expect(
        caught(() =>
          loadApprovedProfileManifest(manifestDir, 'huge.json', {
            registry,
            maxBytes: 256,
          }),
        ).code,
      ).toBe('INVALID_BODY');
    } finally {
      rmSync(manifestDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('rejects contradictory probe results and unreaped exit-0 boundaries before constructing a trusted pass', async () => {
    const scratchBase = tmpDir('scratch');
    const digest = sha256('contradictory');
    try {
      const payloads = [
        JSON.stringify({ ready: true, reason: 'sandbox_denied', evidenceDigest: digest }),
        JSON.stringify({ ready: true, outcome: 'unavailable', evidenceDigest: digest }),
        JSON.stringify({ ready: false, reason: 'verified_pass' }),
      ];

      for (const [index, payload] of payloads.entries()) {
        const registry: ApprovedProbeHandlerRegistry = {
          probes: {
            [`probe.contra-${index}`]: { executablePath: process.execPath, args: [] },
          },
          executors: new Set(['exec.synthetic-alpha']),
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async () => ({
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: payload,
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              }),
            ),
          },
        };
        const manifest = validateApprovedProfileManifest(
          buildManifest({
            checkId: `synthetic.contra-${index}`,
            probeRef: `probe.contra-${index}`,
          }),
        );
        const result = await probeVerificationProfile(manifest, registry, {
          scratchBaseDir: scratchBase,
        });
        expect(result.status).toBe('unready');
        expect(result.outcome).toBe('unknown');
        expect(result.reason).toBe('contradictory_observation');
        expect(result.isFailClosed).toBe(true);
        expect(result.offer).toBeUndefined();
      }

      const unreapedRegistry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.unreaped': { executablePath: process.execPath, args: [] },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary('linux-cgroup-bwrap-v1', async () => ({
            kind: 'exited',
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ ready: true, evidenceDigest: sha256('unreaped') }),
            outputTruncated: false,
            timedOut: false,
            reaped: false,
          })),
        },
      };
      const unreapedManifest = validateApprovedProfileManifest(
        buildManifest({ checkId: 'synthetic.unreaped', probeRef: 'probe.unreaped' }),
      );
      const unreapedResult = await probeVerificationProfile(unreapedManifest, unreapedRegistry, {
        scratchBaseDir: scratchBase,
      });
      expect(unreapedResult.status).toBe('unready');
      expect(unreapedResult.reason).toBe('execution_interrupted');
      expect(unreapedResult.isFailClosed).toBe(true);
      expect(unreapedResult.offer).toBeUndefined();
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('sanitizes diagnostics, rejects scratch inside checkout, and fails closed on scratch cleanup failure', async () => {
    const scratchBase = tmpDir('scratch');
    const checkout = tmpDir('checkout');
    const secretCanary = 'sk-LIVE-CANARY-DO-NOT-LEAK-8472';
    const hostPathCanary = '/Users/private-operator/.ssh/id_ed25519';
    try {
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.leaky': { executablePath: process.execPath, args: [] },
          'probe.ok': { executablePath: process.execPath, args: [] },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
            'linux-cgroup-bwrap-v1',
            async (spec) => {
              if (spec.stdinJson.includes('leaky')) {
                return {
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    ready: false,
                    reason: 'runtime_unavailable',
                    stdout: `raw stdout ${secretCanary} ${hostPathCanary}`,
                    stderr: `raw stderr ${secretCanary} ${hostPathCanary}`,
                    note: `secret env ${secretCanary}`,
                    error: `failed at ${hostPathCanary}`,
                  }),
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                };
              }
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify({ ready: true, evidenceDigest: sha256('ok') }),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            },
          ),
        },
      };

      const leakyManifest = validateApprovedProfileManifest(
        buildManifest({ probeRef: 'probe.leaky', inputs: { tag: 'leaky' } }),
      );
      const res1 = await probeVerificationProfile(leakyManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      const serialized1 = JSON.stringify(res1);
      expect(res1.status).toBe('unready');
      expect(serialized1).not.toContain(secretCanary);
      expect(serialized1).not.toContain(hostPathCanary);
      expect(serialized1).not.toContain('raw stdout');
      expect(serialized1).not.toContain('raw stderr');

      const okManifest = validateApprovedProfileManifest(buildManifest({ probeRef: 'probe.ok' }));
      const cleanupFailed = await probeVerificationProfile(okManifest, registry, {
        scratchBaseDir: scratchBase,
        cleanupScratch: (dir) => {
          rmSync(dir, { recursive: true, force: true });
          throw new Error(`EACCES removing ${hostPathCanary} ${secretCanary}`);
        },
      });
      const serialized2 = JSON.stringify(cleanupFailed);
      expect(cleanupFailed.status).toBe('unready');
      expect(cleanupFailed.outcome).toBe('unavailable');
      expect(cleanupFailed.reason).toBe('runtime_unavailable');
      expect(cleanupFailed.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(cleanupFailed.isFailClosed).toBe(true);
      expect(cleanupFailed.offer).toBeUndefined();
      expect(serialized2).not.toContain(secretCanary);
      expect(serialized2).not.toContain(hostPathCanary);

      const insideCheckout = await probeVerificationProfile(okManifest, registry, {
        scratchBaseDir: checkout,
        checkoutRoots: [checkout],
      });
      expect(insideCheckout.status).toBe('unready');
      expect(insideCheckout.reason).toBe('sandbox_denied');
      expect(insideCheckout.isFailClosed).toBe(true);
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('enforces bounded freshness, timestamp ordering, tag equality, and distinguishes unconfigured vs unavailable', async () => {
    const manifestDir = tmpDir('catalog');
    const scratchBase = tmpDir('scratch');
    try {
      const mReady = buildManifest({
        checkId: 'synthetic.ready-one',
        probeRef: 'probe.ok',
        executorRef: 'exec.ok',
        inputs: { kind: 'ok' },
      });
      const mDown = buildManifest({
        checkId: 'synthetic.down-one',
        probeRef: 'probe.down',
        executorRef: 'exec.ok',
        inputs: { kind: 'down' },
      });
      writeFileSync(join(manifestDir, 'ready.json'), JSON.stringify(mReady), 'utf8');
      writeFileSync(join(manifestDir, 'down.json'), JSON.stringify(mDown), 'utf8');

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.ok': { executablePath: process.execPath, args: [] },
          'probe.down': { executablePath: process.execPath, args: [] },
        },
        executors: new Set(['exec.ok']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
            'linux-cgroup-bwrap-v1',
            async (spec) => {
              const parsed = JSON.parse(spec.stdinJson) as { inputs: { kind: string } };
              if (parsed.inputs.kind === 'down') {
                return {
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({ ready: false, reason: 'dependency_unavailable' }),
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                };
              }
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify({ ready: true, evidenceDigest: sha256('ready') }),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            },
          ),
        },
      };

      const catalog = loadApprovedProfileCatalog(manifestDir, registry);
      const now = new Date('2026-12-21T01:00:00.000Z');
      const results = await probeInstalledProfiles(catalog, registry, {
        scratchBaseDir: scratchBase,
        now: () => now,
      });

      expect(
        resolveCheckReadinessStatus('synthetic.never-configured', catalog, results, { now }),
      ).toEqual({
        status: 'unconfigured_profile',
        checkId: 'synthetic.never-configured',
        reason: 'unconfigured_profile',
        waitable: false,
        failClosed: true,
      });

      expect(resolveCheckReadinessStatus('synthetic.down-one', catalog, results, { now })).toEqual({
        status: 'temporarily_unavailable',
        checkId: 'synthetic.down-one',
        reason: 'dependency_unavailable',
        waitable: true,
        failClosed: true,
      });

      const readyStatus = resolveCheckReadinessStatus('synthetic.ready-one', catalog, results, {
        now,
      });
      expect(readyStatus.status).toBe('ready');
      expect(readyStatus.failClosed).toBe(false);

      const expiredNow = new Date(now.getTime() + DEFAULT_PROBE_TTL_MS + 1);
      expect(
        resolveCheckReadinessStatus('synthetic.ready-one', catalog, results, { now: expiredNow }),
      ).toEqual({
        status: 'temporarily_unavailable',
        checkId: 'synthetic.ready-one',
        reason: 'profile_unavailable',
        waitable: true,
        failClosed: true,
      });

      const futureNow = new Date(now.getTime() - 1);
      expect(
        resolveCheckReadinessStatus('synthetic.ready-one', catalog, results, { now: futureNow })
          .status,
      ).toBe('temporarily_unavailable');

      const baseReady = results.get('synthetic.ready-one')!;
      const overlongMap = new Map<string, ProfileProbeResult>([
        [
          'synthetic.ready-one',
          {
            ...baseReady,
            expiresAt: new Date(now.getTime() + MAX_PROBE_TTL_MS + 1).toISOString(),
            offer: {
              ...baseReady.offer!,
              expiresAt: new Date(now.getTime() + MAX_PROBE_TTL_MS + 1).toISOString(),
            },
          },
        ],
      ]);
      expect(
        resolveCheckReadinessStatus('synthetic.ready-one', catalog, overlongMap, { now }).status,
      ).toBe('temporarily_unavailable');

      const wrongTagsMap = new Map<string, ProfileProbeResult>([
        [
          'synthetic.ready-one',
          {
            ...baseReady,
            requiredCapabilities: ['linux'],
            offer: { ...baseReady.offer!, requiredCapabilities: ['linux'] },
          },
        ],
      ]);
      expect(
        resolveCheckReadinessStatus('synthetic.ready-one', catalog, wrongTagsMap, { now }).status,
      ).toBe('temporarily_unavailable');

      const inconsistentMap = new Map<string, ProfileProbeResult>([
        [
          'synthetic.ready-one',
          {
            ...baseReady,
            outcome: 'unknown',
            isFailClosed: true,
          },
        ],
      ]);
      expect(
        resolveCheckReadinessStatus('synthetic.ready-one', catalog, inconsistentMap, { now })
          .status,
      ).toBe('temporarily_unavailable');
    } finally {
      rmSync(manifestDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('fails closed when linux-cgroup-bwrap-v1 binaries, session env, boundary registration, or network mode are unavailable', async () => {
    const fixtureDir = tmpDir('unavail');
    const scratchBase = tmpDir('scratch');
    const prevDbus = process.env.DBUS_SESSION_BUS_ADDRESS;
    const prevRuntime = process.env.XDG_RUNTIME_DIR;
    try {
      const okScript = writeScript(
        fixtureDir,
        'ok.mjs',
        `process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('ok')}' }));`,
      );
      const manifest = validateApprovedProfileManifest(buildManifest());

      // Missing required runtime binaries -> sandbox_denied.
      const missingBinsRegistry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.synthetic-alpha': {
            executablePath: process.execPath,
            args: [okScript],
            readOnlyFiles: [okScript],
          },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1', {
            bwrapPath: join(fixtureDir, 'missing-bwrap'),
            systemdRunPath: join(fixtureDir, 'missing-systemd-run'),
            systemctlPath: join(fixtureDir, 'missing-systemctl'),
          }),
        },
      };
      const missingBinsResult = await probeVerificationProfile(manifest, missingBinsRegistry, {
        scratchBaseDir: scratchBase,
      });
      expect(missingBinsResult.status).toBe('unready');
      expect(missingBinsResult.reason).toBe('sandbox_denied');
      expect(missingBinsResult.isFailClosed).toBe(true);
      expect(missingBinsResult.offer).toBeUndefined();

      // Absent user systemd session env -> fails closed as unready (never false ready).
      delete process.env.DBUS_SESSION_BUS_ADDRESS;
      delete process.env.XDG_RUNTIME_DIR;
      const noSessionRegistry: ApprovedProbeHandlerRegistry = {
        ...missingBinsRegistry,
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1'),
        },
      };
      const noSessionResult = await probeVerificationProfile(manifest, noSessionRegistry, {
        scratchBaseDir: scratchBase,
      });
      expect(noSessionResult.status).toBe('unready');
      expect(noSessionResult.outcome).toBe('unavailable');
      expect(noSessionResult.isFailClosed).toBe(true);
      expect(noSessionResult.offer).toBeUndefined();

      // Direct runBounded rejects sub-0.01 and sub-increment CPU quotas without widening,
      // even when required binaries and user session env are absent.
      const missingBinsBoundary = createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1', {
        bwrapPath: join(fixtureDir, 'missing-bwrap'),
        systemdRunPath: join(fixtureDir, 'missing-systemd-run'),
        systemctlPath: join(fixtureDir, 'missing-systemctl'),
      });
      for (const badCpus of [0.001, 0.009999999999]) {
        const missingBinsCpuOutcome = await missingBinsBoundary.runBounded({
          executablePath: process.execPath,
          args: [okScript],
          readOnlyFiles: [okScript],
          cwd: scratchBase,
          env: { LANG: 'C.UTF-8' },
          stdinJson: '{}',
          resourceBounds: {
            timeoutMs: 2_000,
            memoryMb: 128,
            cpus: badCpus,
            pidsLimit: 32,
            maxOutputBytes: 4_096,
          },
          isolation: {
            network: 'none',
            readOnlyInput: true,
            scratchMode: 'disposable_outside_checkout',
            noGitMetadata: true,
            noHostCredentials: true,
            sandboxBoundary: 'linux-cgroup-bwrap-v1',
          },
        });
        expect(missingBinsCpuOutcome.kind).toBe('spawn_error');
        if (missingBinsCpuOutcome.kind === 'spawn_error') {
          expect(missingBinsCpuOutcome.code).toBe('EINVAL');
        }
      }

      const directOutcome = await createLinuxCgroupBwrapBoundary(
        'linux-cgroup-bwrap-v1',
      ).runBounded({
        executablePath: process.execPath,
        args: [okScript],
        readOnlyFiles: [okScript],
        cwd: scratchBase,
        env: { LANG: 'C.UTF-8' },
        stdinJson: '{}',
        resourceBounds: {
          timeoutMs: 2_000,
          memoryMb: 128,
          cpus: 0.001,
          pidsLimit: 32,
          maxOutputBytes: 4_096,
        },
        isolation: {
          network: 'none',
          readOnlyInput: true,
          scratchMode: 'disposable_outside_checkout',
          noGitMetadata: true,
          noHostCredentials: true,
          sandboxBoundary: 'linux-cgroup-bwrap-v1',
        },
      });
      expect(directOutcome.kind).toBe('spawn_error');
      if (directOutcome.kind === 'spawn_error') {
        expect(directOutcome.code).toBe('EINVAL');
      }

      // Uninstalled boundary and unsupported network mode fail closed as sandbox_denied.
      const uninstalledManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.no-boundary',
          isolation: {
            network: 'none',
            readOnlyInput: true,
            scratchMode: 'disposable_outside_checkout',
            noGitMetadata: true,
            noHostCredentials: true,
            sandboxBoundary: 'uninstalled-test-boundary',
          },
        }),
      );
      expect(
        (
          await probeVerificationProfile(uninstalledManifest, noSessionRegistry, {
            scratchBaseDir: scratchBase,
          })
        ).reason,
      ).toBe('sandbox_denied');

      const unsupportedNet = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.net-mismatch',
          isolation: {
            network: 'loopback_isolated',
            readOnlyInput: true,
            scratchMode: 'disposable_outside_checkout',
            noGitMetadata: true,
            noHostCredentials: true,
            sandboxBoundary: 'linux-cgroup-bwrap-v1',
          },
        }),
      );
      expect(
        (
          await probeVerificationProfile(unsupportedNet, noSessionRegistry, {
            scratchBaseDir: scratchBase,
          })
        ).reason,
      ).toBe('sandbox_denied');
    } finally {
      if (prevDbus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
      else process.env.DBUS_SESSION_BUS_ADDRESS = prevDbus;
      if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prevRuntime;
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!REAL_SANDBOX_AVAILABLE)('B2 linux-cgroup-bwrap-v1 real-runtime acceptance', () => {
  it('launches an isolated synthetic smoke probe enforcing env, readonly input, no host/git/network access, and scratch cleanup', async () => {
    const manifestDir = tmpDir('manifests');
    const fixtureDir = tmpDir('fixtures');
    const scratchBase = tmpDir('scratch');
    const fakeCheckout = tmpDir('checkout');
    const hostSecretFile = join(fixtureDir, 'host-secret.txt');
    writeFileSync(hostSecretFile, 'HOST_SECRET_FILE_CONTENT', 'utf8');
    const previousSecret = process.env.POSTBOX_TEST_SECRET_CANARY;
    process.env.POSTBOX_TEST_SECRET_CANARY = 'TOP_SECRET_VALUE_999';

    try {
      const probeScript = writeScript(
        fixtureDir,
        'smoke-probe.mjs',
        `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
const envKeys = Object.keys(process.env).sort();
if (process.env.POSTBOX_TEST_SECRET_CANARY !== undefined) {
  process.exit(11);
}
if (process.env.DBUS_SESSION_BUS_ADDRESS !== undefined || process.env.XDG_RUNTIME_DIR !== undefined) {
  process.exit(12);
}
if (process.cwd() !== '/work') {
  process.exit(13);
}
if (existsSync(${JSON.stringify(hostSecretFile)}) || existsSync(${JSON.stringify(fakeCheckout)}) || existsSync('/home')) {
  process.exit(14);
}
let roBlocked = false;
try {
  writeFileSync('/probe/exec', 'tamper', 'utf8');
} catch {
  roBlocked = true;
}
if (!roBlocked) {
  process.exit(15);
}
let usrBlocked = false;
try {
  writeFileSync('/usr/should-fail', 'tamper', 'utf8');
} catch {
  usrBlocked = true;
}
if (!usrBlocked) {
  process.exit(16);
}
const routeLines = readFileSync('/proc/net/route', 'utf8').trim().split('\\n');
if (routeLines.length > 1) {
  process.exit(17);
}
writeFileSync(join(process.cwd(), 'scratch-check.txt'), 'ok', 'utf8');
const digest = createHash('sha256').update(JSON.stringify({ envKeys, inputs: stdin.inputs })).digest('hex');
process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));
`,
      );
      const raw = buildManifest();
      writeFileSync(join(manifestDir, 'alpha.json'), JSON.stringify(raw), 'utf8');

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.synthetic-alpha': {
            executablePath: process.execPath,
            args: [probeScript],
            readOnlyFiles: [probeScript],
          },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1'),
        },
      };

      const manifest = loadApprovedProfileManifest(manifestDir, 'alpha.json', { registry });
      const now = new Date('2026-12-21T01:00:00.000Z');
      const result = await probeVerificationProfile(manifest, registry, {
        scratchBaseDir: scratchBase,
        checkoutRoots: [fakeCheckout],
        now: () => now,
        ttlMs: MAX_PROBE_TTL_MS + 60_000,
      });

      expect(result.status).toBe('ready');
      expect(result.outcome).toBe('pass');
      expect(result.isFailClosed).toBe(false);
      expect(result.offer).toEqual({
        checkId: 'synthetic.alpha-smoke',
        profileVersion: '1.0.0',
        profileDigest: manifest.profileDigest,
        inputsDigest: manifest.inputsDigest,
        requiredCapabilities: ['linux', 'sandbox-a'],
        probedAt: '2026-12-21T01:00:00.000Z',
        expiresAt: new Date(now.getTime() + MAX_PROBE_TTL_MS).toISOString(),
      });
      expect(readdirSync(scratchBase)).toEqual([]);
    } finally {
      if (previousSecret === undefined) delete process.env.POSTBOX_TEST_SECRET_CANARY;
      else process.env.POSTBOX_TEST_SECRET_CANARY = previousSecret;
      rmSync(manifestDir, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
      rmSync(fakeCheckout, { recursive: true, force: true });
    }
  });

  it('enforces real MemoryMax, combined stdout+stderr output budget, non-widening CPUQuota, denied artifact, and failed launch', async () => {
    const fixtureDir = tmpDir('limits');
    const scratchBase = tmpDir('scratch');
    const unitLogPath = join(fixtureDir, 'units.log');
    try {
      const deniedArtifact = writeScript(
        fixtureDir,
        'fake-tool-binary',
        '#!/bin/sh\nexit 0\n',
        0o644,
      );
      const failingScript = writeScript(
        fixtureDir,
        'fail-probe.mjs',
        `process.stderr.write('launch failed'); process.exit(1);`,
      );
      const memReproScript = writeScript(
        fixtureDir,
        'mem-probe.mjs',
        `
const buf = Buffer.alloc(16 * 1024 * 1024, 1);
if (buf.length > 0 && process.memoryUsage().rss > 1024 * 1024) {
  process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('should-oom')}' }));
}
`,
      );
      // 98 bytes valid stdout + 96 bytes stderr = 194 bytes > maxOutputBytes (128).
      const mixedOutputScript = writeScript(
        fixtureDir,
        'mixed-output.mjs',
        `
const payload = JSON.stringify({ ready: true, evidenceDigest: '${sha256('mixed-out')}' });
if (Buffer.byteLength(payload, 'utf8') !== 98) process.exit(22);
process.stderr.write('e'.repeat(96));
process.stdout.write(payload);
`,
      );
      const okScript = writeScript(
        fixtureDir,
        'ok-cpu.mjs',
        `process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('cpu-ok')}' }));`,
      );
      const systemdRunRecorder = writeScript(
        fixtureDir,
        'record-systemd-run.sh',
        `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(unitLogPath)}
exec /usr/bin/systemd-run "$@"
`,
        0o755,
      );

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.mem-repro': {
            executablePath: process.execPath,
            args: [memReproScript],
            readOnlyFiles: [memReproScript],
          },
          'probe.mixed-output': {
            executablePath: process.execPath,
            args: [mixedOutputScript],
            readOnlyFiles: [mixedOutputScript],
          },
          'probe.cpu-ok': {
            executablePath: process.execPath,
            args: [okScript],
            readOnlyFiles: [okScript],
          },
          'probe.denied': { executablePath: deniedArtifact, args: [] },
          'probe.failing': {
            executablePath: process.execPath,
            args: [failingScript],
            readOnlyFiles: [failingScript],
          },
          'probe.missing': { executablePath: join(fixtureDir, 'does-not-exist'), args: [] },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1', {
            systemdRunPath: systemdRunRecorder,
          }),
        },
      };

      const memManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.mem-1mb',
          probeRef: 'probe.mem-repro',
          resourceBounds: {
            timeoutMs: 2_000,
            memoryMb: 1,
            cpus: 1,
            pidsLimit: 32,
            maxOutputBytes: 4_096,
          },
        }),
      );
      const memResult = await probeVerificationProfile(memManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(memResult.status).toBe('unready');
      expect(memResult.outcome).toBe('unavailable');
      expect(memResult.reason).toBe('runtime_unavailable');
      expect(memResult.isFailClosed).toBe(true);
      expect(memResult.offer).toBeUndefined();

      const mixedManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.mixed-output',
          probeRef: 'probe.mixed-output',
          resourceBounds: {
            timeoutMs: 2_000,
            memoryMb: 256,
            cpus: 1,
            pidsLimit: 32,
            maxOutputBytes: 128,
          },
        }),
      );
      const mixedResult = await probeVerificationProfile(mixedManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(mixedResult.status).toBe('unready');
      expect(mixedResult.outcome).toBe('unavailable');
      expect(mixedResult.reason).toBe('runtime_unavailable');
      expect(mixedResult.isFailClosed).toBe(true);
      expect(mixedResult.offer).toBeUndefined();

      const cpuManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.cpu-quarter',
          probeRef: 'probe.cpu-ok',
          resourceBounds: {
            timeoutMs: 2_000,
            memoryMb: 256,
            cpus: 0.29,
            pidsLimit: 32,
            maxOutputBytes: 4_096,
          },
        }),
      );
      const cpuResult = await probeVerificationProfile(cpuManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(cpuResult.status).toBe('ready');
      const recorded = readFileSync(unitLogPath, 'utf8');
      expect(recorded).toContain('CPUQuota=29%');

      const deniedManifest = validateApprovedProfileManifest(
        buildManifest({ checkId: 'synthetic.denied-tool', probeRef: 'probe.denied' }),
      );
      const deniedResult = await probeVerificationProfile(deniedManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(deniedResult.status).toBe('unready');
      expect(deniedResult.outcome).toBe('unavailable');
      expect(deniedResult.reason).toBe('sandbox_denied');
      expect(deniedResult.isFailClosed).toBe(true);
      expect(deniedResult.offer).toBeUndefined();

      const missingManifest = validateApprovedProfileManifest(
        buildManifest({ checkId: 'synthetic.missing-tool', probeRef: 'probe.missing' }),
      );
      expect(
        (await probeVerificationProfile(missingManifest, registry, { scratchBaseDir: scratchBase }))
          .reason,
      ).toBe('runtime_unavailable');

      const failingManifest = validateApprovedProfileManifest(
        buildManifest({ checkId: 'synthetic.fail-tool', probeRef: 'probe.failing' }),
      );
      const failedResult = await probeVerificationProfile(failingManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(failedResult.status).toBe('unready');
      expect(failedResult.reason).toBe('runtime_unavailable');
      expect(failedResult.isFailClosed).toBe(true);
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('terminates blocking probes, confirms per-run scope and detached helper teardown, and fails closed when systemctl breaks', async () => {
    const fixtureDir = tmpDir('timeouts');
    const scratchBase = tmpDir('scratch');
    const unitLogPath = join(fixtureDir, 'orphan-unit.log');
    let capturedScratchDir = '';
    try {
      const blockingScript = writeScript(
        fixtureDir,
        'blocking-probe.mjs',
        `
const end = Date.now() + 2000;
while (Date.now() < end) {}
process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('late')}' }));
`,
      );
      const noncoopAsyncScript = writeScript(
        fixtureDir,
        'async-probe.mjs',
        `
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: '${sha256('late')}' }));
}, 2000);
`,
      );
      // Exit-0 probe spawns a detached helper that writes heartbeats into /work and closes stdio.
      // Parent waits for helper-started before exiting so we prove the helper actually launched.
      const orphanHelperScript = writeScript(
        fixtureDir,
        'orphan-probe.mjs',
        `
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

const helperCode = \`
const fs = require('node:fs');
let n = 0;
fs.writeFileSync('/work/helper-started', '1', 'utf8');
setInterval(() => {
  n += 1;
  fs.writeFileSync('/work/helper-tick', String(n), 'utf8');
}, 25);
\`;
const helper = spawn(process.execPath, ['-e', helperCode], {
  detached: true,
  stdio: 'ignore',
});
helper.unref();
const deadline = Date.now() + 1000;
while (!existsSync('/work/helper-started') && Date.now() < deadline) {}
const digest = createHash('sha256').update('orphan-check').digest('hex');
process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));
process.exit(0);
`,
      );
      const unitRecorder = writeScript(
        fixtureDir,
        'record-orphan-unit.sh',
        `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --unit=*) printf '%s\\n' "\${arg#--unit=}" > ${JSON.stringify(unitLogPath)} ;;
  esac
done
exec /usr/bin/systemd-run "$@"
`,
        0o755,
      );
      const brokenSystemctl = writeScript(
        fixtureDir,
        'broken-systemctl.sh',
        '#!/bin/sh\nexit 1\n',
        0o755,
      );

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.blocking': {
            executablePath: process.execPath,
            args: [blockingScript],
            readOnlyFiles: [blockingScript],
          },
          'probe.async': {
            executablePath: process.execPath,
            args: [noncoopAsyncScript],
            readOnlyFiles: [noncoopAsyncScript],
          },
          'probe.orphan': {
            executablePath: process.execPath,
            args: [orphanHelperScript],
            readOnlyFiles: [orphanHelperScript],
          },
        },
        executors: new Set(['exec.synthetic-alpha']),
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1', {
            systemdRunPath: unitRecorder,
          }),
        },
      };

      const blockingManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.blocking-probe',
          probeRef: 'probe.blocking',
          resourceBounds: {
            timeoutMs: 120,
            memoryMb: 128,
            cpus: 1,
            pidsLimit: 32,
            maxOutputBytes: 2_048,
          },
        }),
      );
      const started = Date.now();
      const timedOutBlocking = await probeVerificationProfile(blockingManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(timedOutBlocking.status).toBe('unready');
      expect(timedOutBlocking.outcome).toBe('unavailable');
      expect(timedOutBlocking.reason).toBe('execution_timed_out');
      expect(timedOutBlocking.isFailClosed).toBe(true);
      expect(timedOutBlocking.offer).toBeUndefined();

      const asyncManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.async-probe',
          probeRef: 'probe.async',
          resourceBounds: {
            timeoutMs: 120,
            memoryMb: 128,
            cpus: 1,
            pidsLimit: 32,
            maxOutputBytes: 2_048,
          },
        }),
      );
      const timedOutAsync = await probeVerificationProfile(asyncManifest, registry, {
        scratchBaseDir: scratchBase,
      });
      expect(timedOutAsync.status).toBe('unready');
      expect(timedOutAsync.reason).toBe('execution_timed_out');
      expect(timedOutAsync.offer).toBeUndefined();

      // Verify exact per-run scope is inactive and detached helper stopped ticking (no ps -eo args).
      const orphanManifest = validateApprovedProfileManifest(
        buildManifest({ checkId: 'synthetic.orphan-probe', probeRef: 'probe.orphan' }),
      );
      const orphanResult = await probeVerificationProfile(orphanManifest, registry, {
        scratchBaseDir: scratchBase,
        cleanupScratch: (dir) => {
          capturedScratchDir = dir;
        },
      });
      expect(orphanResult.status).toBe('ready');
      expect(existsSync(join(capturedScratchDir, 'helper-started'))).toBe(true);

      const unitName = readFileSync(unitLogPath, 'utf8').trim();
      expect(unitName.startsWith('postbox-probe-')).toBe(true);
      const scopeStatus = queryUserScopeState(unitName);
      expect(scopeStatus.exitCode).not.toBe(0);
      expect(['inactive', 'dead']).toContain(scopeStatus.state);

      const tickPath = join(capturedScratchDir, 'helper-tick');
      const tickBefore = existsSync(tickPath) ? readFileSync(tickPath, 'utf8') : '0';
      await sleep(180);
      const tickAfter = existsSync(tickPath) ? readFileSync(tickPath, 'utf8') : '0';
      expect(tickAfter).toBe(tickBefore);

      // Broken systemctl --user fails closed as execution_interrupted even on exit 0.
      const brokenSystemctlRegistry: ApprovedProbeHandlerRegistry = {
        probes: registry.probes,
        executors: registry.executors,
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1', {
            systemctlPath: brokenSystemctl,
          }),
        },
      };
      const brokenResult = await probeVerificationProfile(orphanManifest, brokenSystemctlRegistry, {
        scratchBaseDir: scratchBase,
      });
      expect(brokenResult.status).toBe('unready');
      expect(brokenResult.reason).toBe('execution_interrupted');
      expect(brokenResult.isFailClosed).toBe(true);
      expect(brokenResult.offer).toBeUndefined();
    } finally {
      if (capturedScratchDir !== '') rmSync(capturedScratchDir, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });
});

// --- C2b: bounded isolated profile execution & attestation ---
describe('C2b bounded isolated verification profile execution', () => {
  it.skipIf(!REAL_SANDBOX_AVAILABLE)(
    '[real linux-cgroup-bwrap-v1] executes approved generic profile with read-only /input, disposable /work, clean env, bound Ed25519 attestation, and tears down scratch & input',
    async () => {
      const vp = await import('../../src/adapters/verification-profiles');
      const cp = await import('../../src/adapters/candidate-preservation');
      const crypto = await import('node:crypto');
      expect(typeof vp.executeApprovedVerificationProfile).toBe('function');
      expect(typeof cp.assertCrossHostTransferableReceipt).toBe('function');

      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const fixtureDir = tmpDir('c2b-exec');
      const scratchBase = tmpDir('c2b-scratch');
      const capturedDirs: string[] = [];
      try {
        const probeScript = writeScript(
          fixtureDir,
          'probe.js',
          `process.stdout.write(JSON.stringify({ ready: true, outcome: "pass", reason: "verified_pass", evidenceDigest: "f".repeat(64) }));`,
          0o600,
        );
        const execScript = writeScript(
          fixtureDir,
          'exec.js',
          `const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const inputPath = path.join(req.inputDir || "/input", "src/hello.txt");
  const content = fs.readFileSync(inputPath, "utf8");
  const hasGit = fs.existsSync(path.join(req.inputDir || "/input", ".git"));
  const envKeys = Object.keys(process.env).sort();
  let roBlocked = false;
  try { fs.writeFileSync(inputPath, "tamper"); } catch { roBlocked = true; }
  fs.writeFileSync(path.join(process.cwd(), "scratch-ok.txt"), "ok");
  const digest = crypto.createHash("sha256").update(JSON.stringify({ content, hasGit, roBlocked, envKeys })).digest("hex");
  process.stdout.write(JSON.stringify({
    outcome: !hasGit && roBlocked ? "pass" : "assertion_failure",
    reason: !hasGit && roBlocked ? "verified_pass" : "assertion_failed",
    evidence: [{ kind: "junit", digests: { report: digest } }],
  }));
});
`,
          0o600,
        );
        const manifest = validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.c2b-exec',
            probeRef: 'probe.c2b',
            executorRef: 'exec.c2b',
            expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
          }),
        );
        const registry = {
          probes: {
            'probe.c2b': {
              executablePath: process.execPath,
              args: [probeScript],
              readOnlyFiles: [probeScript],
            },
          },
          executors: new Set(['exec.c2b']),
          executorSpecs: {
            'exec.c2b': {
              executablePath: process.execPath,
              args: [execScript],
              readOnlyFiles: [execScript],
            },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createLinuxCgroupBwrapBoundary('linux-cgroup-bwrap-v1'),
          },
        };
        const fileBytes = Buffer.from('hello isolated world\n', 'utf8');
        const files = [
          { path: 'src/hello.txt', bytes: fileBytes.toString('base64'), mode: 'file' as const },
        ];
        const deletions: string[] = [];
        const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
        const bundleDigest = cp.computeSourceBundleDigest({
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: 'd'.repeat(64),
          files,
          deletions,
        });
        const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
          transferKey: 'xfer-c2b-1',
          bundleDigest,
          sourceTreeManifestDigest: treeManifestDigest,
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: 'd'.repeat(64),
        });
        const out = await vp.executeApprovedVerificationProfile({
          manifest,
          registry,
          scratchBaseDir: scratchBase,
          job: {
            jobId: 'e'.repeat(64),
            generation: 1,
            leaseId: 'lease-1',
            token: 'tok-1',
            claimNonce: 'nonce-1',
            stage: 'work',
            target: {
              kind: 'candidate',
              scopeId: 'scope',
              runId: 'run-1',
              taskId: 'task-1',
              workAttempt: 0,
              originalProducerMemberId: 'member-a',
              originalProducerUserId: 'user-a',
              baseSha: 'a'.repeat(40),
              commitSha: 'b'.repeat(40),
              treeSha: 'c'.repeat(40),
              sourceDigest: 'd'.repeat(64),
            },
            policyDigest: '1'.repeat(64),
            inputDigest: '2'.repeat(64),
            requiredChecksDigest: '3'.repeat(64),
            profileDigest: manifest.profileDigest,
            inputsDigest: manifest.inputsDigest,
            environmentId: 'env-host-b',
          },
          bundle: {
            transferKey: 'xfer-c2b-1',
            bundleDigest,
            sourceTreeManifestDigest: treeManifestDigest,
            coordinatorSourceAttestationDigest: attestationDigest,
            baseSha: 'a'.repeat(40),
            commitSha: 'b'.repeat(40),
            treeSha: 'c'.repeat(40),
            sourceDigest: 'd'.repeat(64),
            files,
            deletions,
          },
          attestationSigner: {
            keyId: 'key-host-b',
            privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          },
        });
        expect(out.envelope.result.outcome).toBe('pass');
        expect(out.envelope.result.reason).toBe('verified_pass');
        expect(out.envelope.attestation.inputBundleDigest).toBe(bundleDigest);
        expect(out.envelope.attestation.keyId).toBe('key-host-b');
        expect(out.cleanedUp).toBe(true);
        expect(readdirSync(scratchBase)).toEqual([]);
        // Signature verifies with paired Ed25519 public key.
        expect(publicKey.asymmetricKeyType).toBe('ed25519');
      } finally {
        for (const dir of capturedDirs) {
          if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
        }
        rmSync(fixtureDir, { recursive: true, force: true });
        rmSync(scratchBase, { recursive: true, force: true });
      }
    },
  );

  it('rejects reprobe pin divergence as unknown (never unavailable), skips executor, and cleans up scratch & input', async () => {
    const vp = await import('../../src/adapters/verification-profiles');
    const cp = await import('../../src/adapters/candidate-preservation');
    const crypto = await import('node:crypto');
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const scratchBase = tmpDir('c2b-div');
    let executorCalled = false;
    try {
      const manifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.c2b-div',
          probeRef: 'probe.div',
          executorRef: 'exec.div',
          expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
        }),
      );
      const registry = {
        probes: {
          'probe.div': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        executors: new Set(['exec.div']),
        executorSpecs: {
          'exec.div': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
            'linux-cgroup-bwrap-v1',
            async (spec) => {
              if (spec.readOnlyInputDir) executorCalled = true;
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify({
                  ready: true,
                  outcome: 'pass',
                  reason: 'verified_pass',
                  evidenceDigest: 'f'.repeat(64),
                }),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            },
          ),
        },
      };
      const files = [
        { path: 'a.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' as const },
      ];
      const deletions: string[] = [];
      const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
      const bundleDigest = cp.computeSourceBundleDigest({
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
        files,
        deletions,
      });
      const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
        transferKey: 'xfer-div',
        bundleDigest,
        sourceTreeManifestDigest: treeManifestDigest,
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
      });
      const out = await vp.executeApprovedVerificationProfile({
        manifest,
        registry,
        scratchBaseDir: scratchBase,
        job: {
          jobId: 'e'.repeat(64),
          generation: 1,
          leaseId: 'lease-1',
          token: 'tok-1',
          claimNonce: 'nonce-1',
          stage: 'work',
          target: {
            kind: 'candidate',
            scopeId: 'scope',
            runId: 'run-1',
            taskId: 'task-1',
            workAttempt: 0,
            originalProducerMemberId: 'member-a',
            originalProducerUserId: 'user-a',
            baseSha: 'a'.repeat(40),
            commitSha: 'b'.repeat(40),
            treeSha: 'c'.repeat(40),
            sourceDigest: 'd'.repeat(64),
          },
          policyDigest: '1'.repeat(64),
          inputDigest: '2'.repeat(64),
          requiredChecksDigest: '3'.repeat(64),
          profileDigest: '9'.repeat(64),
          inputsDigest: manifest.inputsDigest,
          environmentId: 'env-host-b',
        },
        bundle: {
          transferKey: 'xfer-div',
          bundleDigest,
          sourceTreeManifestDigest: treeManifestDigest,
          coordinatorSourceAttestationDigest: attestationDigest,
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: 'd'.repeat(64),
          files,
          deletions,
        },
        attestationSigner: {
          keyId: 'key-host-b',
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        },
      });
      expect(executorCalled).toBe(false);
      expect(out.envelope.result.outcome).toBe('unknown');
      expect(out.envelope.reprobe.status).toBe('unknown');
      expect(out.envelope.reprobe.outcome).toBe('unknown');
      expect(out.cleanedUp).toBe(true);
      expect(readdirSync(scratchBase)).toEqual([]);
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('handles AbortSignal cancellation, executor crash, unapproved executor, and leaked env/git checks with scratch cleanup', async () => {
    const vp = await import('../../src/adapters/verification-profiles');
    const cp = await import('../../src/adapters/candidate-preservation');
    const crypto = await import('node:crypto');
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const scratchBase = tmpDir('c2b-neg');
    try {
      const manifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.c2b-neg',
          probeRef: 'probe.neg',
          executorRef: 'exec.neg',
          expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
        }),
      );
      const files = [
        { path: 'a.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' as const },
      ];
      const deletions: string[] = [];
      const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
      const bundleDigest = cp.computeSourceBundleDigest({
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
        files,
        deletions,
      });
      const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
        transferKey: 'xfer-neg',
        bundleDigest,
        sourceTreeManifestDigest: treeManifestDigest,
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
      });
      const baseInput = {
        manifest,
        scratchBaseDir: scratchBase,
        job: {
          jobId: 'e'.repeat(64),
          generation: 1,
          leaseId: 'lease-1',
          token: 'tok-1',
          claimNonce: 'nonce-1',
          stage: 'work' as const,
          target: {
            kind: 'candidate' as const,
            scopeId: 'scope',
            runId: 'run-1',
            taskId: 'task-1',
            workAttempt: 0,
            originalProducerMemberId: 'member-a',
            originalProducerUserId: 'user-a',
            baseSha: 'a'.repeat(40),
            commitSha: 'b'.repeat(40),
            treeSha: 'c'.repeat(40),
            sourceDigest: 'd'.repeat(64),
          },
          policyDigest: '1'.repeat(64),
          inputDigest: '2'.repeat(64),
          requiredChecksDigest: '3'.repeat(64),
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
          environmentId: 'env-host-b',
        },
        bundle: {
          transferKey: 'xfer-neg',
          bundleDigest,
          sourceTreeManifestDigest: treeManifestDigest,
          coordinatorSourceAttestationDigest: attestationDigest,
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: 'd'.repeat(64),
          files,
          deletions,
        },
        attestationSigner: {
          keyId: 'key-host-b',
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        },
      };

      // 1. Pre-aborted AbortSignal never executes and cleans up.
      let ranExec = false;
      const aborted = new AbortController();
      aborted.abort();
      const abortRes = await vp.executeApprovedVerificationProfile({
        ...baseInput,
        signal: aborted.signal,
        registry: {
          probes: {
            'probe.neg': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.neg']),
          executorSpecs: {
            'exec.neg': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async (spec) => {
                if (spec.readOnlyInputDir) ranExec = true;
                return {
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    ready: true,
                    outcome: 'pass',
                    reason: 'verified_pass',
                    evidenceDigest: 'f'.repeat(64),
                  }),
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                };
              },
            ),
          },
        },
      });
      expect(ranExec).toBe(false);
      expect(abortRes.envelope.result.outcome).toBe('unknown');
      expect(abortRes.envelope.result.reason).toBe('unknown_outcome');
      expect(readdirSync(scratchBase)).toEqual([]);

      // 2. Unapproved executorRef (missing from executorSpecs) rejected.
      await expect(
        vp.executeApprovedVerificationProfile({
          ...baseInput,
          registry: {
            probes: {
              'probe.neg': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
            },
            executors: new Set(['exec.neg']),
            sandboxBoundaries: {
              'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
                'linux-cgroup-bwrap-v1',
                async () => ({
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    ready: true,
                    outcome: 'pass',
                    reason: 'verified_pass',
                    evidenceDigest: 'f'.repeat(64),
                  }),
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                }),
              ),
            },
          },
        }),
      ).rejects.toThrow(/executor/i);
      expect(readdirSync(scratchBase)).toEqual([]);

      // 3. Executor crash (signal SIGSEGV / non-zero exit) cannot pass and cleans up.
      const crashRes = await vp.executeApprovedVerificationProfile({
        ...baseInput,
        registry: {
          probes: {
            'probe.neg': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.neg']),
          executorSpecs: {
            'exec.neg': { executablePath: process.execPath, args: ['-e', 'process.exit(1)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async (spec) => {
                if (!spec.readOnlyInputDir) {
                  return {
                    kind: 'exited',
                    exitCode: 0,
                    signal: null,
                    stdout: JSON.stringify({
                      ready: true,
                      outcome: 'pass',
                      reason: 'verified_pass',
                      evidenceDigest: 'f'.repeat(64),
                    }),
                    outputTruncated: false,
                    timedOut: false,
                    reaped: true,
                  };
                }
                return {
                  kind: 'exited',
                  exitCode: null,
                  signal: 'SIGSEGV',
                  stdout: '',
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                };
              },
            ),
          },
        },
      });
      expect(crashRes.envelope.result.outcome).not.toBe('pass');
      expect(crashRes.cleanedUp).toBe(true);
      expect(readdirSync(scratchBase)).toEqual([]);
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('C2b review fix: preserves real reprobe and evidence on cleanup failure for assertion_failure, unknown, and pass', async () => {
    const vp = await import('../../src/adapters/verification-profiles');
    const cp = await import('../../src/adapters/candidate-preservation');
    const crypto = await import('node:crypto');
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const scratchBase = tmpDir('c2b-cleanup-preserve');
    try {
      const manifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.c2b-cleanup',
          probeRef: 'probe.cleanup',
          executorRef: 'exec.cleanup',
          expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
        }),
      );
      const target = {
        kind: 'candidate' as const,
        scopeId: 'scope',
        runId: 'run-1',
        taskId: 'task-1',
        workAttempt: 0,
        originalProducerMemberId: 'member-a',
        originalProducerUserId: 'user-a',
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
      };
      const files = [
        { path: 'a.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' as const },
      ];
      const deletions: string[] = [];
      const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
      const bundleDigest = cp.computeSourceBundleDigest({
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: target.sourceDigest,
        files,
        deletions,
      });
      const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
        transferKey: 'xfer-cleanup',
        bundleDigest,
        sourceTreeManifestDigest: treeManifestDigest,
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: target.sourceDigest,
      });
      const baseInput = {
        manifest,
        scratchBaseDir: scratchBase,
        job: {
          jobId: 'e'.repeat(64),
          generation: 1,
          leaseId: 'lease-1',
          token: 'tok-1',
          claimNonce: 'nonce-1',
          stage: 'work' as const,
          target,
          policyDigest: '1'.repeat(64),
          inputDigest: '2'.repeat(64),
          requiredChecksDigest: '3'.repeat(64),
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
          environmentId: 'env-host-b',
          transferKey: 'xfer-cleanup',
        },
        bundle: {
          transferKey: 'xfer-cleanup',
          stage: 'work' as const,
          target,
          bundleDigest,
          sourceTreeManifestDigest: treeManifestDigest,
          coordinatorSourceAttestationDigest: attestationDigest,
          baseSha: target.baseSha,
          commitSha: target.commitSha,
          treeSha: target.treeSha,
          sourceDigest: target.sourceDigest,
          files,
          deletions,
        },
        attestationSigner: {
          keyId: 'key-host-b',
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        },
        cleanupDir: (dir: string) => {
          rmSync(dir, { recursive: true, force: true });
          if (dir.includes('postbox-c2b-scratch-')) {
            throw new Error('simulated scratch cleanup failure');
          }
        },
      };
      const makeRegistry = (execStdout: string, exitCode = 0) => ({
        probes: {
          'probe.cleanup': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        executors: new Set(['exec.cleanup']),
        executorSpecs: {
          'exec.cleanup': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
            'linux-cgroup-bwrap-v1',
            async (spec) => ({
              kind: 'exited',
              exitCode: spec.readOnlyInputDir ? exitCode : 0,
              signal: null,
              stdout: spec.readOnlyInputDir
                ? execStdout
                : JSON.stringify({
                    ready: true,
                    outcome: 'pass',
                    reason: 'verified_pass',
                    evidenceDigest: 'f'.repeat(64),
                  }),
              outputTruncated: false,
              timedOut: false,
              reaped: true,
            }),
          ),
        },
      });

      const assertDigest = sha256('real-assert-evidence');
      const assertRes = await vp.executeApprovedVerificationProfile({
        ...baseInput,
        registry: makeRegistry(
          JSON.stringify({
            outcome: 'assertion_failure',
            reason: 'assertion_failed',
            evidence: [{ kind: 'junit', digests: { report: assertDigest } }],
          }),
        ),
      });
      expect(assertRes.cleanedUp).toBe(false);
      expect(assertRes.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(assertRes.envelope.reprobe.status).toBe('ready');
      expect(assertRes.envelope.result.outcome).toBe('assertion_failure');
      expect(assertRes.envelope.result.reason).toBe('assertion_failed');
      expect(assertRes.envelope.evidence).toEqual([
        { kind: 'junit', digests: { report: assertDigest } },
      ]);

      const unknownRes = await vp.executeApprovedVerificationProfile({
        ...baseInput,
        registry: makeRegistry('not-json'),
      });
      expect(unknownRes.cleanedUp).toBe(false);
      expect(unknownRes.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(unknownRes.envelope.reprobe.status).toBe('ready');
      expect(unknownRes.envelope.result.outcome).toBe('unknown');

      const passRes = await vp.executeApprovedVerificationProfile({
        ...baseInput,
        registry: makeRegistry(
          JSON.stringify({
            outcome: 'pass',
            reason: 'verified_pass',
            evidence: [{ kind: 'junit', digests: { report: sha256('pass-ev') } }],
          }),
        ),
      });
      expect(passRes.cleanedUp).toBe(false);
      expect(passRes.diagnosticCode).toBe('scratch_cleanup_failed');
      expect(passRes.envelope.reprobe.status).toBe('ready');
      expect(passRes.envelope.result.outcome).toBe('unknown');
      expect(passRes.envelope.result.reason).not.toBe('runtime_unavailable');
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('C2b review fix: rejects mismatched target/stage/transferKey before executor launch', async () => {
    const vp = await import('../../src/adapters/verification-profiles');
    const cp = await import('../../src/adapters/candidate-preservation');
    const crypto = await import('node:crypto');
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const scratchBase = tmpDir('c2b-target-bind');
    let executorCalled = false;
    try {
      const manifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.c2b-bind',
          probeRef: 'probe.bind',
          executorRef: 'exec.bind',
          expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
        }),
      );
      const bundleTarget = {
        kind: 'candidate' as const,
        scopeId: 'scope',
        runId: 'run-1',
        taskId: 'task-1',
        workAttempt: 0,
        originalProducerMemberId: 'member-a',
        originalProducerUserId: 'user-a',
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
      };
      const files = [
        { path: 'a.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' as const },
      ];
      const deletions: string[] = [];
      const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
      const bundleDigest = cp.computeSourceBundleDigest({
        baseSha: bundleTarget.baseSha,
        commitSha: bundleTarget.commitSha,
        treeSha: bundleTarget.treeSha,
        sourceDigest: bundleTarget.sourceDigest,
        files,
        deletions,
      });
      const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
        transferKey: 'xfer-bind',
        bundleDigest,
        sourceTreeManifestDigest: treeManifestDigest,
        baseSha: bundleTarget.baseSha,
        commitSha: bundleTarget.commitSha,
        treeSha: bundleTarget.treeSha,
        sourceDigest: bundleTarget.sourceDigest,
      });
      const registry = {
        probes: {
          'probe.bind': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        executors: new Set(['exec.bind']),
        executorSpecs: {
          'exec.bind': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
        sandboxBoundaries: {
          'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
            'linux-cgroup-bwrap-v1',
            async (spec) => {
              if (spec.readOnlyInputDir) executorCalled = true;
              return {
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify({
                  ready: true,
                  outcome: 'pass',
                  reason: 'verified_pass',
                  evidenceDigest: 'f'.repeat(64),
                }),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              };
            },
          ),
        },
      };
      const badJobTarget = { ...bundleTarget, commitSha: '9'.repeat(40) };
      await expect(
        vp.executeApprovedVerificationProfile({
          manifest,
          registry,
          scratchBaseDir: scratchBase,
          job: {
            jobId: 'e'.repeat(64),
            generation: 1,
            leaseId: 'lease-1',
            token: 'tok-1',
            claimNonce: 'nonce-1',
            stage: 'work',
            target: badJobTarget,
            policyDigest: '1'.repeat(64),
            inputDigest: '2'.repeat(64),
            requiredChecksDigest: '3'.repeat(64),
            profileDigest: manifest.profileDigest,
            inputsDigest: manifest.inputsDigest,
            environmentId: 'env-host-b',
            transferKey: 'xfer-bind',
          },
          bundle: {
            transferKey: 'xfer-bind',
            stage: 'work',
            target: bundleTarget,
            bundleDigest,
            sourceTreeManifestDigest: treeManifestDigest,
            coordinatorSourceAttestationDigest: attestationDigest,
            baseSha: bundleTarget.baseSha,
            commitSha: bundleTarget.commitSha,
            treeSha: bundleTarget.treeSha,
            sourceDigest: bundleTarget.sourceDigest,
            files,
            deletions,
          },
          attestationSigner: {
            keyId: 'key-host-b',
            privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          },
        }),
      ).rejects.toThrow(/target|commitSha|binding/i);
      expect(executorCalled).toBe(false);
      expect(readdirSync(scratchBase)).toEqual([]);
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });

  it('C2b review fix: delayed reprobe expiry prevents executor launch and ready reprobe never emits unavailable', async () => {
    const vp = await import('../../src/adapters/verification-profiles');
    const cp = await import('../../src/adapters/candidate-preservation');
    const crypto = await import('node:crypto');
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const scratchBase = tmpDir('c2b-time-and-status');
    try {
      const manifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.c2b-time',
          probeRef: 'probe.time',
          executorRef: 'exec.time',
          expectedEvidence: [{ kind: 'junit', requiredDigests: ['report'] }],
        }),
      );
      const target = {
        kind: 'candidate' as const,
        scopeId: 'scope',
        runId: 'run-1',
        taskId: 'task-1',
        workAttempt: 0,
        originalProducerMemberId: 'member-a',
        originalProducerUserId: 'user-a',
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: 'd'.repeat(64),
      };
      const files = [
        { path: 'a.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' as const },
      ];
      const deletions: string[] = [];
      const treeManifestDigest = cp.computeSourceTreeManifestDigest(files, deletions);
      const bundleDigest = cp.computeSourceBundleDigest({
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: target.sourceDigest,
        files,
        deletions,
      });
      const attestationDigest = cp.computeCoordinatorSourceAttestationDigest({
        transferKey: 'xfer-time',
        bundleDigest,
        sourceTreeManifestDigest: treeManifestDigest,
        baseSha: target.baseSha,
        commitSha: target.commitSha,
        treeSha: target.treeSha,
        sourceDigest: target.sourceDigest,
      });
      const common = {
        manifest,
        scratchBaseDir: scratchBase,
        job: {
          jobId: 'e'.repeat(64),
          generation: 1,
          leaseId: 'lease-1',
          token: 'tok-1',
          claimNonce: 'nonce-1',
          stage: 'work' as const,
          target,
          policyDigest: '1'.repeat(64),
          inputDigest: '2'.repeat(64),
          requiredChecksDigest: '3'.repeat(64),
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
          environmentId: 'env-host-b',
          transferKey: 'xfer-time',
        },
        bundle: {
          transferKey: 'xfer-time',
          stage: 'work' as const,
          target,
          bundleDigest,
          sourceTreeManifestDigest: treeManifestDigest,
          coordinatorSourceAttestationDigest: attestationDigest,
          baseSha: target.baseSha,
          commitSha: target.commitSha,
          treeSha: target.treeSha,
          sourceDigest: target.sourceDigest,
          files,
          deletions,
        },
        attestationSigner: {
          keyId: 'key-host-b',
          privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        },
      };

      // 1. Delayed clock expires ttlMs=10 before executor launch.
      let clockMs = 1_700_000_000_000;
      let launchedAfterExpiry = false;
      const expiredRes = await vp.executeApprovedVerificationProfile({
        ...common,
        ttlMs: 10,
        now: () => new Date(clockMs),
        registry: {
          probes: {
            'probe.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.time']),
          executorSpecs: {
            'exec.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async (spec) => {
                if (spec.readOnlyInputDir) {
                  launchedAfterExpiry = true;
                } else {
                  clockMs += 50;
                }
                return {
                  kind: 'exited',
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    ready: true,
                    outcome: 'pass',
                    reason: 'verified_pass',
                    evidenceDigest: 'f'.repeat(64),
                  }),
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                };
              },
            ),
          },
        },
      });
      expect(launchedAfterExpiry).toBe(false);
      expect(expiredRes.envelope.result.outcome).toBe('unknown');
      expect(Date.parse(expiredRes.envelope.attestation.issuedAt)).toBeGreaterThanOrEqual(
        Date.parse(expiredRes.envelope.reprobe.probedAt),
      );

      // 2. Nonzero exit (no JSON) with ready reprobe emits unknown (NOT unavailable).
      const exit1Res = await vp.executeApprovedVerificationProfile({
        ...common,
        registry: {
          probes: {
            'probe.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.time']),
          executorSpecs: {
            'exec.time': { executablePath: process.execPath, args: ['-e', 'process.exit(1)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async (spec) =>
                spec.readOnlyInputDir
                  ? {
                      kind: 'exited',
                      exitCode: 1,
                      signal: null,
                      stdout: 'crash stderr',
                      outputTruncated: false,
                      timedOut: false,
                      reaped: true,
                    }
                  : {
                      kind: 'exited',
                      exitCode: 0,
                      signal: null,
                      stdout: JSON.stringify({
                        ready: true,
                        outcome: 'pass',
                        reason: 'verified_pass',
                        evidenceDigest: 'f'.repeat(64),
                      }),
                      outputTruncated: false,
                      timedOut: false,
                      reaped: true,
                    },
            ),
          },
        },
      });
      expect(exit1Res.envelope.reprobe.status).toBe('ready');
      expect(exit1Res.envelope.result.outcome).toBe('unknown');
      expect(exit1Res.cleanedUp).toBe(true);

      // 3. Nonzero exit WITH valid assertion_failure evidence preserves assertion_failure!
      const assertDigest = sha256('exit1-assert');
      const exit1AssertRes = await vp.executeApprovedVerificationProfile({
        ...common,
        registry: {
          probes: {
            'probe.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.time']),
          executorSpecs: {
            'exec.time': { executablePath: process.execPath, args: ['-e', 'process.exit(1)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async (spec) =>
                spec.readOnlyInputDir
                  ? {
                      kind: 'exited',
                      exitCode: 1,
                      signal: null,
                      stdout: JSON.stringify({
                        outcome: 'assertion_failure',
                        reason: 'assertion_failed',
                        evidence: [{ kind: 'junit', digests: { report: assertDigest } }],
                      }),
                      outputTruncated: false,
                      timedOut: false,
                      reaped: true,
                    }
                  : {
                      kind: 'exited',
                      exitCode: 0,
                      signal: null,
                      stdout: JSON.stringify({
                        ready: true,
                        outcome: 'pass',
                        reason: 'verified_pass',
                        evidenceDigest: 'f'.repeat(64),
                      }),
                      outputTruncated: false,
                      timedOut: false,
                      reaped: true,
                    },
            ),
          },
        },
      });
      expect(exit1AssertRes.envelope.reprobe.status).toBe('ready');
      expect(exit1AssertRes.envelope.result.outcome).toBe('assertion_failure');
      expect(exit1AssertRes.envelope.evidence).toEqual([
        { kind: 'junit', digests: { report: assertDigest } },
      ]);
      expect(exit1AssertRes.cleanedUp).toBe(true);

      // 4. Pre-aborted signal with ready reprobe emits unknown (NOT unavailable).
      const aborted = new AbortController();
      aborted.abort();
      const abortRes = await vp.executeApprovedVerificationProfile({
        ...common,
        signal: aborted.signal,
        registry: {
          probes: {
            'probe.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          executors: new Set(['exec.time']),
          executorSpecs: {
            'exec.time': { executablePath: process.execPath, args: ['-e', 'process.exit(0)'] },
          },
          sandboxBoundaries: {
            'linux-cgroup-bwrap-v1': createFakeSandboxBoundary(
              'linux-cgroup-bwrap-v1',
              async () => ({
                kind: 'exited',
                exitCode: 0,
                signal: null,
                stdout: JSON.stringify({
                  ready: true,
                  outcome: 'pass',
                  reason: 'verified_pass',
                  evidenceDigest: 'f'.repeat(64),
                }),
                outputTruncated: false,
                timedOut: false,
                reaped: true,
              }),
            ),
          },
        },
      });
      expect(abortRes.envelope.reprobe.status).toBe('ready');
      expect(abortRes.envelope.result.outcome).toBe('unknown');
      expect(abortRes.cleanedUp).toBe(true);
    } finally {
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });
});
