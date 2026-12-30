import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Protocol } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { inProcessApp } from '../helpers/in-process-fetch';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import { coordinationHarness, type Assignment } from '../helpers/shared-026.coordination';

type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  config: RunnerConfiguration;
  bearer: string;
  now: () => number;
  initialized: boolean;
  heartbeatAt: number;
  session: { sessionId: string; generation: number; roles: string[] };
  jobs: Map<string, Job>;
  seen: Set<string>;
  startExecution: SharedRunner['startExecution'];
  call: SharedRunner['call'];
  verifyArtifacts: SharedRunner['verifyArtifacts'];
  cancel: SharedRunner['cancel'];
}
const roots: string[] = [];
const runners: SharedRunner[] = [];
const cleanups: Array<() => Promise<void>> = [];
const execute = promisify(execFile);

async function fixture(kind: 'qa' | 'review', transport: 'cli' | 'mcp', output: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-configured-rejection-')));
  roots.push(root);
  await execute('git', ['init', '-b', 'fixture'], { cwd: root });
  await execute('git', ['config', 'postbox.repositoryId', '20'], { cwd: root });
  const providerFile = join(root, 'provider.mjs');
  await writeFile(
    providerFile,
    transport === 'cli'
      ? `import { writeSync } from 'node:fs'; writeSync(1, ${JSON.stringify(output)});`
      : 'setInterval(() => {}, 1000);',
  );
  // Keep the real process/transport lifecycle, with the MCP response supplied
  // locally so these focused regressions do not depend on protocol I/O.
  if (transport === 'mcp')
    vi.spyOn(Client.prototype, 'connect').mockImplementation(async function (
      this: Client,
      providerTransport,
    ) {
      await Protocol.prototype.connect.call(this, providerTransport);
    });
  const callTool =
    transport === 'mcp'
      ? vi.spyOn(Client.prototype, 'callTool').mockResolvedValue({
          content: [{ type: 'text', text: output }],
        })
      : undefined;
  const now = Date.parse('2026-12-24T00:00:00.000Z');
  const role = kind === 'qa' ? 'qa' : 'reviewer';
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope-1',
    hostId: 'host-1',
    agentId: 'agent-1',
    maxConcurrent: 1,
    capabilities: [],
    artifactOrigins: [],
    workspaces: [{ id: 'workspace-1', root, repositoryId: '20', isolation: 'isolated' }],
    profiles: [
      {
        role,
        provider: 'codex',
        transport,
        executable: process.execPath,
        args: [providerFile],
        allowedEnvKeys: [],
        ...(transport === 'mcp' ? { toolName: 'execute' } : {}),
      },
    ],
  };
  const runner = new SharedRunner(config, { now: () => now });
  runners.push(runner);
  const internal = runner as unknown as Internals;
  internal.initialized = true;
  internal.heartbeatAt = now;
  internal.session = { sessionId: 'session-1', generation: 1, roles: [role] };
  const job: Job = {
    assignment: {
      assignmentId: 'assignment-1',
      kind,
      runId: 'run-1',
      taskId: 'task-1',
      attempt: 0,
      memberId: 'member-1',
      sessionId: 'session-1',
      generation: 1,
      workspaceId: 'workspace-1',
      processInstanceId: 'process-1',
      leaseExpiresAt: '2026-12-24T01:00:00.000Z',
      renewBy: '2026-12-24T00:30:00.000Z',
      noProgressDeadlineAt: '2026-12-24T01:00:00.000Z',
      continuousDeadlineAt: '2026-12-24T01:00:00.000Z',
      leaseRevision: 0,
      token: 't'.repeat(43),
      progressSequence: 0,
      context: 'Verify the assigned work.',
      requiredChecks: ['test'],
      artifacts: [],
      ...(kind === 'qa'
        ? { reviewedIntegrationSha: 'a'.repeat(40) }
        : { sourceDigest: 'a'.repeat(64) }),
    },
    invitation: {
      messageId: 'message-1',
      correlationId: 'correlation-1',
      scopeId: config.scopeId,
      runId: 'run-1',
      kind: kind === 'qa' ? 'qa_available' : 'review_available',
      ...(kind === 'review' ? { checksDigest: 'b'.repeat(64) } : {}),
    },
    profile: config.profiles[0]!,
    workspace: config.workspaces[0]!,
    starting: false,
    live: false,
    waiting: false,
    fenced: false,
    done: false,
    acknowledged: true,
    renewSequence: 0,
    controller: new AbortController(),
  };
  internal.jobs.set(job.assignment.assignmentId, job);
  vi.spyOn(internal, 'verifyArtifacts').mockResolvedValue(undefined);
  const failures: Record<string, unknown>[] = [];
  let loseReply = false;
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation, body) => {
    if (operation === 'status')
      return {
        runId: job.assignment.runId,
        scopeId: config.scopeId,
        state: kind === 'qa' ? 'reviewing' : 'executing',
        tasks: [{ taskId: 'task-1', attempt: 0, sourceDigest: job.assignment.sourceDigest }],
        leases: [{ ...job.assignment, state: 'active' }],
        ...(kind === 'qa'
          ? { qaState: 'in_qa', qaAttempt: 0, reviewedIntegrationSha: 'a'.repeat(40) }
          : {}),
      };
    if (operation === 'inbox') return { deliveries: [] };
    if (operation === 'assignment_failure') {
      expect(job.live).toBe(false);
      expect(job.child).toBeDefined();
      expect(job.child!.exitCode !== null || job.child!.signalCode !== null).toBe(true);
      failures.push(structuredClone(body));
      if (loseReply) {
        loseReply = false;
        throw new Error('failure receipt lost');
      }
      return {
        assignmentId: body.assignmentId,
        requestId: body.requestId,
        failureClass: body.failureClass,
        replacementInvitationMessageId: 'replacement-1',
        retryCost: 0,
        ...(kind === 'qa'
          ? {
              kind,
              qaAttempt: body.qaAttempt,
              reviewedIntegrationSha: body.reviewedIntegrationSha,
            }
          : {
              kind,
              taskId: body.taskId,
              attempt: body.attempt,
              sourceDigest: body.sourceDigest,
              checksDigest: body.checksDigest,
            }),
      };
    }
    throw new Error(`unexpected coordinator operation: ${operation}`);
  });
  return {
    runner,
    internal,
    job,
    call,
    failures,
    callTool,
    loseNextReply: () => {
      loseReply = true;
    },
    run: async () => {
      internal.startExecution(job);
      await runner.settle();
    },
  };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.each(['cli', 'mcp'] as const)(
  'configured %s against actual shared routes',
  (transport) => {
    async function listenerFixture(poolCoordinator: boolean) {
      const h = await coordinationHarness('memory', false, { inProcess: true });
      cleanups.push(h.close);
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      expect(
        (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
      ).toBe(200);
      const invitation = (await h.inbox('b', 'reviewer'))[0]!;
      const claimed = await h.claim('b', invitation, 'review');
      expect(claimed.status).toBe(200);
      const app = poolCoordinator ? buildApp(h.services) : h.app;
      const route = inProcessApp(app);
      cleanups.push(async () => {
        route.close();
        if (poolCoordinator) await app.close();
      });
      if (poolCoordinator) {
        registerPoolJoinRoutes(
          app,
          new PoolInvitesService({
            coordinatorUrl: route.origin,
            binaryBaseUrl: 'https://artifacts.invalid',
            clock: h.clock,
            store: h.store,
            bus: h.services.bus,
            wakeup: h.services.wakeup,
            shared: h.shared,
            verifyGitHubIdentity: async () => null,
          }),
        );
        await app.ready();
      }
      const f = await fixture('review', transport, '{');
      f.call.mockRestore();
      const calls = vi.spyOn(f.internal, 'call');
      f.internal.config.coordinatorUrl = route.origin;
      f.internal.config.scopeId = 'scope';
      f.internal.bearer = tokens.other;
      f.internal.now = () => h.clock.now().getTime();
      f.internal.heartbeatAt = h.clock.now().getTime();
      f.internal.session = h.b as unknown as Internals['session'];
      f.job.assignment = claimed.body as unknown as Job['assignment'];
      f.job.acknowledged = false;
      f.job.invitation = {
        ...f.job.invitation,
        ...invitation,
        scopeId: 'scope',
      } as Job['invitation'];
      f.job.workspace.id = f.job.assignment.workspaceId;
      f.internal.jobs.clear();
      f.internal.jobs.set(f.job.assignment.assignmentId, f.job);
      f.internal.seen.add(invitation.messageId);
      const assignment = () =>
        h.store
          .getSharedRun(tenant, h.runId)!
          .coordination!.assignments.find(
            ({ assignmentId }) => assignmentId === f.job.assignment.assignmentId,
          )!;
      return { ...f, h, calls, assignment };
    }

    it('stops unsupported failure reports and reconciles expired standard-listener leases', async () => {
      const f = await listenerFixture(false);
      await f.run();
      expect(f.job.child).toBeDefined();
      expect(f.job.child!.exitCode !== null || f.job.child!.signalCode !== null).toBe(true);
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({
          event: 'provider_result_rejected',
          reason: expect.stringMatching(/JSON/),
        }),
      );
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({ event: 'report_unknown_or_rejected', code: 'NOT_FOUND' }),
      );
      expect(f.job.pending).toBeUndefined();
      expect(f.assignment().state).toBe('active');
      expect(f.runner.contributorStatus().busySlots).toBe(1);
      await f.runner.step();
      await f.runner.step();
      expect(
        f.calls.mock.calls.filter(([operation]) => operation === 'assignment_failure'),
      ).toHaveLength(1);
      expect(f.runner.contributorStatus().busySlots).toBe(1);

      // Keep host authority current while allowing this unrenewed process lease to expire.
      f.h.clock.advanceMs(
        Date.parse(f.job.assignment.leaseExpiresAt) - f.h.clock.now().getTime() - 1,
      );
      expect(
        (
          await f.h.request(
            'heartbeat',
            {
              ...envelope('before-rejected-lease-expiry'),
              scopeId: 'scope',
              sessionId: f.job.assignment.sessionId,
              generation: f.job.assignment.generation,
              activity: 'Supervising configured jobs',
            },
            tokens.other,
          )
        ).status,
      ).toBe(200);
      f.h.clock.advanceMs(2);
      await f.runner.step();
      expect(f.job.fenced).toBe(true);
      expect(f.runner.contributorStatus().busySlots).toBe(0);
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({ event: 'overnight_lease_inactive', state: 'suspect' }),
      );
      expect(
        f.calls.mock.calls.filter(([operation]) => operation === 'assignment_failure'),
      ).toHaveLength(1);
      expect(f.assignment().state).toBe('suspect');
      expect(f.assignment().failure).toBeUndefined();
    });

    it('reports the same local rejection through the pool-coordinator failure route', async () => {
      const f = await listenerFixture(true);
      await f.run();
      expect(
        f.calls.mock.calls.filter(([operation]) => operation === 'assignment_failure'),
      ).toHaveLength(1);
      expect(f.job.pending).toBeUndefined();
      expect(f.job.done).toBe(true);
      expect(f.runner.contributorStatus().busySlots).toBe(0);
      expect(f.assignment()).toMatchObject({
        state: 'fenced',
        failure: { failureClass: 'execution_rejected', localCessationConfirmed: true },
      });
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({ event: 'assignment_failed' }),
      );
    });
  },
);

it.each(['qa', 'review'] as const)('reports a configured CLI %s process failure', async (kind) => {
  const f = await fixture(kind, 'cli', '');
  f.job.profile.args = ['-e', 'process.exit(7)'];
  await f.run();
  expect(f.failures).toMatchObject([{ kind, localCessationConfirmed: true }]);
  expect(f.job.child?.exitCode).toBe(7);
  expect(f.job.done).toBe(true);
});

it('confirms MCP process cancellation even when protocol close rejects', async () => {
  const f = await fixture('qa', 'mcp', '{');
  vi.spyOn(Client.prototype, 'close').mockRejectedValueOnce(new Error('protocol close failed'));
  await f.run();
  expect(f.failures).toMatchObject([{ kind: 'qa', localCessationConfirmed: true }]);
  expect(f.job.done).toBe(true);
});

it('waits for delayed MCP cessation before retrying the rejected execution report', async () => {
  const f = await fixture('qa', 'mcp', '{');
  const close = vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
  const cancel = vi.spyOn(f.internal, 'cancel').mockImplementation(async (job) => {
    job.live = false;
  });
  try {
    await f.run();
    await f.runner.step();
    expect(f.job.child?.exitCode).toBeNull();
    expect(f.job.child?.signalCode).toBeNull();
    expect(f.failures).toEqual([]);
    expect(f.job.pending).toBeUndefined();
    expect(f.job.done).toBe(false);
  } finally {
    close.mockRestore();
    cancel.mockRestore();
  }
  await f.internal.cancel(f.job, false);
  await f.runner.step();
  await f.runner.settle();
  expect(f.failures).toMatchObject([{ kind: 'qa', localCessationConfirmed: true }]);
  expect(f.job.done).toBe(true);
  expect(f.runner.events.filter(({ event }) => event === 'provider_started')).toHaveLength(1);
});

describe.each(['cli', 'mcp'] as const)('configured %s rejection settlement', (transport) => {
  it.each([
    ['qa', 'malformed JSON', '{'],
    ['qa', 'invalid QA evidence', '{"verdict":"QA_PASS"}'],
    ['review', 'malformed JSON', '{'],
    ['review', 'invalid review evidence', '{"decision":"SHIP"}'],
  ] as const)('reports %s %s after confirmed provider cessation', async (kind, _label, output) => {
    const f = await fixture(kind, transport, output);
    await f.run();
    expect(f.failures).toMatchObject([
      {
        assignmentId: 'assignment-1',
        kind,
        failureClass: 'execution_rejected',
        localCessationConfirmed: true,
      },
    ]);
    expect(f.job.pending).toBeUndefined();
    expect(f.job.done).toBe(true);
    expect(f.runner.events).toContainEqual(
      expect.objectContaining({
        event: 'provider_result_rejected',
        reason:
          output === '{'
            ? expect.stringMatching(/JSON/)
            : kind === 'qa'
              ? expect.stringContaining('QaSubmitInput')
              : 'review source mismatch',
      }),
    );
    if (f.callTool)
      expect(f.callTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'execute' }),
        undefined,
        expect.any(Object),
      );
    expect(
      f.call.mock.calls.some(([operation]) =>
        ['qa_submit', 'review', 'outcome'].includes(operation),
      ),
    ).toBe(false);
  });

  it('retries a lost failure receipt without restarting the provider', async () => {
    const f = await fixture('qa', transport, '{');
    f.loseNextReply();
    await f.run();
    expect(f.job.pending?.operation).toBe('assignment_failure');
    expect(f.job.done).toBe(false);
    await f.runner.step();
    await f.runner.settle();
    expect(f.failures).toHaveLength(2);
    expect(f.failures[1]).toEqual(f.failures[0]);
    expect(f.job.done).toBe(true);
    expect(f.runner.events.filter(({ event }) => event === 'provider_started')).toHaveLength(1);
  });
});
