import { describe, expect, it, vi } from 'vitest';
import {
  createIdentityRegistry,
  currentAssignments,
  latestMemberActivity,
} from '../../bb-plugin-postbox/member-model';
import { readMemberRuntime, runtimeForMember } from '../../bb-plugin-postbox/member-runtime';

const member = (id: string, role = 'worker', state = 'active') => ({
  id,
  role,
  state,
  bbThreadId: id,
  currentActivity: null,
});
const activity = (id: string, actorId: string, createdAt: string) => ({
  id,
  actorId,
  createdAt,
  kind: 'message',
  role: 'worker',
  taskId: null,
  summary: id,
  detail: null,
});

describe('member identity and history', () => {
  it('retains ordinals across replacements and reordering, with deterministic fresh ties', () => {
    const a = member('01AAAAAAAAZZZZZZZZZZZZZZZZ');
    const b = member('01AAAAAAAA0000000000000000', 'worker', 'finished');
    const registry = createIdentityRegistry();
    registry.update([a], []);
    expect(registry.label(a.id)).toBe('Worker');
    registry.update([b, a], []);
    expect(registry.label(a.id)).toBe('Worker 1');
    expect(registry.label(b.id)).toBe('Worker 2');
    registry.update([a, b], []);
    expect(registry.label(a.id)).toBe('Worker 1');
    const fresh = createIdentityRegistry();
    fresh.update([a, b], []);
    const reordered = createIdentityRegistry();
    reordered.update([b, a], []);
    expect(fresh.label(a.id)).toBe(reordered.label(a.id));
    expect(fresh.label(b.id)).toBe(reordered.label(b.id));
  });
  it('preserves custom roles and honest unknown actors', () => {
    const registry = createIdentityRegistry();
    registry.update([member('x', 'security-auditor')], []);
    expect(registry.label('x')).toBe('Security Auditor');
    expect(registry.actorLabel('missing', 'reviewer')).toContain('missing');
    expect(registry.actorLabel(null, null)).toBe('System');
  });
  it('uses only claimed work and latest timestamped history', () => {
    const tasks = [
      { id: 'a', description: 'Current', state: 'claimed', claimedBy: 'x' },
      { id: 'b', description: 'Finished', state: 'completed', claimedBy: 'x' },
    ];
    expect(currentAssignments(member('x'), tasks).map((t) => t.id)).toEqual(['a']);
    expect(currentAssignments(member('y', 'reviewer'), tasks)).toEqual([]);
    const events = [activity('1', 'x', '2026-01-01'), activity('2', 'x', '2026-02-01')];
    expect(latestMemberActivity('x', events)?.id).toBe('2');
  });
});

describe('native runtime reads', () => {
  it('batches IDs and reads hidden archived and unarchived threads', async () => {
    const list = vi.fn(
      async (_args: {
        includeHidden: boolean;
        limit: number;
        threadIds: readonly string[];
        archived: boolean;
      }) => [],
    );
    const ids = Array.from({ length: 201 }, (_, i) => `thread-${i}`);
    const result = await readMemberRuntime({ list }, [...ids, ids[0]!]);
    expect(list).toHaveBeenCalledTimes(4);
    expect(
      list.mock.calls.every(
        ([args]) => args.includeHidden && args.limit === 200 && args.threadIds.length <= 200,
      ),
    ).toBe(true);
    expect(new Set(list.mock.calls.map(([args]) => args.archived))).toEqual(new Set([true, false]));
    expect(result.get(ids[0]!)).toEqual({ kind: 'missing' });
  });
  it('keeps active execution visible when work is queued', async () => {
    const list = vi.fn(async () => [
      {
        id: 'x',
        archivedAt: null,
        status: 'active' as const,
        runtime: { displayStatus: 'active' as const },
        queuedWork: 'waiting' as const,
        hasPendingInteraction: false,
      },
    ]);
    expect((await readMemberRuntime({ list }, ['x'])).get('x')).toEqual({
      kind: 'observed',
      status: 'running',
      queued: true,
      background: null,
    });
  });
  it('uses native projection and reports background work', async () => {
    const list = vi.fn(async () => [
      {
        id: 'host',
        archivedAt: null,
        status: 'active' as const,
        runtime: { displayStatus: 'waiting-for-host' as const },
        queuedWork: 'none' as const,
        hasPendingInteraction: false,
      },
      {
        id: 'idle',
        archivedAt: null,
        status: 'idle' as const,
        runtime: { displayStatus: 'idle' as const },
        queuedWork: 'none' as const,
        hasPendingInteraction: false,
        activity: {
          activeBackgroundAgentCount: 1,
          activeBackgroundCommandCount: 2,
          activeWorkflowCount: 3,
          activePlanModeCount: 0,
        },
      },
      {
        id: 'archived',
        archivedAt: 1,
        status: 'error' as const,
        runtime: { displayStatus: 'error' as const },
        queuedWork: 'failed' as const,
        hasPendingInteraction: true,
      },
    ]);
    const result = await readMemberRuntime({ list }, ['host', 'idle', 'archived']);
    expect(result.get('host')).toMatchObject({ status: 'starting' });
    expect(result.get('idle')).toMatchObject({
      status: 'idle',
      background: { agents: 1, commands: 2, workflows: 3 },
    });
    expect(result.get('archived')).toMatchObject({ status: 'archived' });
  });
  it('distinguishes partial failures and maps actual states', async () => {
    const list = vi.fn(async (args: { archived: boolean }) => {
      if (args.archived) throw new Error('offline');
      return [
        {
          id: 'x',
          archivedAt: null,
          status: 'active' as const,
          runtime: { displayStatus: 'active' as const },
          queuedWork: 'none' as const,
          hasPendingInteraction: true,
        },
      ];
    });
    const result = await readMemberRuntime({ list }, ['x', 'y']);
    expect(result.get('x')).toEqual({
      kind: 'observed',
      status: 'waiting for input',
      queued: false,
      background: null,
    });
    expect(result.get('y')).toEqual({ kind: 'error' });
    expect(runtimeForMember(member('y'), result)).toBe('unknown');
    expect(
      runtimeForMember({ ...member('z', 'worker', 'spawning'), bbThreadId: null }, result),
    ).toBe('starting');
  });
});

it('renders a bounded accessible overview with full history and linked members', async () => {
  // @ts-expect-error React types are supplied by the plugin's TypeScript project.
  const React = await import('../../bb-plugin-postbox/node_modules/react');
  const { renderToStaticMarkup } =
    // @ts-expect-error React DOM types are supplied by the plugin's TypeScript project.
    await import('../../bb-plugin-postbox/node_modules/react-dom/server');
  // @ts-expect-error The plugin compiles JSX with its own tsconfig.
  const { MemberOverview } = await import('../../bb-plugin-postbox/member-overview');
  const identities = createIdentityRegistry();
  const members = [member('hidden'), { ...member('unlinked'), bbThreadId: null }];
  identities.update(members, []);
  const html = renderToStaticMarkup(
    React.createElement(MemberOverview, {
      members,
      tasks: [],
      events: [activity('detail', 'hidden', '2026-01-01')],
      activityStatus: 'ok',
      identities,
      runtime: new Map(),
      nav: { toThread: vi.fn() },
    }),
  );
  expect(html).toContain('aria-label="Member overview"');
  expect(html).toContain('max-h-[min(38vh,18rem)]');
  expect(html).toContain('overflow-y-auto');
  expect(html).toContain('<button');
  expect(html).toContain('thread unavailable');
  expect(html).toContain('Latest activity:');
  expect(html).toContain('dateTime="2026-01-01"');
});

it('collapses terminal membership separately from idle or running native threads', async () => {
  // @ts-expect-error React types are supplied by the plugin's TypeScript project.
  const React = await import('../../bb-plugin-postbox/node_modules/react');
  const { renderToStaticMarkup } =
    // @ts-expect-error React DOM types are supplied by the plugin's TypeScript project.
    await import('../../bb-plugin-postbox/node_modules/react-dom/server');
  // @ts-expect-error The plugin compiles JSX with its own tsconfig.
  const { MemberOverview } = await import('../../bb-plugin-postbox/member-overview');
  const members = [
    member('dead-idle', 'worker', 'dead'),
    member('finished-running', 'worker', 'finished'),
  ];
  const identities = createIdentityRegistry();
  identities.update(members, []);
  const runtime = new Map([
    ['dead-idle', { kind: 'observed', status: 'idle', queued: false, background: null }],
    ['finished-running', { kind: 'observed', status: 'running', queued: false, background: null }],
  ]);
  const html = renderToStaticMarkup(
    React.createElement(MemberOverview, {
      members,
      tasks: [],
      events: [],
      activityStatus: 'ok',
      runStale: true,
      identities,
      runtime,
      nav: { toThread: vi.fn() },
    }),
  );
  expect(html).toContain('<details');
  expect(html).not.toContain('<details open');
  expect(html).toContain('+2 finished');
  expect(html).toContain('Membership ended');
  expect(html).toContain('Crew data may be out of date');
  expect(html).toContain('Membership finished');
  expect(html).toContain('>idle</span>');
  expect(html).toContain('>running</span>');
});

it('shows the online pool and flags a silent assignment before its lease expires', async () => {
  // @ts-expect-error React types are supplied by the plugin's TypeScript project.
  const React = await import('../../bb-plugin-postbox/node_modules/react');
  const { renderToStaticMarkup } =
    // @ts-expect-error React DOM types are supplied by the plugin's TypeScript project.
    await import('../../bb-plugin-postbox/node_modules/react-dom/server');
  // @ts-expect-error The plugin compiles JSX with its own tsconfig.
  const { MemberOverview } = await import('../../bb-plugin-postbox/member-overview');
  const pulse = {
    phase: 'testing',
    summary: 'Running npm test',
    lastProgressAt: '2026-11-27T11:54:00Z',
    silentSeconds: 360,
    isSilent: true,
    waitReason: 'none',
  };
  const poolNode = {
    nodeId: 'one',
    userId: 'tester',
    githubLogin: 'lee',
    hostLabel: 'test-host',
    providers: ['codex'],
    roles: ['dev'],
    busySlots: 1,
    maxSlots: 2,
    state: 'online',
    lastHeartbeatAt: '2026-11-27T12:00:00Z',
    activeAssignments: [{ runId: 'run', role: 'dev', taskId: 'run:task', pulse }],
    quotaStates: [],
    ramAvailableMb: null,
  };
  const html = renderToStaticMarkup(
    React.createElement(MemberOverview, {
      members: [],
      tasks: [],
      events: [],
      activityStatus: 'ok',
      identities: createIdentityRegistry(),
      runtime: new Map(),
      nav: { toThread: vi.fn() },
      nowMs: Date.parse('2026-11-27T12:00:00Z'),
      contributorPool: [
        poolNode,
        { ...poolNode, nodeId: 'two', state: 'offline', hostLabel: 'offline-host' },
      ],
    }),
  );
  for (const label of ['@lee', 'test-host', 'codex', '1/2 busy', 'Running npm test', 'Silent 6m']) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain('offline-host');
});

it('maps runtime states with error and interaction precedence', async () => {
  const base = {
    archivedAt: null,
    status: 'idle' as const,
    queuedWork: 'none' as const,
    hasPendingInteraction: false,
  };
  const list = vi.fn(async () => [
    {
      ...base,
      id: 'error',
      runtime: { displayStatus: 'error' as const },
      hasPendingInteraction: true,
    },
    {
      ...base,
      id: 'failed',
      runtime: { displayStatus: 'active' as const },
      queuedWork: 'failed' as const,
    },
    {
      ...base,
      id: 'queued',
      runtime: { displayStatus: 'idle' as const },
      queuedWork: 'waiting' as const,
    },
    { ...base, id: 'idle', runtime: { displayStatus: 'idle' as const } },
    { ...base, id: 'provisioning', runtime: { displayStatus: 'provisioning' as const } },
    { ...base, id: 'starting', runtime: { displayStatus: 'starting' as const } },
    {
      ...base,
      id: 'stopping',
      runtime: { displayStatus: 'stopping' as const },
      queuedWork: 'waiting' as const,
    },
  ]);
  const result = await readMemberRuntime({ list }, [
    'error',
    'failed',
    'queued',
    'idle',
    'provisioning',
    'starting',
    'stopping',
    'missing',
  ]);
  for (const [id, status] of [
    ['error', 'error'],
    ['failed', 'error'],
    ['queued', 'queued'],
    ['idle', 'idle'],
    ['provisioning', 'starting'],
    ['starting', 'starting'],
    ['stopping', 'ending'],
  ]) {
    expect(result.get(id!)).toMatchObject({ kind: 'observed', status });
  }
  expect(result.get('missing')).toEqual({ kind: 'missing' });
  expect(runtimeForMember(member('missing'), result)).toBe('unknown');
  const failed = await readMemberRuntime(
    {
      list: async () => {
        throw new Error('unavailable');
      },
    },
    ['x'],
  );
  expect(failed.get('x')).toEqual({ kind: 'error' });
  expect(runtimeForMember(member('x'), failed)).toBe('unknown');
});
