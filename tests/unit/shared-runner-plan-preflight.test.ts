import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidProviderOutcome } from '../../src/adapters/providers/runtime';
import type { ProviderDriver, ProviderTurnResult } from '../../src/adapters/providers/types';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlot, WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import type { PeerRelationKind } from '../../src/domain/cross-crew';
import type { SharedPlannerProposal } from '../../src/domain/shared';

const roots: string[] = [];
const runners: SharedRunner[] = [];
const baseSha = 'a'.repeat(40);
type TestJob = Parameters<SharedRunner['startExecution']>[0];
type DeclarationLevel = 'proposal' | 'task';
interface RunnerInternals {
  initialized: boolean;
  heartbeatAt: number;
  session: { sessionId: string; generation: number; roles: string[] };
  jobs: Map<string, TestJob>;
  pool: WorktreeSlotPool;
  turnkeyDrivers: Map<string, ProviderDriver>;
  call: SharedRunner['call'];
  prepareTurnkeyRun: SharedRunner['prepareTurnkeyRun'];
  startExecution: SharedRunner['startExecution'];
  reportResult: SharedRunner['reportResult'];
  turnkeyPrompt: SharedRunner['turnkeyPrompt'];
}

function proposal(): SharedPlannerProposal {
  const task = {
    key: 'implement',
    title: 'Implement the change',
    description: 'Update the source and regression tests.',
    dependsOn: [],
    substantial: true,
    integration: false,
    role: 'worker' as const,
    capabilities: [],
    reviewCapabilities: [],
  };
  return {
    tasks: [task, { ...task, key: 'integrate', dependsOn: [task.key], integration: true }],
  };
}

function proposalWithTaskCount(count: number): SharedPlannerProposal {
  const task = proposal().tasks[0]!;
  return {
    tasks: Array.from({ length: count }, (_, index) => ({
      ...task,
      key: `task-${index}`,
      dependsOn: index === 0 ? [] : [`task-${index - 1}`],
      integration: index === count - 1,
    })),
  };
}

function withRelation(kind: PeerRelationKind, level: DeclarationLevel): SharedPlannerProposal {
  const value = proposal();
  const declaration = level === 'proposal' ? value : value.tasks[1]!;
  declaration.peerRelations = [{ kind, targetRunId: 'peer-run', reason: 'Declared intent' }];
  return value;
}

function completed(value: SharedPlannerProposal): ProviderTurnResult {
  return { kind: 'completed', sessionId: null, outcome: { ...value } };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-plan-preflight-')));
  roots.push(root);
  const now = Date.parse('2026-12-24T00:00:00.000Z');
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
        role: 'planner',
        provider: 'codex',
        transport: 'cli',
        executable: process.execPath,
        args: [],
        allowedEnvKeys: [],
      },
    ],
  };
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>(async () => completed(proposal()));
  const driver: ProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
  const runner = new SharedRunner(config, {
    now: () => now,
    turnkey: {
      driver,
      postboxHome: join(root, 'pool'),
      repoScope: 'owner/repo',
      remoteUrl: join(root, 'remote.git'),
      loadCharter: async () => null,
    },
  });
  runners.push(runner);
  const internal = runner as unknown as RunnerInternals;
  internal.turnkeyDrivers.set(driver.id, driver);
  internal.initialized = true;
  internal.heartbeatAt = now;
  internal.session = { sessionId: 'session-1', generation: 1, roles: ['planner'] };
  const job: TestJob = {
    assignment: {
      assignmentId: 'assignment-1',
      kind: 'planning',
      runId: 'run-1',
      planningAttempt: 0,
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
      token: 'fixture-token',
      progressSequence: 0,
      context: 'Plan the requested source and regression test changes.',
      requiredChecks: ['test'],
      artifacts: [],
      designAuthorization: {
        receiptId: 'design-receipt',
        manifestDigest: 'b'.repeat(64),
        registryRevision: 1,
        scopeId: config.scopeId,
        runId: 'run-1',
        designRunId: 'design-run',
        designTaskId: 'design-task',
        designTaskAttempt: 0,
        reviewerMemberId: 'reviewer-1',
        decision: 'SHIP',
      },
    },
    invitation: {
      messageId: 'message-1',
      correlationId: 'correlation-1',
      scopeId: config.scopeId,
      runId: 'run-1',
      kind: 'planning_available',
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
  const slot: WorktreeSlot = {
    tenantId: config.scopeId,
    runId: job.assignment.runId,
    taskId: job.assignment.runId,
    attempt: 0,
    leaseId: 'slot-lease',
    path: root,
    repositoryPath: root,
    role: 'worker',
    branch: 'fixture',
    baseSha,
    reviewedSha: null,
  };
  // Exercise execution, correction, and submission; replace only external I/O.
  vi.spyOn(internal.pool, 'claimWork').mockResolvedValue(slot);
  vi.spyOn(internal.pool, 'verifySlot').mockResolvedValue(undefined);
  vi.spyOn(internal.pool, 'release').mockResolvedValue(null);
  vi.spyOn(internal, 'prepareTurnkeyRun').mockResolvedValue({
    crewRunId: slot.runId,
    tenantId: slot.tenantId,
    baseBranch: 'fixture',
    baseSha,
    integrationBranch: 'fixture',
    integrationSha: baseSha,
    updatedAt: new Date(now).toISOString(),
  });
  const reportResult = vi.spyOn(internal, 'reportResult');
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation) => {
    if (operation === 'status') {
      return {
        runId: job.assignment.runId,
        scopeId: config.scopeId,
        state: 'planning',
        revision: 1,
        tasks: [],
        leases: [{ ...job.assignment, state: 'active' }],
      };
    }
    if (operation === 'inbox') return { deliveries: [] };
    if (operation === 'heartbeat') return {};
    if (operation === 'plan') return { runId: job.assignment.runId };
    throw new Error(`unexpected coordinator operation: ${operation}`);
  });
  return {
    runner,
    internal,
    job,
    slot,
    executeTurn,
    reportResult,
    // The plan coordinator operation is POST /v1/shared/plans.
    plans: () => call.mock.calls.filter(([operation]) => operation === 'plan'),
    start: async () => {
      internal.jobs.set(job.assignment.assignmentId, job);
      internal.startExecution(job);
      await runner.settle();
    },
    retry: async () => {
      await runner.step();
      await runner.settle();
    },
  };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('shared runner initial-plan peer relation preflight', () => {
  it('advertises every supported kind and omits relations for disjoint peer territories', async () => {
    const f = await fixture();
    const prompt = f.internal.turnkeyPrompt(f.job, f.slot);
    expect(prompt).toContain('on the proposal and individual tasks');
    expect(prompt).toContain(
      'kind (sequence, deduplicate, partition, or shared_contract) and targetRunId',
    );
    expect(prompt).toContain('Omit peerRelations when peer runs have disjoint file territories.');
  });

  it.each([
    { kind: 'sequence', level: 'proposal' },
    { kind: 'sequence', level: 'task' },
    { kind: 'deduplicate', level: 'proposal' },
    { kind: 'deduplicate', level: 'task' },
    { kind: 'partition', level: 'proposal' },
    { kind: 'partition', level: 'task' },
    { kind: 'shared_contract', level: 'proposal' },
    { kind: 'shared_contract', level: 'task' },
  ] as const)(
    'preserves valid $level $kind declarations without correction',
    async ({ kind, level }) => {
      const f = await fixture();
      const value = withRelation(kind, level);
      const declaration = level === 'proposal' ? value : value.tasks[1]!;
      declaration.territory = ['src/shared'];
      declaration.contracts = ['shared-interface'];
      const assignment = structuredClone(f.job.assignment);
      f.executeTurn.mockResolvedValueOnce(completed(value));
      await f.start();
      expect(f.executeTurn).toHaveBeenCalledOnce();
      expect(f.reportResult).toHaveBeenCalledOnce();
      expect(f.plans()).toHaveLength(1);
      expect(f.plans()[0]![1]).toMatchObject({
        ...value,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        planningAttempt: assignment.planningAttempt,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      expect(f.job.assignment).toEqual(assignment);
      expect(f.job.planCorrectionUsed).toBeUndefined();
      expect(f.job.guardRetry).toBeUndefined();
      expect(f.job).toMatchObject({ waiting: true, fenced: false, done: false });
    },
  );

  it('preserves exact task and declaration limits with astral text without correction', async () => {
    const f = await fixture();
    const value = proposalWithTaskCount(20);
    const territory = Array.from(
      { length: 32 },
      (_, index) => '😀'.repeat(1023) + String.fromCodePoint(0x4e00 + index),
    );
    const contracts = Array.from(
      { length: 32 },
      (_, index) => '🧩'.repeat(255) + String.fromCodePoint(0x4e00 + index),
    );
    for (const task of value.tasks) task.description = '📝'.repeat(8192);
    for (const declaration of [value, value.tasks[19]!]) {
      declaration.territory = territory;
      declaration.contracts = contracts;
      declaration.peerRelations = [
        { kind: 'partition', targetRunId: 'peer-run', territory, contracts },
      ];
    }
    f.executeTurn.mockResolvedValueOnce(completed(value));

    await f.start();

    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.reportResult).toHaveBeenCalledOnce();
    expect(f.plans()).toHaveLength(1);
    expect(f.plans()[0]![1]).toMatchObject(value);
    expect(f.job.planCorrectionUsed).toBeUndefined();
    expect(f.job.guardRetry).toBeUndefined();
  });

  it('submits exact Unicode title, task ID, relation ID and reason bounds unchanged', async () => {
    const f = await fixture();
    const value = withRelation('shared_contract', 'task');
    const key = '🔑'.repeat(127) + '\udc00';
    value.tasks[0]!.key = key;
    value.tasks[0]!.title = '📝'.repeat(199) + '\ud800';
    value.tasks[1]!.dependsOn = [key];
    const relation = value.tasks[1]!.peerRelations![0]!;
    relation.targetRunId = '🧭'.repeat(127) + '\ud800';
    relation.reason = '🧾'.repeat(2047) + '\udc00';
    const original = structuredClone(value);
    f.executeTurn.mockResolvedValueOnce(completed(value));

    await f.start();

    expect(f.executeTurn).toHaveBeenCalledOnce();
    expect(f.reportResult).toHaveBeenCalledOnce();
    expect(f.plans()).toHaveLength(1);
    expect(f.plans()[0]![1]).toMatchObject(original);
    expect(value).toStrictEqual(original);
    expect(f.job.planCorrectionUsed).toBeUndefined();
    expect(f.job.guardRetry).toBeUndefined();
    expect(f.job).toMatchObject({ waiting: true, fenced: false });
  });

  it.each([
    { field: 'title', path: '/tasks/0/title', bound: 200 },
    { field: 'key', path: '/tasks/0/key', bound: 128 },
    { field: 'targetRunId', path: '/tasks/1/peerRelations/0/targetRunId', bound: 128 },
    { field: 'reason', path: '/tasks/1/peerRelations/0/reason', bound: 2048 },
  ] as const)(
    'corrects $field at one Unicode code point above its bound before writing',
    async ({ field, path, bound }) => {
      const f = await fixture();
      const invalid = withRelation('shared_contract', 'task');
      const marker = 'provider-raw-marker';
      const unit = field === 'reason' ? '\ud800' : '😀';
      const text = marker + unit.repeat(bound + 1 - marker.length);
      if (field === 'key' || field === 'title') invalid.tasks[0]![field] = text;
      else invalid.tasks[1]!.peerRelations![0]![field] = text;
      if (field === 'key') invalid.tasks[1]!.dependsOn = [text];
      f.executeTurn.mockResolvedValueOnce(completed(invalid));

      await f.start();

      expect(f.reportResult).not.toHaveBeenCalled();
      expect(f.plans()).toHaveLength(0);
      expect(f.job.pending).toBeUndefined();
      expect(f.job).toMatchObject({
        planCorrectionUsed: true,
        guardRetry: { code: 'INVALID_INITIAL_PLAN' },
        fenced: false,
        waiting: false,
      });
      const feedback = f.job.guardRetry!.feedback!;
      expect(feedback).toContain(path);
      expect(feedback).toContain(String(bound));
      expect(feedback).toContain('Unicode code points');
      expect(feedback.length).toBeLessThanOrEqual(512);
      expect(feedback).not.toContain(marker);
      expect(JSON.stringify(f.runner.events)).not.toContain(marker);

      await f.retry();

      expect(f.executeTurn).toHaveBeenCalledTimes(2);
      expect(f.executeTurn.mock.calls[1]![0].prompt).toContain(feedback);
      expect(f.executeTurn.mock.calls[1]![0].prompt).not.toContain(marker);
      expect(f.plans()).toHaveLength(1);
      expect(f.job).toMatchObject({ fenced: false, waiting: true });
    },
  );
  const invalidCases: Array<{
    name: string;
    invalidate: (value: SharedPlannerProposal) => void;
  }> = [
    {
      name: 'duplicate task keys',
      invalidate: (value) => {
        value.tasks[1]!.key = value.tasks[0]!.key;
      },
    },
    {
      name: 'unknown dependencies',
      invalidate: (value) => {
        value.tasks[1]!.dependsOn = ['missing'];
      },
    },
    {
      name: 'cyclic dependencies',
      invalidate: (value) => {
        value.tasks[0]!.dependsOn = [value.tasks[1]!.key];
      },
    },
    {
      name: 'missing integration task',
      invalidate: (value) => {
        value.tasks[1]!.integration = false;
      },
    },
    {
      name: 'multiple integration tasks',
      invalidate: (value) => {
        value.tasks[0]!.integration = true;
      },
    },
    {
      name: 'disconnected integration task',
      invalidate: (value) => {
        value.tasks[1]!.dependsOn = [];
      },
    },
    {
      name: 'invalid capability schema',
      invalidate: (value) => {
        value.tasks[1]!.capabilities = [''];
      },
    },
    {
      name: 'more than 20 tasks',
      invalidate: (value) => {
        value.tasks = proposalWithTaskCount(21).tasks;
      },
    },
    {
      name: 'task description above 8192 code points',
      invalidate: (value) => {
        value.tasks[1]!.description = '📝'.repeat(8193);
      },
    },
    ...(['proposal', 'task'] as const).flatMap((level) => [
      {
        name: `glob in ${level} territory`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.territory = ['src/shared/**'];
        },
      },
      {
        name: `glob in ${level} relation territory`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.peerRelations = [
            { kind: 'partition', targetRunId: 'peer-run', territory: ['src/shared/**'] },
          ];
        },
      },
      {
        name: `more than 32 ${level} territory entries`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.territory = Array.from({ length: 33 }, (_, index) => `src/${index}`);
        },
      },
      {
        name: `${level} territory above 1024 code points`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.territory = ['😀'.repeat(1025)];
        },
      },
      {
        name: `invalid ${level} relation kind`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.peerRelations = [
            { kind: 'invalid' as PeerRelationKind, targetRunId: 'peer-run' },
          ];
        },
      },
      {
        name: `empty ${level} relation target`,
        invalidate: (value: SharedPlannerProposal) => {
          const declaration = level === 'proposal' ? value : value.tasks[1]!;
          declaration.peerRelations = [{ kind: 'partition', targetRunId: '' }];
        },
      },
    ]),
  ];

  it.each(invalidCases)(
    'corrects $name before any coordinator plan write',
    async ({ invalidate }) => {
      const f = await fixture();
      const invalid = proposal();
      invalidate(invalid);
      const valid = withRelation('shared_contract', 'task');
      f.executeTurn
        .mockResolvedValueOnce(completed(invalid))
        .mockResolvedValueOnce(completed(valid));
      await f.start();
      expect(f.reportResult).not.toHaveBeenCalled();
      expect(f.plans()).toHaveLength(0);
      expect(f.job.pending).toBeUndefined();
      expect(f.job).toMatchObject({
        planCorrectionUsed: true,
        guardRetry: { code: 'INVALID_INITIAL_PLAN' },
        live: false,
        fenced: false,
        waiting: false,
      });
      await f.retry();
      expect(f.executeTurn).toHaveBeenCalledTimes(2);
      expect(f.executeTurn.mock.calls[1]![0].prompt).toContain('INVALID_INITIAL_PLAN');
      expect(f.reportResult).toHaveBeenCalledOnce();
      expect(f.plans()).toHaveLength(1);
      expect(f.plans()[0]![1]).toMatchObject(valid);
      expect(f.job.guardRetry).toBeUndefined();
    },
  );

  const boundedCases = [
    ...(['proposal', 'task', 'proposal relation', 'task relation'] as const).flatMap((level) => {
      const path = `${level.startsWith('task') ? '/tasks/1' : ''}${level.endsWith('relation') ? '/peerRelations/0' : ''}`;
      return [
        ...[
          '/private/provider-raw-marker',
          '../provider-raw-marker',
          'src/provider-raw-marker/**',
          'C:\\provider-raw-marker',
          'src/provider-raw-marker[abc]',
        ].map((prefix) => ({
          name: `${level} invalid territory ${prefix}`,
          level,
          fields: { territory: [prefix] },
          path: `${path}/territory/0`,
          rule: /relative|prefix|glob/i,
        })),
        ...(['territory', 'contracts'] as const).flatMap((field) => [
          {
            name: `${level} ${field} item limit`,
            level,
            fields: { [field]: Array(33).fill('provider-raw-marker') },
            path: `${path}/${field}`,
            rule: /32/,
          },
          {
            name: `${level} ${field} string limit`,
            level,
            fields: {
              [field]: ['provider-raw-marker' + '😀'.repeat(field === 'territory' ? 1024 : 256)],
            },
            path: `${path}/${field}/0`,
            rule: field === 'territory' ? /1024/ : /256/,
          },
        ]),
      ];
    }),
  ];

  it.each(boundedCases)(
    'gives bounded actionable feedback for $name without leaking provider text',
    async ({ level, fields, path, rule }) => {
      const f = await fixture();
      const invalid = proposal();
      const declaration = level.startsWith('task') ? invalid.tasks[1]! : invalid;
      if (level.endsWith('relation'))
        declaration.peerRelations = [{ kind: 'partition', targetRunId: 'peer-run', ...fields }];
      else Object.assign(declaration, fields);
      f.executeTurn.mockResolvedValueOnce(completed(invalid));

      await f.start();

      expect(f.reportResult).not.toHaveBeenCalled();
      expect(f.plans()).toHaveLength(0);
      expect(f.job.pending).toBeUndefined();
      expect(f.job).toMatchObject({
        planCorrectionUsed: true,
        guardRetry: { code: 'INVALID_INITIAL_PLAN' },
        fenced: false,
        done: false,
        waiting: false,
      });
      const feedback = f.job.guardRetry?.feedback;
      expect(feedback).toEqual(expect.any(String));
      expect(feedback!.length).toBeLessThanOrEqual(512);
      expect(feedback).toContain(path);
      expect(feedback).toMatch(rule);
      expect(feedback).not.toContain('provider-raw-marker');
      expect(JSON.stringify(f.runner.events)).not.toContain('provider-raw-marker');
      expect(f.runner.events.some(({ event }) => event === 'worktree_quarantined')).toBe(false);
      expect(f.internal.pool.release).toHaveBeenCalledWith(f.slot);

      await f.retry();

      expect(f.executeTurn).toHaveBeenCalledTimes(2);
      const prompt = f.executeTurn.mock.calls[1]![0].prompt;
      expect(prompt).toContain('INVALID_INITIAL_PLAN');
      expect(prompt).toContain(feedback!);
      expect(prompt).not.toContain('provider-raw-marker');
      expect(f.plans()).toHaveLength(1);
      expect(f.job).toMatchObject({ fenced: false, waiting: true });
      expect(f.job.pending).toBeUndefined();
    },
  );

  it.each([
    { name: 'task count', path: '/tasks', bound: '20' },
    { name: 'description', path: '/tasks/1/description', bound: '8192' },
  ])('explains the $name bound in correction feedback', async ({ name, path, bound }) => {
    const f = await fixture();
    const invalid = proposal();
    if (name === 'task count') invalid.tasks = proposalWithTaskCount(21).tasks;
    else invalid.tasks[1]!.description = 'provider-raw-marker' + '📝'.repeat(8193);
    f.executeTurn.mockResolvedValueOnce(completed(invalid));
    await f.start();
    expect(f.job.guardRetry?.feedback).toContain(path);
    expect(f.job.guardRetry?.feedback).toContain(bound);
    expect(f.job.guardRetry?.feedback).not.toContain('provider-raw-marker');
    expect(f.reportResult).not.toHaveBeenCalled();
    expect(f.job.pending).toBeUndefined();
    await f.retry();
    expect(f.plans()).toHaveLength(1);
  });

  it('does not echo unexpected provider property names in feedback or events', async () => {
    const f = await fixture();
    const invalid = proposal();
    Object.assign(invalid, { ['provider-raw-marker'.repeat(1000)]: 'provider-raw-marker' });
    f.executeTurn.mockResolvedValueOnce(completed(invalid));
    await f.start();
    expect(f.job.guardRetry?.feedback).toEqual(expect.any(String));
    expect(f.job.guardRetry!.feedback!.length).toBeLessThanOrEqual(512);
    expect(f.job.guardRetry!.feedback).not.toContain('provider-raw-marker');
    expect(JSON.stringify(f.runner.events)).not.toContain('provider-raw-marker');
    expect(f.plans()).toHaveLength(0);
  });

  it.each(['relations', 'graph', 'schema', 'format', 'territory', 'size'] as const)(
    'shares the single correction budget with an initial %s failure',
    async (failure) => {
      const f = await fixture();
      const invalid = proposal();
      if (failure === 'relations') {
        invalid.peerRelations = [{ kind: 'partition', targetRunId: '' }];
      }
      if (failure === 'graph') invalid.tasks[1]!.integration = false;
      if (failure === 'territory')
        invalid.tasks[1]!.peerRelations = [
          { kind: 'partition', targetRunId: 'peer-run', territory: ['src/**'] },
        ];
      if (failure === 'size') invalid.tasks[1]!.description = '📝'.repeat(8193);
      if (failure === 'schema') invalid.tasks[1]!.capabilities = [''];
      if (failure === 'format')
        f.executeTurn.mockRejectedValueOnce(
          new InvalidProviderOutcome('provider-raw-marker'.repeat(1000)),
        );
      else f.executeTurn.mockResolvedValueOnce(completed(invalid));
      const invalidCorrection = withRelation('shared_contract', 'task');
      invalidCorrection.tasks[1]!.dependsOn = ['missing'];
      f.executeTurn.mockResolvedValueOnce(completed(invalidCorrection));

      await f.start();
      expect(f.job.guardRetry).toMatchObject({ code: 'INVALID_INITIAL_PLAN' });
      expect(f.job.guardRetry?.feedback).toEqual(expect.any(String));
      expect(f.job.guardRetry!.feedback!.length).toBeLessThanOrEqual(512);
      expect(f.job.guardRetry!.feedback).not.toContain('provider-raw-marker');
      await f.retry();
      expect(f.executeTurn).toHaveBeenCalledTimes(2);
      expect(f.job.guardRetry).toBeUndefined();
      expect(f.runner.events).toContainEqual(
        expect.objectContaining({
          event: 'provider_result_rejected',
          reason: 'Invalid initial plan after correction',
        }),
      );
      await f.retry();
      expect(f.executeTurn).toHaveBeenCalledTimes(2);
      expect(f.reportResult).not.toHaveBeenCalled();
      expect(f.plans()).toHaveLength(0);
      expect(JSON.stringify(f.runner.events)).not.toContain('provider-raw-marker');
      expect(f.executeTurn.mock.calls[1]![0].prompt).not.toContain('provider-raw-marker');
    },
  );
});
