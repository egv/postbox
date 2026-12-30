import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Protocol } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';

type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  initialized: boolean;
  heartbeatAt: number;
  session: { sessionId: string; generation: number; roles: string[] };
  jobs: Map<string, Job>;
  startExecution: SharedRunner['startExecution'];
  call: SharedRunner['call'];
  verifyArtifacts: SharedRunner['verifyArtifacts'];
  cancel: SharedRunner['cancel'];
}
const roots: string[] = [];
const runners: SharedRunner[] = [];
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
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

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
