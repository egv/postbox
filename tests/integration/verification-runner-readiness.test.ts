import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import {
  SharedRunner,
  type RunnerVerificationReadinessOptions,
} from '../../src/adapters/shared-runner';
import { coordinatorProxy, runnerGate, runnerHarness } from '../helpers/shared-026.runner';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scopeInput, tenant, tokens } from '../helpers/shared-026';

const SANDBOX_ID = 'linux-cgroup-bwrap-v1';

interface RecordedRequest {
  path: string;
  body: Record<string, unknown>;
}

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
  } = {},
): Record<string, unknown> {
  const inputs = overrides.inputs ?? { mode: 'smoke', level: 1, strict: true };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId: overrides.checkId ?? 'synthetic.alpha-probe',
    profileVersion: overrides.profileVersion ?? '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: overrides.requiredCapabilities ?? ['typescript'],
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
      sandboxBoundary: SANDBOX_ID,
    },
    expectedEvidence: overrides.expectedEvidence ?? [
      { kind: 'smoke_receipt', requiredDigests: ['summary'] },
    ],
    probeRef: overrides.probeRef ?? 'probe.synthetic-alpha',
    executorRef: overrides.executorRef ?? 'exec.synthetic-alpha',
  };
  const profileDigest = computeProfileDigest(
    body as Omit<ApprovedProfileManifest, 'profileDigest'>,
  );
  return { ...body, profileDigest };
}

function pinForManifest(manifest: ApprovedProfileManifest): Record<string, unknown> {
  return {
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    ...(manifest.requiredCapabilities.length > 0
      ? { requiredCapabilities: [...manifest.requiredCapabilities] }
      : {}),
  };
}

function okOutcome(evidenceSeed = 'ready'): SandboxLaunchOutcome {
  return {
    kind: 'exited',
    exitCode: 0,
    signal: null,
    stdout: JSON.stringify({
      ready: true,
      outcome: 'pass',
      reason: 'verified_pass',
      evidenceDigest: computeInputsDigest({ seed: evidenceSeed }),
    }),
    timedOut: false,
    outputTruncated: false,
    reaped: true,
  };
}

function failOutcome(stdout = ''): SandboxLaunchOutcome {
  return {
    kind: 'exited',
    exitCode: 1,
    signal: null,
    stdout,
    timedOut: false,
    outputTruncated: false,
    reaped: true,
  };
}

function timeoutOutcome(): SandboxLaunchOutcome {
  return {
    kind: 'exited',
    exitCode: null,
    signal: 'SIGKILL',
    stdout: '',
    timedOut: true,
    outputTruncated: false,
    reaped: true,
  };
}

function deniedOutcome(): SandboxLaunchOutcome {
  return {
    kind: 'spawn_error',
    code: 'EACCES',
    reaped: true,
  };
}

async function installVerificationPolicy(
  h: Awaited<ReturnType<typeof runnerHarness>>,
  manifests: ApprovedProfileManifest[],
) {
  const scope = h.store.getSharedScope(tenant, 'scope');
  if (!scope) throw new Error('expected initialized scope');
  const checks: Record<string, Record<string, unknown>> = {};
  for (const manifest of manifests) {
    checks[manifest.checkId] = pinForManifest(manifest);
  }
  const updated = await h.request('scope_put', {
    ...scopeInput('policy-update'),
    expectedRevision: scope.revision,
    verificationPolicy: {
      policyVersion: 'policy-v1',
      checks,
      rules: [],
    },
  });
  if (updated.status !== 200) {
    throw new Error('failed to update scope verificationPolicy: ' + JSON.stringify(updated.body));
  }
}

async function useLongLivedProvider(h: Awaited<ReturnType<typeof runnerHarness>>) {
  const longProvider = join(h.root, 'long-provider.mjs');
  await writeFile(
    longProvider,
    `import { writeFile } from 'node:fs/promises';
let input = '';
for await (const part of process.stdin) input += part;
const context = JSON.parse(input);
await writeFile(process.argv[2], JSON.stringify({ context, pid: process.pid }));
setInterval(() => {}, 60_000);
`,
  );
  h.config.profiles[0]!.args = [longProvider, h.report, h.resultFile];
}

describe('B3b SharedRunner bounded verification readiness', () => {
  for (const kind of ['memory', 'sqlite'] as const) {
    it(`${kind}: registration probes eligible manifests and advertises only ready intersection`, async () => {
      const h = await runnerHarness(kind);
      const requests: RecordedRequest[] = [];
      const proxy = await coordinatorProxy(h, async (path, body) => {
        if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
          requests.push({ path, body });
        }
        return false;
      });
      const probeCalls: string[] = [];
      const executorCalls: string[] = [];

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.ready': { executablePath: '/usr/bin/env', args: ['probe-ready'] },
          'probe.tagless': { executablePath: '/usr/bin/env', args: ['probe-tagless'] },
          'probe.unready': { executablePath: '/usr/bin/env', args: ['probe-unready'] },
          'probe.gpu': { executablePath: '/usr/bin/env', args: ['probe-gpu'] },
          'probe.qa': { executablePath: '/usr/bin/env', args: ['probe-qa'] },
        },
        executors: new Set(['exec.ready', 'exec.tagless', 'exec.unready', 'exec.gpu', 'exec.qa']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            const label = spec.args[0] ?? 'unknown';
            if (label.startsWith('exec.')) executorCalls.push(label);
            probeCalls.push(label);
            if (label === 'probe-ready') return okOutcome('ready-1');
            if (label === 'probe-tagless') return okOutcome('tagless-1');
            if (label === 'probe-unready') return failOutcome('unavailable');
            return okOutcome(label);
          }),
        },
      };

      const readyManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.ready',
          profileVersion: '1.0.0',
          requiredCapabilities: ['typescript'],
          probeRef: 'probe.ready',
          executorRef: 'exec.ready',
        }),
        registry,
      );
      const taglessManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.tagless',
          profileVersion: '1.0.0',
          requiredCapabilities: [],
          probeRef: 'probe.tagless',
          executorRef: 'exec.tagless',
        }),
        registry,
      );
      const unreadyManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.unready',
          profileVersion: '1.0.0',
          requiredCapabilities: ['typescript'],
          probeRef: 'probe.unready',
          executorRef: 'exec.unready',
        }),
        registry,
      );
      const gpuManifest = validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.gpu',
          profileVersion: '1.0.0',
          requiredCapabilities: ['gpu'],
          probeRef: 'probe.gpu',
          executorRef: 'exec.gpu',
        }),
        registry,
      );
      const qaManifest = buildManifest({
        checkId: 'synthetic.qa',
        profileVersion: '1.0.0',
        requiredCapabilities: ['qa'],
        probeRef: 'probe.qa',
        executorRef: 'exec.qa',
      }) as unknown as ApprovedProfileManifest;

      await installVerificationPolicy(h, [
        readyManifest,
        taglessManifest,
        unreadyManifest,
        gpuManifest,
      ]);

      const catalog = new Map<string, ApprovedProfileManifest>([
        [readyManifest.checkId, readyManifest],
        [taglessManifest.checkId, taglessManifest],
        [unreadyManifest.checkId, unreadyManifest],
        [gpuManifest.checkId, gpuManifest],
        [qaManifest.checkId, qaManifest],
      ]);

      const verificationReadiness: RunnerVerificationReadinessOptions = {
        catalog,
        registry,
        ttlMs: 60_000,
      };
      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        { now: () => h.clock.now().getTime(), verificationReadiness },
      );

      try {
        h.clock.advanceMs(1_000);
        await runner.step();
        await runner.settle();

        const registerReq = requests.find((r) => r.path === '/v1/shared/hosts/register');
        expect(registerReq).toBeDefined();
        const sentOffers = registerReq!.body.readiness as Array<Record<string, unknown>>;
        expect(sentOffers.map((o) => o.checkId)).toEqual(['synthetic.ready', 'synthetic.tagless']);
        expect(sentOffers[0]).toMatchObject({
          scopeId: 'scope',
          checkId: readyManifest.checkId,
          profileVersion: readyManifest.profileVersion,
          profileDigest: readyManifest.profileDigest,
          inputsDigest: readyManifest.inputsDigest,
          requiredCapabilities: ['typescript'],
        });
        expect(sentOffers[1]).toMatchObject({
          scopeId: 'scope',
          checkId: taglessManifest.checkId,
          profileVersion: taglessManifest.profileVersion,
          profileDigest: taglessManifest.profileDigest,
          inputsDigest: taglessManifest.inputsDigest,
          requiredCapabilities: [],
        });

        expect(probeCalls.sort()).toEqual(['probe-ready', 'probe-tagless', 'probe-unready']);
        expect(executorCalls).toEqual([]);

        const session = h.store
          .listSharedSessions(tenant, 'scope')
          .find((s) => s.hostId === 'host-a' && s.status === 'active');
        expect(session?.readiness?.map((o) => o.checkId)).toEqual([
          'synthetic.ready',
          'synthetic.tagless',
        ]);
      } finally {
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    });
  }

  it('heartbeat withdraws offers on failure, timeout, and sandbox denial and re-advertises on recovery', async () => {
    const h = await runnerHarness('sqlite');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
        requests.push({ path, body });
      }
      return false;
    });

    let alphaState: 'ok' | 'fail' | 'timeout' | 'denied' = 'ok';
    let betaState: 'ok' | 'fail' = 'ok';
    let counter = 0;

    const registry: ApprovedProbeHandlerRegistry = {
      probes: {
        'probe.alpha': { executablePath: '/usr/bin/env', args: ['alpha'] },
        'probe.beta': { executablePath: '/usr/bin/env', args: ['beta'] },
      },
      executors: new Set(['exec.alpha', 'exec.beta']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
          counter += 1;
          if (spec.args[0] === 'alpha') {
            if (alphaState === 'fail') return failOutcome('boom');
            if (alphaState === 'timeout') return timeoutOutcome();
            if (alphaState === 'denied') return deniedOutcome();
            return okOutcome(`alpha-${counter}`);
          }
          if (betaState === 'fail') return failOutcome('beta-down');
          return okOutcome(`beta-${counter}`);
        }),
      },
    };

    const alphaManifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.alpha',
        profileVersion: '1.0.0',
        requiredCapabilities: ['typescript'],
        probeRef: 'probe.alpha',
        executorRef: 'exec.alpha',
      }),
      registry,
    );
    const betaManifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.beta',
        profileVersion: '1.0.0',
        requiredCapabilities: ['typescript'],
        probeRef: 'probe.beta',
        executorRef: 'exec.beta',
      }),
      registry,
    );

    await installVerificationPolicy(h, [alphaManifest, betaManifest]);

    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        onEvent: (event) => {
          if (event.event === 'heartbeat') h.clock.advanceMs(1);
        },
        verificationReadiness: {
          catalog: new Map([
            [alphaManifest.checkId, alphaManifest],
            [betaManifest.checkId, betaManifest],
          ]),
          registry,
          ttlMs: 60_000,
        },
      },
    );

    const heartbeats = () => requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
    const activeSession = () =>
      h.store
        .listSharedSessions(tenant, 'scope')
        .find((s) => s.hostId === 'host-a' && s.status === 'active');

    try {
      h.clock.advanceMs(1_000);
      await runner.step();
      await runner.settle();
      const initialOffer = activeSession()?.readiness?.find((o) => o.checkId === 'synthetic.alpha');
      expect(initialOffer).toBeDefined();
      expect(activeSession()?.readiness?.map((o) => o.checkId)).toEqual([
        'synthetic.alpha',
        'synthetic.beta',
      ]);

      const refreshAndStep = async () => {
        h.clock.advanceMs(15_000);
        await runner.step();
        await new Promise((resolve) => setTimeout(resolve, 25));
        await runner.step();
      };

      // Partial withdrawal: alpha fails, beta stays advertised.
      alphaState = 'fail';
      await refreshAndStep();
      expect(
        (heartbeats().at(-1)!.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId),
      ).toEqual(['synthetic.beta']);
      expect(activeSession()?.readiness?.map((o) => o.checkId)).toEqual(['synthetic.beta']);

      // Full withdrawal: both fail -> explicit empty readiness array sent.
      betaState = 'fail';
      await refreshAndStep();
      expect(heartbeats().at(-1)!.body.readiness).toEqual([]);
      expect(activeSession()?.readiness).toBeUndefined();

      // Recovery for alpha, then timeout withdrawal.
      alphaState = 'ok';
      await refreshAndStep();
      const recoveredOffer = activeSession()?.readiness?.find(
        (o) => o.checkId === 'synthetic.alpha',
      );
      expect(recoveredOffer).toBeDefined();
      expect(recoveredOffer!.probeDigest).not.toBe(initialOffer!.probeDigest);
      expect(Date.parse(recoveredOffer!.probedAt)).toBeGreaterThan(
        Date.parse(initialOffer!.probedAt),
      );

      alphaState = 'timeout';
      await refreshAndStep();
      expect(heartbeats().at(-1)!.body.readiness).toEqual([]);
      expect(activeSession()?.readiness).toBeUndefined();

      // Sandbox denial stays withdrawn.
      alphaState = 'denied';
      await refreshAndStep();
      expect(heartbeats().at(-1)!.body.readiness).toEqual([]);
      expect(activeSession()?.readiness).toBeUndefined();

      // Recovery after denial re-advertises a fresh offer accepted by B3a coordinator.
      alphaState = 'ok';
      betaState = 'ok';
      await refreshAndStep();
      const finalOffers = activeSession()?.readiness ?? [];
      expect(finalOffers.map((o) => o.checkId)).toEqual(['synthetic.alpha', 'synthetic.beta']);
      const finalAlpha = finalOffers.find((o) => o.checkId === 'synthetic.alpha')!;
      expect(finalAlpha.probeDigest).not.toBe(recoveredOffer!.probeDigest);

      expect(
        runner.events.some(
          (e) =>
            e.event === 'readiness_changed' &&
            e.checkId === 'synthetic.alpha' &&
            e.status === 'unready' &&
            e.reason === 'execution_timed_out',
        ),
      ).toBe(true);
      expect(
        runner.events.some(
          (e) =>
            e.event === 'readiness_changed' &&
            e.checkId === 'synthetic.alpha' &&
            e.status === 'unready' &&
            e.reason === 'sandbox_denied',
        ),
      ).toBe(true);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('reconnect after STALE_ASSIGNMENT re-runs bounded probes before re-registering', async () => {
    const h = await runnerHarness('sqlite');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
        requests.push({ path, body });
      }
      return false;
    });

    let probeRuns = 0;
    const registry: ApprovedProbeHandlerRegistry = {
      probes: { 'probe.reconnect': { executablePath: '/usr/bin/env', args: ['reconnect'] } },
      executors: new Set(['exec.reconnect']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
          probeRuns += 1;
          return okOutcome(`reconnect-${probeRuns}`);
        }),
      },
    };
    const manifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.reconnect',
        profileVersion: '1.0.0',
        requiredCapabilities: ['typescript'],
        probeRef: 'probe.reconnect',
        executorRef: 'exec.reconnect',
      }),
      registry,
    );
    await installVerificationPolicy(h, [manifest]);

    const probeRunsAtEvent: Array<{ event: string; runs: number }> = [];
    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        onEvent: (event) => {
          if (event.event === 'reconnecting' || event.event === 'registered') {
            probeRunsAtEvent.push({ event: String(event.event), runs: probeRuns });
          }
        },
        verificationReadiness: {
          catalog: new Map([[manifest.checkId, manifest]]),
          registry,
          ttlMs: 60_000,
        },
      },
    );

    try {
      h.clock.advanceMs(1_000);
      await runner.step();
      await runner.settle();
      expect(probeRuns).toBe(1);

      const firstSession = h.store
        .listSharedSessions(tenant, 'scope')
        .find((s) => s.hostId === 'host-a' && s.status === 'active')!;
      const firstOffer = firstSession.readiness![0]!;

      // External restart fences the runner's active session and sets a newer boundary timestamp.
      h.clock.advanceMs(1_000);
      const external = await h.request(
        'host_register',
        {
          contractVersion: '1.0',
          correlationId: 'external-restart',
          requestId: 'external-restart',
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: 'external-boot',
          roles: ['worker'],
          capabilities: ['typescript'],
          workspaceIds: ['workspace-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
        },
        tokens.contributor,
      );
      expect(external.status).toBe(200);

      // Next heartbeat gets STALE_ASSIGNMENT, triggering reconnect and a fresh probe run.
      h.clock.advanceMs(14_000);
      await runner.step();
      await runner.settle();

      const reconnecting = probeRunsAtEvent.find((entry) => entry.event === 'reconnecting');
      const registeredCalls = probeRunsAtEvent.filter((entry) => entry.event === 'registered');
      expect(reconnecting).toBeDefined();
      expect(registeredCalls).toHaveLength(2);
      expect(registeredCalls[1]!.runs).toBeGreaterThan(reconnecting!.runs);
      const registerCalls = requests.filter((r) => r.path === '/v1/shared/hosts/register');
      expect(registerCalls).toHaveLength(2);
      const secondOffer = (registerCalls[1]!.body.readiness as Array<Record<string, unknown>>)[0]!;
      expect(secondOffer.probeDigest).not.toBe(firstOffer.probeDigest);
      expect(Date.parse(String(secondOffer.probedAt))).toBeGreaterThan(
        Date.parse(firstOffer.probedAt),
      );

      const sessions = h.store.listSharedSessions(tenant, 'scope');
      const fenced = sessions.find((s) => s.sessionId === firstSession.sessionId)!;
      expect(fenced.status).toBe('fenced');
      expect(fenced.readiness).toBeUndefined();

      const active = sessions.find((s) => s.hostId === 'host-a' && s.status === 'active')!;
      expect(active.generation).toBeGreaterThan(firstSession.generation);
      expect(active.readiness?.[0]?.probeDigest).toBe(secondOffer.probeDigest);
      expect(runner.events.some((e) => e.event === 'reconnecting')).toBe(true);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('never leaks secrets or raw output on probe failures and legacy runner omits readiness', async () => {
    const h = await runnerHarness('memory');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
        requests.push({ path, body });
      }
      return false;
    });

    const secretExit = 'SECRET_CANARY_EXIT_987654';
    const secretMalformed = 'SECRET_CANARY_MALFORMED_123456';
    const secretThrown = 'SECRET_CANARY_THROWN_555555';
    const hostPath = '/home/private-user/.ssh/id_ed25519';

    const registry: ApprovedProbeHandlerRegistry = {
      probes: {
        'probe.exit': { executablePath: '/usr/bin/env', args: ['exit'] },
        'probe.malformed': { executablePath: '/usr/bin/env', args: ['malformed'] },
        'probe.thrown': { executablePath: '/usr/bin/env', args: ['thrown'] },
      },
      executors: new Set(['exec.exit', 'exec.malformed', 'exec.thrown']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
          if (spec.args[0] === 'exit') {
            return failOutcome(`out ${secretExit} ${hostPath}`);
          }
          if (spec.args[0] === 'malformed') {
            return {
              kind: 'exited',
              exitCode: 0,
              signal: null,
              stdout: `not-json ${secretMalformed} ${hostPath}`,
              timedOut: false,
              outputTruncated: false,
              reaped: true,
            };
          }
          throw new Error(`exploded ${secretThrown} at ${hostPath}`);
        }),
      },
    };

    const manifests = [
      validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.exit',
          probeRef: 'probe.exit',
          executorRef: 'exec.exit',
        }),
        registry,
      ),
      validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.malformed',
          probeRef: 'probe.malformed',
          executorRef: 'exec.malformed',
        }),
        registry,
      ),
      validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.thrown',
          probeRef: 'probe.thrown',
          executorRef: 'exec.thrown',
        }),
        registry,
      ),
    ];
    await installVerificationPolicy(h, manifests);

    const optedIn = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        verificationReadiness: {
          catalog: new Map(manifests.map((m) => [m.checkId, m])),
          registry,
        },
      },
    );

    try {
      await optedIn.step();
      await optedIn.settle();
      const serialized = JSON.stringify({
        events: optedIn.events,
        requests,
        sessions: h.store.listSharedSessions(tenant, 'scope'),
      });
      for (const forbidden of [secretExit, secretMalformed, secretThrown, hostPath]) {
        expect(serialized).not.toContain(forbidden);
      }
      expect(requests.find((r) => r.path === '/v1/shared/hosts/register')!.body.readiness).toEqual(
        [],
      );
      await optedIn.stop();

      // Legacy runner without verificationReadiness omits readiness completely.
      requests.length = 0;
      const legacy = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url, hostId: 'host-b', agentId: 'agent-b' },
        { now: () => h.clock.now().getTime() },
      );
      try {
        h.clock.advanceMs(15_000);
        await legacy.step();
        h.clock.advanceMs(15_000);
        await legacy.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register');
        const hb = requests.find((r) => r.path === '/v1/shared/hosts/heartbeat');
        expect(reg).toBeDefined();
        expect(hb).toBeDefined();
        expect('readiness' in reg!.body).toBe(false);
        expect('readiness' in hb!.body).toBe(false);
      } finally {
        await legacy.stop();
      }
    } finally {
      await optedIn.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('nonblocking probe refresh never stalls heartbeats or live job renewals and discards late cross-session results', async () => {
    const h = await runnerHarness('sqlite');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
        requests.push({ path, body });
      }
      return false;
    });

    // Make the real retained child wait briefly so a live job exists during heartbeat refresh.
    h.config.profiles[0]!.args = [...h.config.profiles[0]!.args, 'delay'];

    let probeCall = 0;
    const slowGate = runnerGate();
    const slowDone: Array<() => void> = [];
    const waitSlowStarted = new Promise<void>((resolve) => slowDone.push(resolve));
    const registry: ApprovedProbeHandlerRegistry = {
      probes: {
        'probe.slow-a': { executablePath: '/usr/bin/env', args: ['slow-a'] },
        'probe.slow-b': { executablePath: '/usr/bin/env', args: ['slow-b'] },
      },
      executors: new Set(['exec.slow-a', 'exec.slow-b']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
          probeCall += 1;
          // Initial registration probes pass immediately.
          if (probeCall <= 2) return okOutcome(`${spec.args[0]}-${probeCall}`);
          // Subsequent heartbeat probes hang/timeout until released.
          slowDone[0]?.();
          await slowGate.wait();
          return timeoutOutcome();
        }),
      },
    };
    const manifests = [
      validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.slow-a',
          probeRef: 'probe.slow-a',
          executorRef: 'exec.slow-a',
        }),
        registry,
      ),
      validateApprovedProfileManifest(
        buildManifest({
          checkId: 'synthetic.slow-b',
          probeRef: 'probe.slow-b',
          executorRef: 'exec.slow-b',
        }),
        registry,
      ),
    ];
    await installVerificationPolicy(h, manifests);

    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        verificationReadiness: {
          catalog: new Map(manifests.map((m) => [m.checkId, m])),
          registry,
          ttlMs: 60_000,
        },
      },
    );

    try {
      h.clock.advanceMs(1_000);
      await runner.step();
      const firstSession = h.store
        .listSharedSessions(tenant, 'scope')
        .find((s) => s.hostId === 'host-a' && s.status === 'active')!;
      expect(firstSession.readiness?.map((o) => o.checkId)).toEqual([
        'synthetic.slow-a',
        'synthetic.slow-b',
      ]);

      // Advance to +15s while the real child job is live and trigger heartbeat + slow refresh.
      h.clock.advanceMs(15_000);
      const stepPromise = Promise.race([
        runner.step().then(() => 'completed' as const),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 400)),
      ]);
      const outcome = await stepPromise;
      // Release gate in case RED blocked so cleanup never hangs.
      slowGate.release();
      if (outcome === 'blocked') await runner.step().catch(() => {});
      expect(outcome).toBe('completed');

      await waitSlowStarted.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      await runner.step();

      const active = h.store
        .listSharedSessions(tenant, 'scope')
        .find((s) => s.hostId === 'host-a' && s.status === 'active')!;
      expect(active.sessionId).toBe(firstSession.sessionId);
      expect(active.generation).toBe(firstSession.generation);
      expect(
        requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').length,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      slowGate.release();
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('uses per-probe start clock and excludes offers expired by send time on register and heartbeat', async () => {
    const h = await runnerHarness('memory');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
        requests.push({ path, body });
      }
      return false;
    });

    let phase: 'register-expired' | 'heartbeat-mixed' = 'register-expired';
    const registry: ApprovedProbeHandlerRegistry = {
      probes: {
        'probe.early': { executablePath: '/usr/bin/env', args: ['early'] },
        'probe.late': { executablePath: '/usr/bin/env', args: ['late'] },
      },
      executors: new Set(['exec.early', 'exec.late']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
          if (phase === 'register-expired') {
            // Single probe takes 1100ms while ttlMs is 1000ms -> already expired before send.
            if (spec.args[0] === 'early') {
              h.clock.advanceMs(1_100);
              return okOutcome('reg-early');
            }
            return failOutcome('not-yet');
          }
          // Mixed batch: early starts at T and finishes after 600ms; late starts at T+600ms and finishes at T+1100ms.
          if (spec.args[0] === 'early') {
            h.clock.advanceMs(600);
            return okOutcome('hb-early');
          }
          h.clock.advanceMs(500);
          return okOutcome('hb-late');
        }),
      },
    };
    const earlyManifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.early',
        probeRef: 'probe.early',
        executorRef: 'exec.early',
        resourceBounds: {
          timeoutMs: 2_000,
          memoryMb: 256,
          cpus: 1,
          pidsLimit: 32,
          maxOutputBytes: 4_096,
        },
      }),
      registry,
    );
    const lateManifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.late',
        probeRef: 'probe.late',
        executorRef: 'exec.late',
        resourceBounds: {
          timeoutMs: 2_000,
          memoryMb: 256,
          cpus: 1,
          pidsLimit: 32,
          maxOutputBytes: 4_096,
        },
      }),
      registry,
    );
    await installVerificationPolicy(h, [earlyManifest, lateManifest]);

    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        verificationReadiness: {
          catalog: new Map([
            [earlyManifest.checkId, earlyManifest],
            [lateManifest.checkId, lateManifest],
          ]),
          registry,
          ttlMs: 1_000,
        },
      },
    );

    try {
      h.clock.advanceMs(1_000);
      await runner.step();
      await runner.settle();
      const regBody = requests.find((r) => r.path === '/v1/shared/hosts/register')!.body;
      expect(regBody.readiness).toEqual([]);

      phase = 'heartbeat-mixed';
      h.clock.advanceMs(15_000);
      await runner.step();
      await new Promise((resolve) => setTimeout(resolve, 25));
      await runner.step();
      const hb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
      const hbIds = (hb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId);
      expect(hbIds).toEqual(['synthetic.late']);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('retains exact pending host_register body across dropped responses beyond internal retry budget', async () => {
    const h = await runnerHarness('sqlite');
    const seenRegisters: Array<{ requestId: string; probeDigest: string; status: number }> = [];
    let dropCount = 0;
    const proxy = await coordinatorProxy(h, async (path, body, response) => {
      if (path !== '/v1/shared/hosts/register') return false;
      const upstream = await fetch(h.baseUrl + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + tokens.contributor,
        },
        body: JSON.stringify(body),
      });
      const text = await upstream.text();
      const offer = (body.readiness as Array<{ probeDigest: string }>)[0]!;
      seenRegisters.push({
        requestId: String(body.requestId),
        probeDigest: offer.probeDigest,
        status: upstream.status,
      });
      // Drop BOTH initial attempt and internal retry after upstream commits 200.
      if (dropCount < 2) {
        dropCount += 1;
        response.destroy();
        return true;
      }
      response.writeHead(upstream.status, { 'content-type': 'application/json' });
      response.end(text);
      return true;
    });

    let probeSeq = 0;
    const registry: ApprovedProbeHandlerRegistry = {
      probes: { 'probe.retry': { executablePath: '/usr/bin/env', args: ['retry'] } },
      executors: new Set(['exec.retry']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
          probeSeq += 1;
          return okOutcome(`retry-${probeSeq}`);
        }),
      },
    };
    const manifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.retry',
        probeRef: 'probe.retry',
        executorRef: 'exec.retry',
      }),
      registry,
    );
    await installVerificationPolicy(h, [manifest]);

    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        verificationReadiness: {
          catalog: new Map([[manifest.checkId, manifest]]),
          registry,
          ttlMs: 60_000,
        },
      },
    );

    try {
      h.clock.advanceMs(1_000);
      await expect(runner.step()).rejects.toThrow(/unknown/i);
      await runner.step();
      await runner.settle();

      expect(seenRegisters.length).toBeGreaterThanOrEqual(3);
      expect(new Set(seenRegisters.map((r) => r.requestId)).size).toBe(1);
      expect(new Set(seenRegisters.map((r) => r.probeDigest)).size).toBe(1);
      expect(seenRegisters.every((r) => r.status === 200)).toBe(true);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('checkoutRoots augments rather than replaces configured workspace roots', async () => {
    const h = await runnerHarness('memory');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register') requests.push({ path, body });
      return false;
    });

    let launches = 0;
    const registry: ApprovedProbeHandlerRegistry = {
      probes: { 'probe.ws': { executablePath: '/usr/bin/env', args: ['ws'] } },
      executors: new Set(['exec.ws']),
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
          launches += 1;
          return okOutcome('should-not-run');
        }),
      },
    };
    const manifest = validateApprovedProfileManifest(
      buildManifest({
        checkId: 'synthetic.ws',
        probeRef: 'probe.ws',
        executorRef: 'exec.ws',
      }),
      registry,
    );
    await installVerificationPolicy(h, [manifest]);

    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      {
        now: () => h.clock.now().getTime(),
        verificationReadiness: {
          catalog: new Map([[manifest.checkId, manifest]]),
          registry,
          scratchBaseDir: h.workspaceRoot,
          checkoutRoots: [],
        },
      },
    );

    try {
      h.clock.advanceMs(1_000);
      await runner.step();
      await runner.settle();
      expect(launches).toBe(0);
      expect(requests[0]!.body.readiness).toEqual([]);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });

  it('enforces the 32-offer eligible catalog limit deterministically before probing or supervision', async () => {
    const h = await runnerHarness('memory');
    const requests: RecordedRequest[] = [];
    const proxy = await coordinatorProxy(h, async (path, body) => {
      if (path === '/v1/shared/hosts/register') requests.push({ path, body });
      return false;
    });

    let launches = 0;
    const probes: Record<string, { executablePath: string; args: string[] }> = {};
    const executors = new Set<string>();
    for (let i = 0; i < 33; i++) {
      probes[`probe.c${i}`] = { executablePath: '/usr/bin/env', args: [`c${i}`] };
      executors.add(`exec.c${i}`);
    }
    const registry: ApprovedProbeHandlerRegistry = {
      probes,
      executors,
      sandboxBoundaries: {
        [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
          launches += 1;
          return okOutcome('ok');
        }),
      },
    };
    const manifests = Array.from({ length: 33 }, (_, i) =>
      validateApprovedProfileManifest(
        buildManifest({
          checkId: `synthetic.cap-${String(i).padStart(2, '0')}`,
          probeRef: `probe.c${i}`,
          executorRef: `exec.c${i}`,
        }),
        registry,
      ),
    );

    try {
      expect(
        () =>
          new SharedRunner(
            { ...h.config, coordinatorUrl: proxy.url },
            {
              now: () => h.clock.now().getTime(),
              verificationReadiness: {
                catalog: new Map(manifests.map((m) => [m.checkId, m])),
                registry,
              },
            },
          ),
      ).toThrow(/32|limit/i);
      expect(launches).toBe(0);
      expect(requests).toHaveLength(0);
    } finally {
      await proxy.close();
      await h.close();
    }
  });

  it.each(['memory', 'sqlite'] as const)(
    'honors snapshot ordering boundary for partial and empty snapshots without poisoning active job renewals (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      h.config.profiles[0]!.args = [...h.config.profiles[0]!.args, 'delay'];

      let aRecovered = false;
      let holdA = false;
      const aGate = runnerGate();
      let aStartedResolve: (() => void) | undefined;
      const aStarted = new Promise<void>((resolve) => {
        aStartedResolve = resolve;
      });
      let probeCalls = 0;

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.ord-a': { executablePath: '/usr/bin/env', args: ['ord-a'] },
          'probe.ord-b': { executablePath: '/usr/bin/env', args: ['ord-b'] },
        },
        executors: new Set(['exec.ord-a', 'exec.ord-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            probeCalls += 1;
            const id = spec.args[0];
            if (id === 'ord-a') {
              if (!aRecovered) return failOutcome();
              if (holdA) {
                aStartedResolve?.();
                await aGate.wait();
              }
              return okOutcome(`a-${probeCalls}`);
            }
            return okOutcome(`b-${probeCalls}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.ord-a',
            probeRef: 'probe.ord-a',
            executorRef: 'exec.ord-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.ord-b',
            probeRef: 'probe.ord-b',
            executorRef: 'exec.ord-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 35_000,
          },
        },
      );

      try {
        // Register: A fails, B passes -> sends [B].
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.ord-b',
        ]);

        // +15s: A starts recovering while held in-flight; heartbeat sends [B] (200).
        h.clock.advanceMs(15_000);
        aRecovered = true;
        holdA = true;
        await runner.step();
        h.clock.advanceMs(1);
        await aStarted;

        // +30s: partial heartbeat omits held A (sends [B]) AND live-job renew returns 200.
        h.clock.advanceMs(15_000);
        await runner.step();
        const hb30 = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
        expect(hb30.status).toBe(200);
        expect((hb30.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.ord-b',
        ]);

        // Release pre-boundary A (probedAt +15s <= +30s boundary); next step MUST discard it
        // without hitting 409 CONFLICT or cancelling/fencing the active job.
        holdA = false;
        aGate.release();
        await new Promise((resolve) => setTimeout(resolve, 40));
        await runner.step();

        const conflicts = requests.filter((r) => r.status === 409);
        expect(conflicts).toEqual([]);

        // Fresh recovery after advancing past the +30s boundary advertises [A, B] cleanly (200).
        h.clock.advanceMs(1_000);
        await runner.step();
        await new Promise((resolve) => setTimeout(resolve, 40));
        await runner.step();

        expect(requests.filter((r) => r.status === 409)).toEqual([]);
        const lastHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
        expect(lastHb.status).toBe(200);
        expect((lastHb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual(
          ['synthetic.ord-a', 'synthetic.ord-b'],
        );
        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(1);
        expect(renews.every((r) => r.status === 200)).toBe(true);
      } finally {
        aGate.release();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'applies completed probe failures immediately before slow sibling resolves and recovers cleanly (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      let aMode: 'ok' | 'fail' | 'timeout' | 'denied' | 'throw' = 'ok';
      let holdB = false;
      let currentBGate = runnerGate();
      let currentBStartedResolve: (() => void) | undefined;
      let seq = 0;

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.imm-a': { executablePath: '/usr/bin/env', args: ['imm-a'] },
          'probe.imm-b': { executablePath: '/usr/bin/env', args: ['imm-b'] },
        },
        executors: new Set(['exec.imm-a', 'exec.imm-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            if (spec.args[0] === 'imm-a') {
              if (aMode === 'ok') return okOutcome(`a-${seq}`);
              if (aMode === 'timeout') return timeoutOutcome();
              if (aMode === 'denied') return deniedOutcome();
              if (aMode === 'throw') throw new Error('probe boom');
              return failOutcome();
            }
            if (holdB) {
              currentBStartedResolve?.();
              await currentBGate.wait();
            }
            return okOutcome(`b-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.imm-a',
            probeRef: 'probe.imm-a',
            executorRef: 'exec.imm-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.imm-b',
            probeRef: 'probe.imm-b',
            executorRef: 'exec.imm-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 60_000,
          },
        },
      );

      try {
        // Register sends [A, B], TTL 60s.
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.imm-a',
          'synthetic.imm-b',
        ]);

        for (const mode of ['fail', 'timeout', 'denied', 'throw'] as const) {
          // A fails immediately with current mode while B waits on gate.
          h.clock.advanceMs(15_000);
          aMode = mode;
          holdB = true;
          const modeGate = runnerGate();
          let modeBStartedResolve: (() => void) | undefined;
          const modeBStarted = new Promise<void>((resolve) => {
            modeBStartedResolve = resolve;
          });
          // Swap gate reference for this iteration via closure.
          currentBGate = modeGate;
          currentBStartedResolve = modeBStartedResolve;
          await runner.step();
          await modeBStarted;
          await new Promise((resolve) => setTimeout(resolve, 20));

          // Next heartbeat with B STILL pending MUST omit failed A and send ONLY [B].
          h.clock.advanceMs(15_000);
          await runner.step();
          const hbWhileBPending = requests
            .filter((r) => r.path === '/v1/shared/hosts/heartbeat')
            .at(-1)!;
          expect(hbWhileBPending.status, mode).toBe(200);
          expect(
            (hbWhileBPending.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId),
            mode,
          ).toEqual(['synthetic.imm-b']);

          // Release B and recover A past the snapshot boundary -> re-advertises [A, B].
          holdB = false;
          modeGate.release();
          await new Promise((resolve) => setTimeout(resolve, 40));
          aMode = 'ok';
          h.clock.advanceMs(16_000);
          await runner.step();
          h.clock.advanceMs(1);
          await new Promise((resolve) => setTimeout(resolve, 40));
          await runner.step();
          await new Promise((resolve) => setTimeout(resolve, 40));
          await runner.step();
          const hbRecovered = requests
            .filter((r) => r.path === '/v1/shared/hosts/heartbeat')
            .at(-1)!;
          expect(hbRecovered.status, `recover ${mode}`).toBe(200);
          expect(
            (hbRecovered.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId),
            `recover ${mode}`,
          ).toEqual(['synthetic.imm-a', 'synthetic.imm-b']);
        }
      } finally {
        currentBGate.release();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    're-advertises fresh offers across multiple cycles with unchanged check keys and short TTL (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      let seq = 0;
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.cyc-a': { executablePath: '/usr/bin/env', args: ['cyc-a'] },
          'probe.cyc-b': { executablePath: '/usr/bin/env', args: ['cyc-b'] },
        },
        executors: new Set(['exec.cyc-a', 'exec.cyc-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            return okOutcome(`${spec.args[0]}-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.cyc-a',
            probeRef: 'probe.cyc-a',
            executorRef: 'exec.cyc-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.cyc-b',
            probeRef: 'probe.cyc-b',
            executorRef: 'exec.cyc-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 10_000,
          },
        },
      );

      try {
        // Registration sends [A, B].
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        const seenDigests = new Set<string>(
          (reg.body.readiness as Array<{ probeDigest: string }>).map((o) => o.probeDigest),
        );
        expect(seenDigests.size).toBe(2);

        // Repeat +15s / +30s / +45s cycles with clock advanced 1ms after each heartbeat.
        for (let cycle = 1; cycle <= 3; cycle++) {
          h.clock.advanceMs(15_000);
          await runner.step();
          h.clock.advanceMs(1);
          await runner.step();
          await new Promise((resolve) => setTimeout(resolve, 40));
          await runner.step();
          const lastHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
          expect(lastHb.status).toBe(200);
          const offers = lastHb.body.readiness as Array<{ checkId: string; probeDigest: string }>;
          expect(
            offers.map((o) => o.checkId),
            `cycle ${cycle}`,
          ).toEqual(['synthetic.cyc-a', 'synthetic.cyc-b']);
          for (const offer of offers) {
            expect(seenDigests.has(offer.probeDigest), `cycle ${cycle} fresh digest`).toBe(false);
            seenDigests.add(offer.probeDigest);
          }
        }
      } finally {
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );
  it.each(['memory', 'sqlite'] as const)(
    'recovers from clock-skew readiness CONFLICT via empty fallback without cancelling live jobs (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{
        path: string;
        body: Record<string, unknown>;
        status: number;
        text: string;
      }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status, text });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      await useLongLivedProvider(h);

      let aRecovered = false;
      let aGate: ReturnType<typeof runnerGate> | undefined;
      let seq = 0;
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.skew-a': { executablePath: '/usr/bin/env', args: ['skew-a'] },
          'probe.skew-b': { executablePath: '/usr/bin/env', args: ['skew-b'] },
        },
        executors: new Set(['exec.skew-a', 'exec.skew-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            if (spec.args[0] === 'skew-a') {
              if (!aRecovered) return failOutcome();
              if (aGate) await aGate.wait();
              return okOutcome(`a-${seq}`);
            }
            return okOutcome(`b-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.skew-a',
            probeRef: 'probe.skew-a',
            executorRef: 'exec.skew-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.skew-b',
            probeRef: 'probe.skew-b',
            executorRef: 'exec.skew-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      // Runner clock is 1500ms behind coordinator clock.
      const runnerNow = () => h.clock.now().getTime() - 1_500;
      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: runnerNow,
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 60_000,
          },
        },
      );

      try {
        h.clock.advanceMs(5_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.skew-b',
        ]);
        expect(runner.contributorStatus().busySlots).toBe(1);

        // A recovers while held across the mandatory 19s presence heartbeat [B] (coord boundary 24s, runner 22.5s).
        // Next probe at +1s (runner 23.5s < coord 24s) hits a real 409 CONFLICT.
        aRecovered = true;
        aGate = runnerGate();
        h.clock.advanceMs(15_000);
        await runner.step();
        h.clock.advanceMs(4_000);
        await runner.step();
        aGate.release();
        aGate = undefined;
        await new Promise((resolve) => setTimeout(resolve, 40));

        for (let s = 1; s <= 25; s++) {
          h.clock.advanceMs(1_000);
          await runner.step();
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(runner.contributorStatus().busySlots, `busySlots at +${s}s`).toBe(1);
        }

        const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
        const conflicts = hbs.filter((r) => r.status === 409);
        const fallbacks = hbs.filter(
          (r) =>
            r.status === 200 &&
            Array.isArray(r.body.readiness) &&
            (r.body.readiness as unknown[]).length === 0,
        );
        expect(conflicts.length).toBeGreaterThanOrEqual(1);
        if (conflicts.length > 0) {
          expect(fallbacks.length).toBeGreaterThanOrEqual(1);
        }

        const lastHb = hbs.at(-1)!;
        expect(lastHb.status).toBe(200);
        expect((lastHb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual(
          ['synthetic.skew-a', 'synthetic.skew-b'],
        );

        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(1);
        expect(renews.every((r) => r.status === 200)).toBe(true);

        // Never leak raw coordinator conflict messages into runner events.
        const serializedEvents = JSON.stringify(runner.events);
        expect(serializedEvents).not.toMatch(/must be probed after|coordinator CONFLICT/i);
        expect(runner.contributorStatus().busySlots).toBe(1);
      } finally {
        aGate?.release();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'recovers from expiry-in-transit BAD_REQUEST via empty fallback and still fences fatal fallback (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      let injectAdvanceMs = 0;
      let fallbackOverrideCode: string | undefined;
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          if (
            path === '/v1/shared/hosts/heartbeat' &&
            Array.isArray(body.readiness) &&
            (body.readiness as unknown[]).length === 0 &&
            fallbackOverrideCode
          ) {
            const status = fallbackOverrideCode === 'FORBIDDEN' ? 403 : 409;
            requests.push({ path, body, status });
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                code: fallbackOverrideCode,
                message: `forced ${fallbackOverrideCode}`,
                correlationId: 'fallback-test-corr',
              }),
            );
            return true;
          }
          if (
            path === '/v1/shared/hosts/heartbeat' &&
            Array.isArray(body.readiness) &&
            (body.readiness as unknown[]).length > 0 &&
            injectAdvanceMs > 0
          ) {
            const first = (body.readiness as Array<{ expiresAt: string }>)[0]!;
            const delta = Math.max(
              injectAdvanceMs,
              Date.parse(first.expiresAt) - h.clock.now().getTime() + 150,
            );
            h.clock.advanceMs(delta);
            injectAdvanceMs = 0;
          }
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      await useLongLivedProvider(h);

      let seq = 0;
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.exp-a': { executablePath: '/usr/bin/env', args: ['exp-a'] },
        },
        executors: new Set(['exec.exp-a']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
            seq += 1;
            return okOutcome(`exp-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.exp-a',
            probeRef: 'probe.exp-a',
            executorRef: 'exec.exp-a',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 15_100,
          },
        },
      );

      try {
        h.clock.advanceMs(1_000);
        await runner.step();
        expect(runner.contributorStatus().busySlots).toBe(1);

        // Advance +15s and expire offer in transit (+150ms during heartbeat) -> 400 BAD_REQUEST.
        h.clock.advanceMs(15_000);
        injectAdvanceMs = 150;
        await runner.step();

        expect(runner.contributorStatus().busySlots).toBe(1);
        const hbsAfter = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
        expect(hbsAfter.some((r) => r.status === 400)).toBe(true);
        expect(
          hbsAfter.some(
            (r) =>
              r.status === 200 &&
              Array.isArray(r.body.readiness) &&
              (r.body.readiness as unknown[]).length === 0,
          ),
        ).toBe(true);
        expect(JSON.stringify(runner.events)).not.toMatch(
          /readiness offer has expired|BAD_REQUEST/i,
        );

        // Advance past backoff and verify recovery + live job renewal.
        for (let i = 0; i < 6; i++) {
          h.clock.advanceMs(1_000);
          await runner.step();
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        const recoveredHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
        expect(recoveredHb.status).toBe(200);
        expect(
          (recoveredHb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId),
        ).toEqual(['synthetic.exp-a']);
        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(1);
        expect(renews.every((r) => r.status === 200)).toBe(true);
        expect(runner.contributorStatus().busySlots).toBe(1);

        // True FORBIDDEN on empty fallback MUST still cancel/fence live jobs.
        fallbackOverrideCode = 'FORBIDDEN';
        h.clock.advanceMs(15_000);
        injectAdvanceMs = 200;
        await expect(runner.step()).rejects.toThrow(/FORBIDDEN/);
        expect(runner.contributorStatus().busySlots).toBe(0);
      } finally {
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'publishes fast recovered sibling promptly despite recurring 16s slow sibling (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      await useLongLivedProvider(h);

      let aRecovered = false;
      let slowB = false;
      let bFinishAt = Infinity;
      const pendingB: Array<() => void> = [];
      let seq = 0;

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.fast-a': { executablePath: '/usr/bin/env', args: ['fast-a'] },
          'probe.slow-b': { executablePath: '/usr/bin/env', args: ['slow-b'] },
        },
        executors: new Set(['exec.fast-a', 'exec.slow-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            if (spec.args[0] === 'fast-a') {
              return aRecovered ? okOutcome(`a-${seq}`) : failOutcome();
            }
            if (slowB) {
              bFinishAt = h.clock.now().getTime() + 16_000;
              await new Promise<void>((resolve) => pendingB.push(resolve));
            }
            return okOutcome(`b-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.fast-a',
            probeRef: 'probe.fast-a',
            executorRef: 'exec.fast-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.slow-b',
            probeRef: 'probe.slow-b',
            executorRef: 'exec.slow-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 120_000,
          },
        },
      );

      try {
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.slow-b',
        ]);
        expect(runner.contributorStatus().busySlots).toBe(1);

        // From here on, A always passes and B takes 16s on EVERY refresh.
        aRecovered = true;
        slowB = true;
        let sawBothAtSecond: number | undefined;
        for (let s = 1; s <= 70; s++) {
          h.clock.advanceMs(1_000);
          if (h.clock.now().getTime() >= bFinishAt) {
            while (pendingB.length > 0) pendingB.shift()!();
            bFinishAt = Infinity;
          }
          await runner.step();
          const lastHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1);
          const ids = ((lastHb?.body.readiness as Array<{ checkId: string }>) ?? []).map(
            (o) => o.checkId,
          );
          if (
            sawBothAtSecond === undefined &&
            ids.includes('synthetic.fast-a') &&
            ids.includes('synthetic.slow-b')
          ) {
            sawBothAtSecond = s;
          }
        }

        expect(sawBothAtSecond).toBeDefined();
        expect(sawBothAtSecond!).toBeLessThanOrEqual(20);
        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(1);
        expect(renews.every((r) => r.status === 200)).toBe(true);
        expect(runner.contributorStatus().busySlots).toBe(1);
      } finally {
        while (pendingB.length > 0) pendingB.shift()!();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'publishes fresh short-TTL offers on default 1000ms polling without empty snapshots (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      let seq = 0;
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.short-a': { executablePath: '/usr/bin/env', args: ['short-a'] },
          'probe.short-b': { executablePath: '/usr/bin/env', args: ['short-b'] },
        },
        executors: new Set(['exec.short-a', 'exec.short-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            return okOutcome(`${spec.args[0]}-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.short-a',
            probeRef: 'probe.short-a',
            executorRef: 'exec.short-a',
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.short-b',
            probeRef: 'probe.short-b',
            executorRef: 'exec.short-b',
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 1_000,
          },
        },
      );

      try {
        // Register at +1s.
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        const seenDigests = new Set<string>(
          (reg.body.readiness as Array<{ probeDigest: string }>).map((o) => o.probeDigest),
        );
        expect(seenDigests.size).toBe(2);

        // Default 1000ms polling cadence for 10 cycles, NO manual +1ms tricks.
        for (let cycle = 1; cycle <= 10; cycle++) {
          h.clock.advanceMs(1_000);
          await runner.step();
        }

        const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
        expect(hbs.length).toBeGreaterThanOrEqual(10);
        for (const [idx, hb] of hbs.entries()) {
          expect(hb.status, `hb ${idx}`).toBe(200);
          const offers = hb.body.readiness as Array<{ checkId: string; probeDigest: string }>;
          expect(
            offers.map((o) => o.checkId),
            `hb ${idx}`,
          ).toEqual(['synthetic.short-a', 'synthetic.short-b']);
          for (const offer of offers) {
            expect(seenDigests.has(offer.probeDigest), `hb ${idx} fresh digest`).toBe(false);
            seenDigests.add(offer.probeDigest);
          }
        }
      } finally {
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each(['memory', 'sqlite'] as const)(
    'wakes SharedRunner.run on async 50ms probe completion with 1s TTL without empty heartbeats (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      let seq = 0;
      let launchesA = 0;
      let launchesB = 0;
      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.wake-a': { executablePath: '/usr/bin/env', args: ['wake-a'] },
          'probe.wake-b': { executablePath: '/usr/bin/env', args: ['wake-b'] },
        },
        executors: new Set(['exec.wake-a', 'exec.wake-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            if (spec.args[0] === 'wake-a') launchesA += 1;
            else launchesB += 1;
            // Exceed the 25ms settle window so completion arrives asynchronously between polls.
            await new Promise((resolve) => setTimeout(resolve, 50));
            seq += 1;
            return okOutcome(`${spec.args[0]}-${seq}`);
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.wake-a',
            probeRef: 'probe.wake-a',
            executorRef: 'exec.wake-a',
            resourceBounds: {
              timeoutMs: 2_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.wake-b',
            probeRef: 'probe.wake-b',
            executorRef: 'exec.wake-b',
            resourceBounds: {
              timeoutMs: 2_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      // Keep server clock synchronized to wall clock for real SharedRunner.run(signal) polling.
      const prevNow = h.clock.now.bind(h.clock);
      h.clock.now = () => new Date();
      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 1_000,
          },
        },
      );

      const controller = new AbortController();
      const runPromise = runner.run(controller.signal);
      try {
        await new Promise((resolve) => setTimeout(resolve, 4_200));
        controller.abort();
        await runPromise;

        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        const regOffers = reg.body.readiness as Array<{ checkId: string; probeDigest: string }>;
        expect(regOffers.map((o) => o.checkId)).toEqual(['synthetic.wake-a', 'synthetic.wake-b']);

        const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
        expect(hbs.length).toBeGreaterThanOrEqual(3);
        const freshA = new Set<string>();
        const freshB = new Set<string>();
        for (const [idx, hb] of hbs.entries()) {
          expect(hb.status, `hb ${idx}`).toBe(200);
          const offers = hb.body.readiness as Array<{ checkId: string; probeDigest: string }>;
          expect(offers.length, `hb ${idx} must be non-empty`).toBeGreaterThan(0);
          for (const offer of offers) {
            if (offer.checkId === 'synthetic.wake-a') freshA.add(offer.probeDigest);
            if (offer.checkId === 'synthetic.wake-b') freshB.add(offer.probeDigest);
          }
        }
        expect(launchesA).toBeGreaterThanOrEqual(3);
        expect(launchesB).toBeGreaterThanOrEqual(3);
        expect(freshA.size).toBeGreaterThanOrEqual(2);
        expect(freshB.size).toBeGreaterThanOrEqual(2);
      } finally {
        controller.abort();
        await runPromise.catch(() => {});
        h.clock.now = prevNow;
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
    15_000,
  );

  it.each(['memory', 'sqlite'] as const)(
    'recovers recurring 16s probe with fast healthy sibling, 120s TTL, live job, prompt withdrawal, and <=20s heartbeat (%s)',
    async (kind) => {
      const h = await runnerHarness(kind);
      const requests: Array<{
        path: string;
        body: Record<string, unknown>;
        status: number;
        atMs: number;
      }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status, atMs: h.clock.now().getTime() });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      await useLongLivedProvider(h);

      let aRecovered = false;
      let bHealthy = true;
      let aFinishAt = Infinity;
      const pendingA: Array<() => void> = [];
      let seq = 0;

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.rec-a': { executablePath: '/usr/bin/env', args: ['rec-a'] },
          'probe.fast-b': { executablePath: '/usr/bin/env', args: ['fast-b'] },
        },
        executors: new Set(['exec.rec-a', 'exec.fast-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            if (spec.args[0] === 'rec-a') {
              if (!aRecovered) return failOutcome();
              aFinishAt = h.clock.now().getTime() + 16_000;
              await new Promise<void>((resolve) => pendingA.push(resolve));
              return okOutcome(`a-${seq}`);
            }
            return bHealthy ? okOutcome(`b-${seq}`) : failOutcome();
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.rec-a',
            probeRef: 'probe.rec-a',
            executorRef: 'exec.rec-a',
            resourceBounds: {
              timeoutMs: 25_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.fast-b',
            probeRef: 'probe.fast-b',
            executorRef: 'exec.fast-b',
            resourceBounds: {
              timeoutMs: 25_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 120_000,
          },
        },
      );

      try {
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.fast-b',
        ]);
        expect(runner.contributorStatus().busySlots).toBe(1);

        // A now passes after 16s on every refresh; B stays fast and healthy.
        aRecovered = true;
        let sawRecoveredAtMs: number | undefined;
        let prevPresenceMs = reg.atMs;
        let maxPresenceGapMs = 0;

        for (let s = 1; s <= 99; s++) {
          h.clock.advanceMs(1_000);
          if (h.clock.now().getTime() >= aFinishAt) {
            while (pendingA.length > 0) pendingA.shift()!();
            aFinishAt = Infinity;
          }
          await runner.step();
          const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
          const lastHb = hbs.at(-1);
          if (lastHb && lastHb.atMs > prevPresenceMs) {
            maxPresenceGapMs = Math.max(maxPresenceGapMs, lastHb.atMs - prevPresenceMs);
            prevPresenceMs = lastHb.atMs;
          }
          const ids = ((lastHb?.body.readiness as Array<{ checkId: string }>) ?? []).map(
            (o) => o.checkId,
          );
          if (
            sawRecoveredAtMs === undefined &&
            lastHb &&
            lastHb.status === 200 &&
            ids.includes('synthetic.rec-a') &&
            ids.includes('synthetic.fast-b')
          ) {
            sawRecoveredAtMs = lastHb.atMs;
            break;
          }
        }

        expect(sawRecoveredAtMs).toBeDefined();
        expect(maxPresenceGapMs).toBeLessThanOrEqual(20_000);
        expect(requests.filter((r) => r.status === 409)).toEqual([]);

        // Verify prompt withdrawal of B leaves A active, and independent renewal stays live.
        bHealthy = false;
        h.clock.advanceMs(15_000);
        await runner.step();
        await new Promise((resolve) => setTimeout(resolve, 40));
        await runner.step();
        const withdrawnHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
        expect(withdrawnHb.status).toBe(200);
        expect(
          (withdrawnHb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId),
        ).toEqual(['synthetic.rec-a']);

        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(1);
        expect(renews.every((r) => r.status === 200)).toBe(true);
        expect(runner.contributorStatus().busySlots).toBe(1);
      } finally {
        while (pendingA.length > 0) pendingA.shift()!();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
  );

  it.each([
    { kind: 'memory' as const, ttlMs: 30_000 },
    { kind: 'sqlite' as const, ttlMs: 30_000 },
    { kind: 'memory' as const, ttlMs: 120_000 },
    { kind: 'sqlite' as const, ttlMs: 120_000 },
  ])(
    'recovers recurring 16s probe across repeated cycles at $ttlMs ms TTL with <=20s heartbeat and renewals ($kind)',
    async ({ kind, ttlMs }) => {
      const h = await runnerHarness(kind);
      const requests: Array<{
        path: string;
        body: Record<string, unknown>;
        status: number;
        atMs: number;
      }> = [];
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (
          path === '/v1/shared/hosts/register' ||
          path === '/v1/shared/hosts/heartbeat' ||
          path.includes('renew')
        ) {
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          requests.push({ path, body, status: upstream.status, atMs: h.clock.now().getTime() });
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      await useLongLivedProvider(h);

      let aRecovered = false;
      let bHealthy = true;
      let aFinishAt = Infinity;
      const pendingA: Array<() => void> = [];
      let seq = 0;

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.rec-a': { executablePath: '/usr/bin/env', args: ['rec-a'] },
          'probe.fast-b': { executablePath: '/usr/bin/env', args: ['fast-b'] },
        },
        executors: new Set(['exec.rec-a', 'exec.fast-b']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            seq += 1;
            if (spec.args[0] === 'rec-a') {
              if (!aRecovered) return failOutcome();
              aFinishAt = h.clock.now().getTime() + 16_000;
              await new Promise<void>((resolve) => pendingA.push(resolve));
              return okOutcome(`a-${seq}`);
            }
            return bHealthy ? okOutcome(`b-${seq}`) : failOutcome();
          }),
        },
      };
      const manifests = [
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.rec-a',
            probeRef: 'probe.rec-a',
            executorRef: 'exec.rec-a',
            resourceBounds: {
              timeoutMs: 25_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
        validateApprovedProfileManifest(
          buildManifest({
            checkId: 'synthetic.fast-b',
            probeRef: 'probe.fast-b',
            executorRef: 'exec.fast-b',
            resourceBounds: {
              timeoutMs: 25_000,
              memoryMb: 256,
              cpus: 1,
              pidsLimit: 32,
              maxOutputBytes: 4096,
            },
          }),
          registry,
        ),
      ];
      await installVerificationPolicy(h, manifests);

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs,
          },
        },
      );

      try {
        h.clock.advanceMs(1_000);
        await runner.step();
        const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
        expect(reg.status).toBe(200);
        expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
          'synthetic.fast-b',
        ]);
        expect(runner.contributorStatus().busySlots).toBe(1);

        aRecovered = true;
        const distinctDigestsA = new Set<string>();
        const distinctDigestsB = new Set<string>();
        const lastProbedAt = new Map<string, number>();

        for (let s = 1; s <= 135; s++) {
          h.clock.advanceMs(1_000);
          if (h.clock.now().getTime() >= aFinishAt) {
            while (pendingA.length > 0) pendingA.shift()!();
            aFinishAt = Infinity;
          }
          await runner.step();
          expect(runner.contributorStatus().busySlots, `busySlots at +${s}s`).toBe(1);
        }

        const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
        expect(hbs.length).toBeGreaterThanOrEqual(6);
        let prevPresenceMs = reg.atMs;
        for (const [idx, hb] of hbs.entries()) {
          expect(hb.status, `hb ${idx} status`).toBe(200);
          expect(hb.atMs - prevPresenceMs, `hb ${idx} gap`).toBeLessThanOrEqual(20_000);
          prevPresenceMs = hb.atMs;
          const offers = hb.body.readiness as Array<{
            checkId: string;
            probeDigest: string;
            probedAt: string;
            expiresAt: string;
          }>;
          for (const offer of offers) {
            const probedMs = Date.parse(offer.probedAt);
            const expiresMs = Date.parse(offer.expiresAt);
            expect(probedMs).toBeLessThanOrEqual(hb.atMs);
            expect(hb.atMs).toBeLessThan(expiresMs);
            expect(expiresMs - probedMs).toBe(ttlMs);
            const prevProbed = lastProbedAt.get(offer.checkId);
            if (prevProbed !== undefined) {
              expect(probedMs).toBeGreaterThanOrEqual(prevProbed);
            }
            lastProbedAt.set(offer.checkId, probedMs);
            if (offer.checkId === 'synthetic.rec-a') distinctDigestsA.add(offer.probeDigest);
            if (offer.checkId === 'synthetic.fast-b') distinctDigestsB.add(offer.probeDigest);
          }
        }
        expect(requests.filter((r) => r.status === 409)).toEqual([]);
        expect(distinctDigestsA.size).toBeGreaterThanOrEqual(2);
        expect(distinctDigestsB.size).toBeGreaterThanOrEqual(2);

        const renews = requests.filter((r) => r.path.includes('renew'));
        expect(renews.length).toBeGreaterThanOrEqual(6);
        expect(renews.every((r) => r.status === 200)).toBe(true);
        let prevRenewMs = reg.atMs;
        for (const [idx, renew] of renews.entries()) {
          expect(renew.atMs - prevRenewMs, `renew ${idx} gap`).toBeLessThanOrEqual(20_000);
          prevRenewMs = renew.atMs;
        }
        expect(h.clock.now().getTime() - prevPresenceMs).toBeLessThanOrEqual(20_000);

        // Prompt withdrawal of B leaves no stale B offer while renewals continue.
        bHealthy = false;
        let sawWithdrawal = false;
        for (let s = 1; s <= 20; s++) {
          h.clock.advanceMs(1_000);
          if (h.clock.now().getTime() >= aFinishAt) {
            while (pendingA.length > 0) pendingA.shift()!();
            aFinishAt = Infinity;
          }
          await runner.step();
          const lastHb = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat').at(-1)!;
          const ids = (lastHb.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId);
          if (lastHb.atMs > prevPresenceMs && !ids.includes('synthetic.fast-b')) {
            sawWithdrawal = true;
            expect(lastHb.status).toBe(200);
            break;
          }
        }
        expect(sawWithdrawal).toBe(true);
        expect(runner.contributorStatus().busySlots).toBe(1);
      } finally {
        while (pendingA.length > 0) pendingA.shift()!();
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
    15_000,
  );

  it.each([
    { kind: 'memory' as const, mode: 'empty' as const },
    { kind: 'sqlite' as const, mode: 'empty' as const },
    { kind: 'memory' as const, mode: 'active' as const },
    { kind: 'sqlite' as const, mode: 'active' as const },
  ])(
    'bounds retry loop on persistent HTTP 503 heartbeat outage and recovers cleanly ($mode catalog, $kind)',
    async ({ kind, mode }) => {
      const h = await runnerHarness(kind);
      let outageActive = true;
      let outageHeartbeats = 0;
      let recoveredHeartbeats = 0;
      let recoveredOffers: Array<{ checkId: string }> = [];
      let wakeProbeResolve: (() => void) | undefined;
      let probeCalls = 0;
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path === '/v1/shared/hosts/register') {
          return false;
        }
        if (path === '/v1/shared/hosts/heartbeat') {
          if (outageActive) {
            outageHeartbeats += 1;
            response.writeHead(503, { 'content-type': 'text/plain' });
            response.end('service unavailable');
            return true;
          }
          const upstream = await fetch(h.baseUrl + path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.contributor}`,
            },
            body: JSON.stringify(body),
          });
          const text = await upstream.text();
          if (upstream.status === 200) {
            recoveredHeartbeats += 1;
            recoveredOffers = (body.readiness as Array<{ checkId: string }>) ?? [];
          }
          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(text);
          return true;
        }
        return false;
      });

      const registry: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.outage-a': { executablePath: '/usr/bin/env', args: ['outage-a'] },
        },
        executors: new Set(['exec.outage-a']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => {
            probeCalls += 1;
            if (mode === 'active' && probeCalls === 2) {
              await new Promise<void>((resolve) => {
                wakeProbeResolve = resolve;
              });
            }
            return okOutcome(`outage-${probeCalls}`);
          }),
        },
      };
      const manifests =
        mode === 'active'
          ? [
              validateApprovedProfileManifest(
                buildManifest({
                  checkId: 'synthetic.outage-a',
                  probeRef: 'probe.outage-a',
                  executorRef: 'exec.outage-a',
                  resourceBounds: {
                    timeoutMs: 25_000,
                    memoryMb: 256,
                    cpus: 1,
                    pidsLimit: 32,
                    maxOutputBytes: 4096,
                  },
                }),
                registry,
              ),
            ]
          : [];
      if (manifests.length > 0) {
        await installVerificationPolicy(h, manifests);
      }

      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map(manifests.map((m) => [m.checkId, m])),
            registry,
            ttlMs: 30_000,
          },
        },
      );

      const controller = new AbortController();
      let runPromise: Promise<void> | undefined;
      try {
        // Register cleanly first, then advance past the presence interval so the first run() turn fails with 503.
        h.clock.advanceMs(1_000);
        await runner.step();
        h.clock.advanceMs(15_000);

        runPromise = runner.run(controller.signal);
        const probeWaitEnd = Date.now() + 150;
        while (mode === 'active' && !wakeProbeResolve && Date.now() < probeWaitEnd) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        if (mode === 'active') expect(wakeProbeResolve).toBeDefined();
        // Even if an in-flight probe completes and triggers wakeReadinessSupervisor during outage backoff, do not spin.
        if (wakeProbeResolve) {
          wakeProbeResolve();
          wakeProbeResolve = undefined;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));

        // Unbounded spin would hit 10+ requests in ~30ms; healthy bounded backoff makes just 2 transport attempts.
        expect(outageHeartbeats).toBeLessThanOrEqual(2);
        expect(outageHeartbeats).toBeGreaterThanOrEqual(1);

        // Restore coordinator 200 responses and verify prompt recovery on the next poll cycle.
        outageActive = false;
        h.clock.advanceMs(1_000);
        const deadline = Date.now() + 2_500;
        while (recoveredHeartbeats === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(recoveredHeartbeats).toBeGreaterThanOrEqual(1);
        expect(runner.events.some((e) => e.event === 'supervisor_error')).toBe(true);
        if (mode === 'active') {
          expect(recoveredOffers.map((o) => o.checkId)).toEqual(['synthetic.outage-a']);
        } else {
          expect(recoveredOffers).toEqual([]);
        }
      } finally {
        if (wakeProbeResolve) wakeProbeResolve();
        controller.abort();
        await runPromise?.catch(() => {});
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    },
    10_000,
  );
});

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

describe.skipIf(!REAL_SANDBOX_AVAILABLE)(
  'B3b linux-cgroup-bwrap-v1 real-runtime acceptance',
  () => {
    it.each(['memory', 'sqlite'] as const)(
      'SharedRunner.run wakes on real isolated async Node smoke probes with 1s TTL and keeps fresh offers (%s)',
      async (kind) => {
        const h = await runnerHarness(kind);
        const fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-b3b-real-')));
        const scratchBase = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-b3b-scratch-')));
        const requests: Array<{ path: string; body: Record<string, unknown>; status: number }> = [];
        const proxy = await coordinatorProxy(h, async (path, body, response) => {
          if (path === '/v1/shared/hosts/register' || path === '/v1/shared/hosts/heartbeat') {
            const upstream = await fetch(h.baseUrl + path, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${tokens.contributor}`,
              },
              body: JSON.stringify(body),
            });
            const text = await upstream.text();
            requests.push({ path, body, status: upstream.status });
            response.writeHead(upstream.status, { 'content-type': 'application/json' });
            response.end(text);
            return true;
          }
          return false;
        });

        const scriptPath = join(fixtureDir, 'smoke.mjs');
        writeFileSync(
          scriptPath,
          [
            "import { createHash } from 'node:crypto';",
            "import { readFileSync } from 'node:fs';",
            "const stdin = JSON.parse(readFileSync(0, 'utf8'));",
            "const digest = createHash('sha256').update(JSON.stringify(stdin.inputs)).digest('hex');",
            'process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));',
          ].join('\n'),
          'utf8',
        );
        chmodSync(scriptPath, 0o600);

        const registry: ApprovedProbeHandlerRegistry = {
          probes: {
            'probe.real-a': {
              executablePath: process.execPath,
              args: [scriptPath],
              readOnlyFiles: [scriptPath],
            },
            'probe.real-b': {
              executablePath: process.execPath,
              args: [scriptPath],
              readOnlyFiles: [scriptPath],
            },
          },
          executors: new Set(['exec.real-a', 'exec.real-b']),
          sandboxBoundaries: {
            [SANDBOX_ID]: createLinuxCgroupBwrapBoundary(SANDBOX_ID),
          },
        };
        const manifests = [
          validateApprovedProfileManifest(
            buildManifest({
              checkId: 'synthetic.real-a',
              probeRef: 'probe.real-a',
              executorRef: 'exec.real-a',
              resourceBounds: {
                timeoutMs: 5_000,
                memoryMb: 256,
                cpus: 1,
                pidsLimit: 64,
                maxOutputBytes: 4096,
              },
            }),
            registry,
          ),
          validateApprovedProfileManifest(
            buildManifest({
              checkId: 'synthetic.real-b',
              probeRef: 'probe.real-b',
              executorRef: 'exec.real-b',
              resourceBounds: {
                timeoutMs: 5_000,
                memoryMb: 256,
                cpus: 1,
                pidsLimit: 64,
                maxOutputBytes: 4096,
              },
            }),
            registry,
          ),
        ];
        await installVerificationPolicy(h, manifests);

        const prevNow = h.clock.now.bind(h.clock);
        h.clock.now = () => new Date();
        const runner = new SharedRunner(
          { ...h.config, coordinatorUrl: proxy.url },
          {
            verificationReadiness: {
              catalog: new Map(manifests.map((m) => [m.checkId, m])),
              registry,
              ttlMs: 1_000,
              scratchBaseDir: scratchBase,
            },
          },
        );

        const controller = new AbortController();
        const runPromise = runner.run(controller.signal);
        try {
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          controller.abort();
          await runPromise;

          const reg = requests.find((r) => r.path === '/v1/shared/hosts/register')!;
          expect(reg.status).toBe(200);
          expect((reg.body.readiness as Array<{ checkId: string }>).map((o) => o.checkId)).toEqual([
            'synthetic.real-a',
            'synthetic.real-b',
          ]);

          const hbs = requests.filter((r) => r.path === '/v1/shared/hosts/heartbeat');
          expect(hbs.length).toBeGreaterThanOrEqual(2);
          const freshA = new Set<string>();
          const freshB = new Set<string>();
          for (const [idx, hb] of hbs.entries()) {
            expect(hb.status, `hb ${idx}`).toBe(200);
            const offers = hb.body.readiness as Array<{ checkId: string; probeDigest: string }>;
            expect(offers.length, `hb ${idx} must be non-empty`).toBeGreaterThan(0);
            for (const offer of offers) {
              if (offer.checkId === 'synthetic.real-a') freshA.add(offer.probeDigest);
              if (offer.checkId === 'synthetic.real-b') freshB.add(offer.probeDigest);
            }
          }
          expect(freshA.size).toBeGreaterThanOrEqual(2);
          expect(freshB.size).toBeGreaterThanOrEqual(2);
        } finally {
          controller.abort();
          await runPromise.catch(() => {});
          h.clock.now = prevNow;
          await runner.stop();
          await proxy.close();
          await h.close();
          rmSync(fixtureDir, { recursive: true, force: true });
          rmSync(scratchBase, { recursive: true, force: true });
        }
      },
      30_000,
    );
  },
);
