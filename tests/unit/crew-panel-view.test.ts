import { afterEach, expect, it, vi } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { crewRunView } from '../../src/services/crew';

const host = vi.hoisted(() => ({
  frames: new Map<string, { slots: unknown[]; index: number }>(),
  current: null as { slots: unknown[]; index: number } | null,
  effects: [] as Array<() => void>,
  rpc: { call: vi.fn() },
  sdk: { threads: { list: vi.fn(async () => []) } },
}));
vi.mock('../../bb-plugin-postbox/node_modules/react/index.js', async (original) => {
  const real =
    await original<typeof import('../../bb-plugin-postbox/node_modules/@types/react/index')>();
  return {
    ...real,
    useState(initial: unknown) {
      const frame = host.current!;
      const index = frame.index++;
      if (!(index in frame.slots))
        frame.slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      return [
        frame.slots[index],
        (value: unknown) => {
          frame.slots[index] =
            typeof value === 'function'
              ? (value as (v: unknown) => unknown)(frame.slots[index])
              : value;
        },
      ];
    },
    useRef(initial: unknown) {
      const frame = host.current!;
      const index = frame.index++;
      if (!(index in frame.slots)) frame.slots[index] = { current: initial };
      return frame.slots[index];
    },
    useCallback(fn: unknown) {
      host.current!.index++;
      return fn;
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const frame = host.current!;
      const index = frame.index++;
      const old = frame.slots[index] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (
        !old ||
        deps.some((value, i) => !Object.is(value, old.deps[i])) ||
        deps.length !== old.deps.length
      )
        host.effects.push(() => {
          old?.cleanup?.();
          const cleanup = effect();
          frame.slots[index] = { deps, cleanup };
        });
    },
  };
});
vi.mock('../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/dist/app.js', () => ({
  definePluginApp: (fn: unknown) => fn,
  useBbContext: () => ({ projectId: null, threadId: null }),
  useBbNavigate: () => ({ toThread: vi.fn() }),
  useRpc: () => host.rpc,
  useSdk: () => host.sdk,
}));
vi.mock('../../bb-plugin-postbox/components/ui/button', () => ({
  Button: (props: object) => ({ type: 'button', props }),
}));
vi.mock('../../bb-plugin-postbox/components/ui/icon', () => ({ Icon: () => null }));
vi.mock('../../bb-plugin-postbox/components/ui/input', () => ({
  Input: (props: object) => ({ type: 'input', props }),
}));
vi.mock('../../bb-plugin-postbox/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));
type Element = {
  type: unknown;
  key?: string | null;
  props: Record<string, unknown> & { children?: unknown };
};
type Node = { type: string; props: Record<string, unknown>; children: Node[]; text: string };
function render(value: unknown, path = 'root'): Node[] {
  if (Array.isArray(value)) return value.flatMap((child, i) => render(child, `${path}.${i}`));
  if (value == null || typeof value === 'boolean') return [];
  if (typeof value !== 'object')
    return [{ type: '#text', props: {}, children: [], text: String(value) }];
  const element = value as Element;
  if (typeof element.type === 'function') {
    const key = `${path}:${element.type.name}:${element.key ?? ''}`;
    let frame = host.frames.get(key);
    if (!frame) {
      frame = { slots: [], index: 0 };
      host.frames.set(key, frame);
    }
    frame.index = 0;
    host.current = frame;
    const output = (element.type as (props: Record<string, unknown>) => unknown)(element.props);
    host.current = null;
    return render(output, `${key}.child`);
  }
  const children = render(element.props?.children, `${path}.children`);
  return typeof element.type === 'string'
    ? [
        {
          type: element.type,
          props: element.props,
          children,
          text: children.map((child) => child.text).join(''),
        },
      ]
    : children;
}
function all(nodes: Node[]): Node[] {
  return nodes.flatMap((node) => [node, ...all(node.children)]);
}
let h: TestHarness;
afterEach(async () => {
  for (const frame of host.frames.values())
    for (const slot of frame.slots) (slot as { cleanup?: () => void } | null)?.cleanup?.();
  host.frames.clear();
  host.effects = [];
  vi.useRealTimers();
  vi.clearAllMocks();
  await h?.app.close();
});

it('renders decision evidence and awaiting-review status from the real engine projection', async () => {
  vi.useFakeTimers();
  h = await makeHarness();
  const operator = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(operator, {
    brief: 'panel',
    workingContext: { repoPath: '/tmp/panel', isolation: 'shared' },
    config: { workerConcurrency: 1 },
  });
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'a', description: 'Decision task' },
    { id: 'b', description: 'Review task' },
  ]);
  const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!;
  const first = h.services.crew.claimTask({ tenantId: 'default', actorId: worker.id }, run.id)!;
  await h.services.crew.reportOutcome(
    { tenantId: 'default', actorId: worker.id },
    run.id,
    first.id,
    'failed',
    {
      kind: 'owner_decision',
      reason: 'Budget decision',
      references: ['issue-42'],
      evidence: ['estimate evidence'],
    },
  );
  const second = h.services.crew.claimTask({ tenantId: 'default', actorId: worker.id }, run.id)!;
  await h.services.crew.reportOutcome(
    { tenantId: 'default', actorId: worker.id },
    run.id,
    second.id,
    'completed',
  );
  host.rpc.call.mockImplementation(async (name: string) => {
    if (name === 'listRuns') return { ok: true, data: h.services.crew.listRuns(operator) };
    if (name === 'getRun')
      return { ok: true, data: crewRunView(h.services.crew.getRunDetail(operator, run.id)) };
    if (name === 'getMissionControlNow')
      return { ok: true, data: h.services.missionControl.getNow(operator.tenantId) };
    if (name === 'getRunBoard')
      return { ok: true, data: h.services.missionControl.getBoard(operator.tenantId, run.id) };
    return { ok: true, data: [] };
  });
  // @ts-expect-error The plugin is built with its own JSX config.
  const plugin = (await import('../../bb-plugin-postbox/app.tsx')).default;
  let page: unknown;
  plugin({
    slots: {
      navPanel: (input: { component: unknown }) => {
        page = input.component;
      },
    },
    composer: { experimental_registerCommand: () => undefined },
  });
  const root = { type: page, props: {} };
  let nodes: Node[] = [];
  async function settle() {
    for (let i = 0; i < 5; i++) {
      nodes = render(root);
      host.effects.splice(0).forEach((effect) => effect());
      await Promise.resolve();
      await Promise.resolve();
    }
    nodes = render(root);
  }
  await settle();
  (
    all(nodes).find((node) => node.type === 'button' && node.text.includes('panel'))!.props
      .onClick as () => void
  )();
  await settle();
  const clickTab = async (label: string) => {
    (
      all(nodes).find((node) => node.type === 'button' && node.text.includes(label))!.props
        .onClick as () => void
    )();
    await settle();
  };
  // Kanban & Step X-Ray (default)
  const taskPipeline = all(nodes).find((node) => node.props['aria-label'] === 'Task pipeline')!;
  expect(taskPipeline.text).toContain('Code Review');
  expect(taskPipeline.text).toContain('Review task');

  // Live Contributor Pool
  await clickTab('Live Contributor Pool');
  expect(all(nodes).some((node) => node.props['aria-label'] === 'Crew members')).toBe(true);

  // Decisions & Activity
  await clickTab('Decisions & Activity');
  expect(all(nodes).some((node) => node.text.includes('Needs decision'))).toBe(true);
  expect(all(nodes).some((node) => node.text.includes('Budget decision'))).toBe(true);
  expect(all(nodes).some((node) => node.text.includes('estimate evidence'))).toBe(true);
  expect(all(nodes).some((node) => node.props['aria-label'] === 'Current coordination waits')).toBe(
    true,
  );
  expect(all(nodes).find((node) => node.props['aria-label'] === 'Crew activity')!.text).toContain(
    'Milestones',
  );
});

it('retains a failed request draft and reuses its key for an identical retry', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'run',
    title: 'Run',
    state: 'executing',
    revision: 7,
    members: [],
    tasks: [
      {
        id: 'run:a',
        description: 'Task A',
        dependsOn: [],
        state: 'ready',
        claimedBy: null,
        attempt: 0,
      },
    ],
    changes: [],
    requests: [],
  };
  const request = vi
    .fn()
    .mockResolvedValue({ ok: false, error: { code: 'engineError', message: 'Network lost' } });
  const root = {
    type: CoordinationPanel,
    props: { detail, onRequest: request, onDecision: vi.fn(), onChanged: vi.fn() },
  };
  let nodes = render(root);
  const button = (label: string) =>
    all(nodes).find((node) => node.type === 'button' && node.text.includes(label))!;
  (button('Request change').props.onClick as () => void)();
  nodes = render(root);
  const field = (label: string) => all(nodes).find((node) => node.props['aria-label'] === label)!;
  (field('Affected task run:a').props.onChange as (event: unknown) => void)({
    target: { checked: true },
  });
  (field('Reason for change').props.onChange as (event: unknown) => void)({
    target: { value: 'Missing prerequisite' },
  });
  (field('Scope rationale').props.onChange as (event: unknown) => void)({
    target: { value: 'Already authorized' },
  });
  nodes = render(root);
  const submit = all(nodes).find(
    (node) => node.type === 'form' && node.props['aria-label'] === 'Request graph change',
  )!;
  (submit.props.onSubmit as (event: unknown) => void)({ preventDefault() {} });
  await Promise.resolve();
  await Promise.resolve();
  nodes = render(root);
  expect(all(nodes).some((node) => node.text.includes('Network lost'))).toBe(true);
  expect(field('Reason for change').props.value).toBe('Missing prerequisite');
  (submit.props.onSubmit as (event: unknown) => void)({ preventDefault() {} });
  await Promise.resolve();
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]![0]).toEqual(request.mock.calls[0]![0]);
});

it('retains decision input and the original revision/key across a failed identical retry', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'run',
    title: 'Run',
    state: 'executing',
    revision: 7,
    members: [],
    tasks: [
      {
        id: 'run:a',
        description: 'Task A',
        dependsOn: [],
        state: 'needs_human',
        claimedBy: null,
        attempt: 0,
      },
    ],
    changes: [],
    requests: [
      {
        kind: 'request',
        key: 'req',
        payload: {
          affectedTaskIds: ['run:a'],
          requester: 'operator',
          reason: 'Budget approval',
          references: ['issue'],
          evidence: ['estimate'],
        },
        result: { status: 'needs_decision' },
      },
    ],
  };
  const decision = vi
    .fn()
    .mockResolvedValue({ ok: false, error: { code: 'engineError', message: 'Network lost' } });
  const root = {
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: decision, onChanged: vi.fn() },
  };
  let nodes = render(root);
  const guidance = all(nodes).find(
    (node) => node.props['aria-label'] === 'Decision guidance for req',
  )!;
  (guidance.props.onChange as (event: unknown) => void)({ target: { value: 'Approved scope' } });
  nodes = render(root);
  const authorize = all(nodes).find((node) => node.type === 'button' && node.text === 'Authorize')!;
  (authorize.props.onClick as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  nodes = render(root);
  expect(all(nodes).some((node) => node.text.includes('Network lost'))).toBe(true);
  expect(
    all(nodes).find((node) => node.props['aria-label'] === 'Decision guidance for req')!.props
      .value,
  ).toBe('Approved scope');
  detail.revision = 8;
  nodes = render(root);
  (
    all(nodes).find((node) => node.type === 'button' && node.text === 'Authorize')!.props
      .onClick as () => void
  )();
  await Promise.resolve();
  await Promise.resolve();
  expect(decision).toHaveBeenCalledTimes(2);
  expect(decision.mock.calls[1]![0]).toEqual(decision.mock.calls[0]![0]);
  expect(decision.mock.calls[0]![0].expectedRevision).toBe(7);
});

it('does not label legacy completed tasks as shipped without review evidence', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { TaskStateLabel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const nodes = render({
    type: TaskStateLabel,
    props: {
      task: {
        id: 'legacy',
        state: 'completed',
        description: 'Legacy',
        dependsOn: [],
        claimedBy: null,
        attempt: 0,
      },
    },
  });
  expect(all(nodes).some((node) => node.text.includes('Review status unavailable'))).toBe(true);
  expect(all(nodes).some((node) => node.text.includes('Shipped'))).toBe(false);
});

it('shows current planning, dependency, review and audit details without treating old blockers as current', async () => {
  const { CoordinationPanel, TaskStateLabel } =
    // @ts-expect-error The plugin is built with its own JSX config.
    await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'run',
    title: 'Run',
    state: 'executing',
    revision: 5,
    members: [
      {
        id: 'planner',
        role: 'planner',
        state: 'active',
        bbThreadId: 'thread',
        currentActivity: null,
      },
    ],
    tasks: [
      {
        id: 'run:a',
        description: 'A',
        dependsOn: ['run:design'],
        state: 'blocked',
        claimedBy: null,
        attempt: 1,
      },
      {
        id: 'run:b',
        description: 'B',
        dependsOn: [],
        state: 'blocked',
        claimedBy: null,
        attempt: 0,
      },
      { id: 'run:c', description: 'C', dependsOn: [], state: 'ready', claimedBy: null, attempt: 1 },
    ],
    changes: [
      {
        kind: 'blocker',
        key: 'blocker',
        payload: {
          kind: 'technical_dependency',
          suggestedPrerequisite: 'Reviewed design',
          reporter: 'worker',
        },
        result: {},
      },
      {
        kind: 'amendment',
        key: 'patch',
        payload: { requestId: 'applied', planner: 'planner-id', applier: 'applier-id' },
        result: {},
      },
    ],
    requests: [
      {
        kind: 'request',
        key: 'pending',
        payload: {
          affectedTaskIds: ['run:b'],
          requester: 'supervisor',
          reason: 'Missing dependency',
          references: ['issue-42'],
          evidence: ['red test'],
        },
        result: { status: 'pending' },
      },
      {
        kind: 'request',
        key: 'applied',
        payload: {
          affectedTaskIds: ['run:a'],
          requester: 'worker',
          blockerId: 'blocker',
          reason: 'Original reason',
          references: ['issue-7'],
          evidence: ['log'],
        },
        result: { status: 'applied' },
      },
      {
        kind: 'request',
        key: 'resolved',
        payload: {
          affectedTaskIds: ['run:c'],
          requester: 'operator',
          reason: 'Prior decision',
          references: [],
          evidence: [],
        },
        result: { status: 'applied', decision: { actorId: 'owner', guidance: 'Approved' } },
      },
    ],
  };
  const nodes = render({
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: vi.fn(), onChanged: vi.fn() },
  });
  const text = nodes.map((node) => node.text).join(' ');
  for (const expected of [
    'Planner updating graph',
    'Waiting for dependency',
    'Ready to resume',
    'issue-42',
    'red test',
    'Reviewed design',
    'run:design',
    'Requester: worker',
    'Planner: planner-id',
    'Applier: applier-id',
    'Decision: owner',
  ])
    expect(text).toContain(expected);
  const label = render({
    type: TaskStateLabel,
    props: {
      task: { ...detail.tasks[0], state: 'completed', accepted: false, awaitingReview: true },
    },
  });
  expect(label.map((node) => node.text).join('')).toContain('Awaiting review');
  expect(label.map((node) => node.text).join('')).not.toContain('Shipped');
});

it('refreshes after a definite 409 and retries a decision with a new key and revision', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'conflict-run',
    title: 'Run',
    state: 'executing',
    revision: 7,
    members: [],
    tasks: [
      {
        id: 'conflict-run:a',
        description: 'Task A',
        dependsOn: [],
        state: 'needs_human',
        claimedBy: null,
        attempt: 0,
      },
    ],
    changes: [],
    requests: [
      {
        kind: 'request',
        key: 'req',
        payload: {
          affectedTaskIds: ['conflict-run:a'],
          requester: 'operator',
          reason: 'Budget',
          references: [],
          evidence: [],
        },
        result: { status: 'needs_decision' },
      },
    ],
  };
  const decision = vi.fn().mockResolvedValue({
    ok: false,
    error: { code: 'engineError', status: 409, message: 'stale' },
  });
  const changed = vi.fn();
  const root = {
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: decision, onChanged: changed },
  };
  let nodes = render(root);
  (
    all(nodes).find((node) => node.props['aria-label'] === 'Decision guidance for req')!.props
      .onChange as (event: unknown) => void
  )({ target: { value: 'Approved' } });
  nodes = render(root);
  (
    all(nodes).find((node) => node.type === 'button' && node.text === 'Authorize')!.props
      .onClick as () => void
  )();
  await Promise.resolve();
  await Promise.resolve();
  expect(changed).toHaveBeenCalled();
  detail.revision = 8;
  nodes = render(root);
  expect(
    all(nodes).find((node) => node.props['aria-label'] === 'Decision guidance for req')!.props
      .value,
  ).toBe('Approved');
  (
    all(nodes).find((node) => node.type === 'button' && node.text === 'Authorize')!.props
      .onClick as () => void
  )();
  await Promise.resolve();
  await Promise.resolve();
  expect(decision.mock.calls[1]![0].expectedRevision).toBe(8);
  expect(decision.mock.calls[1]![0].key).not.toBe(decision.mock.calls[0]![0].key);
});

it('uses the current decision or planning wait as the task label', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { TaskStateLabel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const task = {
    id: 'run:a',
    description: 'A',
    dependsOn: [],
    state: 'blocked',
    claimedBy: null,
    attempt: 0,
  };
  const detail = {
    id: 'run',
    state: 'executing',
    tasks: [task],
    members: [{ id: 'p', role: 'planner', state: 'active' }],
    changes: [],
    requests: [
      {
        kind: 'request',
        key: 'r',
        payload: { affectedTaskIds: ['run:a'] },
        result: { status: 'needs_decision' },
      },
    ],
  };
  let text = render({ type: TaskStateLabel, props: { task, detail } })
    .map((node) => node.text)
    .join('');
  expect(text).toContain('Needs decision');
  detail.requests[0]!.result.status = 'pending';
  text = render({ type: TaskStateLabel, props: { task, detail } })
    .map((node) => node.text)
    .join('');
  expect(text).toContain('Planner updating graph');
});

it('scopes retry envelopes to run and request while preserving the first revision for exact retries', async () => {
  const { commandFor, finishCommand } = await import('../../bb-plugin-postbox/lib/crew-view');
  const scopeA = JSON.stringify(['run-a', 'decision', 'request']);
  const scopeB = JSON.stringify(['run-b', 'decision', 'request']);
  const first = commandFor(scopeA, 'same', 1);
  expect(commandFor(scopeA, 'same', 2)).toEqual(first);
  expect(commandFor(scopeB, 'same', 2).key).not.toBe(first.key);
  const changed = commandFor(scopeA, 'changed', 2);
  expect(changed.key).not.toBe(first.key);
  expect(changed.revision).toBe(2);
  finishCommand(scopeA);
  finishCommand(scopeB);
});

it('labels execution failure separately from a product decision', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'exec-run',
    title: 'Run',
    state: 'paused',
    revision: 3,
    members: [],
    tasks: [
      {
        id: 'exec-run:a',
        description: 'A',
        dependsOn: [],
        state: 'needs_human',
        claimedBy: null,
        attempt: 0,
      },
    ],
    changes: [{ kind: 'blocker', key: 'b', payload: { kind: 'execution_failure' }, result: {} }],
    requests: [
      {
        kind: 'request',
        key: 'r',
        payload: {
          blockerId: 'b',
          affectedTaskIds: ['exec-run:a'],
          reason: 'Runner offline',
          references: ['logs'],
          evidence: ['exit 42'],
        },
        result: { status: 'needs_decision' },
      },
    ],
  };
  const text = render({
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: vi.fn(), onChanged: vi.fn() },
  })
    .map((node) => node.text)
    .join('');
  expect(text).toContain('Execution failure');
  expect(text).toContain('Runner offline');
  expect(text).toContain('exit 42');
});

it('allows a stale selection to be removed when a task becomes claimed', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'stale-run',
    title: 'Run',
    state: 'executing',
    revision: 3,
    members: [],
    tasks: [
      {
        id: 'stale-run:a',
        description: 'A',
        dependsOn: [],
        state: 'ready',
        claimedBy: null,
        attempt: 0,
      },
    ],
    changes: [],
    requests: [],
  };
  const root = {
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: vi.fn(), onChanged: vi.fn() },
  };
  let nodes = render(root);
  (
    all(nodes).find((node) => node.type === 'button' && node.text.includes('Request change'))!.props
      .onClick as () => void
  )();
  nodes = render(root);
  (
    all(nodes).find((node) => node.props['aria-label'] === 'Affected task stale-run:a')!.props
      .onChange as (event: unknown) => void
  )({ target: { checked: true } });
  detail.tasks[0]!.state = 'claimed';
  nodes = render(root);
  expect(
    all(nodes).find((node) => node.props['aria-label'] === 'Affected task stale-run:a')!.props
      .disabled,
  ).toBe(false);
  (
    all(nodes).find((node) => node.props['aria-label'] === 'Affected task stale-run:a')!.props
      .onChange as (event: unknown) => void
  )({ target: { checked: false } });
  nodes = render(root);
  expect(
    all(nodes).find((node) => node.props['aria-label'] === 'Affected task stale-run:a')!.props
      .checked,
  ).toBe(false);
});

it('summarizes current waits above the scrollable details without counting shipped history', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'overview-run',
    title: 'Run',
    state: 'executing',
    revision: 5,
    members: [{ id: 'planner', role: 'planner', state: 'active' }],
    tasks: [
      ['decision', 'needs_human'],
      ['planning', 'blocked'],
      ['planning-two', 'blocked'],
      ['dependency', 'blocked'],
      ['history', 'completed'],
    ].map(([id, state]) => ({
      id: `overview-run:${id}`,
      description: id,
      dependsOn: [],
      state,
      claimedBy: null,
      attempt: 0,
      accepted: id === 'history',
    })),
    changes: [],
    requests: [
      ['decision', 'needs_decision'],
      ['planning', 'pending'],
      ['planning-two', 'pending'],
      ['dependency', 'applied'],
      ['history', 'applied'],
    ].map(([id, status]) => ({
      kind: 'request',
      key: id,
      payload: { affectedTaskIds: [`overview-run:${id}`], reason: 'Retained detail' },
      result: { status },
    })),
  };
  const root = {
    type: CoordinationPanel,
    props: { detail, onRequest: vi.fn(), onDecision: vi.fn(), onChanged: vi.fn() },
  };
  const summary = () =>
    all(render(root)).find((node) => node.props['aria-label'] === 'Current coordination waits');
  expect(summary()).toBeDefined();
  expect(summary()!.children.map((node) => node.text)).toEqual(
    expect.arrayContaining([
      'Needs decision · 1',
      'Planner updating graph · 2',
      'Waiting for dependency · 1',
    ]),
  );
  expect(summary()!.children).toHaveLength(3);
  detail.members = [];
  expect(summary()!.text).toContain('Waiting for planner · 2');
  expect(summary()!.text).not.toContain('Planner updating graph');
  expect(summary()!.text).not.toContain('Shipped');
});

it('retains the retry envelope after uncertainty and replaces it only after a definite conflict', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { RecoveryForm } = await import('../../bb-plugin-postbox/recovery-form.tsx');
  const retry = vi
    .fn()
    .mockResolvedValue({ ok: false, error: { code: 'unreachable', message: 'unknown response' } });
  const props = {
    runId: 'recovery-run',
    taskId: 'recovery-run:a',
    revision: 3,
    retry,
    refresh: vi.fn(),
  };
  const root = { type: RecoveryForm, props };
  let nodes = render(root);
  (
    all(nodes).find((node) => node.props['aria-label'] === 'Recovery guidance')!.props.onChange as (
      event: unknown,
    ) => void
  )({ target: { value: 'Retain this guidance' } });
  async function submit() {
    nodes = render(root);
    await (
      all(nodes).find((node) => node.type === 'form')!.props.onSubmit as (
        event: unknown,
      ) => Promise<void>
    )({ preventDefault() {} });
  }
  await submit();
  const first = retry.mock.calls[0]![0];
  expect(first.key).toEqual(expect.any(String));
  expect(first.expectedRevision).toBe(3);
  props.revision = 4;
  await submit();
  expect(retry.mock.calls[1]![0]).toEqual(first);
  retry.mockResolvedValue({
    ok: false,
    error: { code: 'engineError', status: 409, message: 'stale' },
  });
  await submit();
  expect(props.refresh).toHaveBeenCalledTimes(1);
  props.revision = 5;
  await submit();
  expect(retry.mock.calls[3]![0].key).not.toBe(first.key);
  expect(retry.mock.calls[3]![0].expectedRevision).toBe(5);
  expect(retry.mock.calls[3]![0].guidance).toBe('Retain this guidance');
});

it('keeps compact coordination accessible while retaining a decision draft across collapse', async () => {
  // @ts-expect-error The plugin is built with its own JSX config.
  const { CoordinationPanel } = await import('../../bb-plugin-postbox/coordination.tsx');
  const detail = {
    id: 'compact-run',
    title: 'Compact',
    state: 'executing',
    revision: 1,
    members: [],
    tasks: [
      {
        id: 'compact-run:a',
        description: 'A',
        dependsOn: [],
        state: 'needs_human',
        claimedBy: null,
        attempt: 0,
      },
    ],
    requests: [
      {
        kind: 'request',
        key: 'compact-request',
        payload: { affectedTaskIds: ['compact-run:a'], reason: 'Retain evidence' },
        result: { status: 'needs_decision' },
      },
    ],
    changes: [],
  };
  const root = {
    type: CoordinationPanel,
    props: { compact: true, detail, onRequest: vi.fn(), onDecision: vi.fn(), onChanged: vi.fn() },
  };
  let nodes = render(root);
  const toggle = () =>
    all(nodes).find(
      (node) => node.type === 'button' && node.text.includes('coordination details'),
    )!;
  expect(toggle().props['aria-expanded']).toBe(false);
  (toggle().props.onClick as () => void)();
  nodes = render(root);
  expect(toggle().props['aria-expanded']).toBe(true);
  (
    all(nodes).find((node) => node.props['aria-label'] === 'Decision guidance for compact-request')!
      .props.onChange as (event: unknown) => void
  )({ target: { value: 'Keep this draft' } });
  nodes = render(root);
  (toggle().props.onClick as () => void)();
  nodes = render(root);
  (toggle().props.onClick as () => void)();
  nodes = render(root);
  expect(
    all(nodes).find((node) => node.props['aria-label'] === 'Decision guidance for compact-request')!
      .props.value,
  ).toBe('Keep this draft');
  (
    all(nodes).find((node) => node.type === 'button' && node.text === 'Request change')!.props
      .onClick as () => void
  )();
  nodes = render(root);
  expect(toggle().props['aria-expanded']).toBe(true);
});
