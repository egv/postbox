import { afterEach, expect, it, vi } from 'vitest';

// A small hook host renders the real view and its children, with deterministic
// effects and timers; SDK and RPC responses remain under each test's control.
const host = vi.hoisted(() => ({
  frames: new Map<string, { slots: unknown[]; index: number }>(),
  current: null as { slots: unknown[]; index: number } | null,
  effects: [] as Array<() => void>,
  nav: { toThread: vi.fn() },
  sdk: { threads: { list: vi.fn() } },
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
      ) {
        host.effects.push(() => {
          old?.cleanup?.();
          const cleanup = effect();
          frame.slots[index] = { deps, cleanup };
        });
      }
    },
  };
});
vi.mock('../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/dist/app.js', () => ({
  definePluginApp: (fn: unknown) => fn,
  useSdk: () => host.sdk,
  useBbNavigate: () => host.nav,
  useRpc: () => ({}),
}));
vi.mock('../../bb-plugin-postbox/components/ui/button', () => ({
  Button: (props: object) => ({ type: 'button', props }),
}));
vi.mock('../../bb-plugin-postbox/components/ui/icon', () => ({ Icon: () => null }));
vi.mock('../../bb-plugin-postbox/components/ui/input', () => ({
  Input: (props: object) => ({ type: 'input', props }),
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
  if (typeof element.type !== 'string') return children;
  return [
    {
      type: element.type,
      props: element.props,
      children,
      text: children.map((child) => child.text).join(''),
    },
  ];
}
function all(nodes: Node[]): Node[] {
  return nodes.flatMap((node) => (node.props.hidden ? [] : [node, ...all(node.children)]));
}
function dispose() {
  for (const frame of host.frames.values())
    for (const slot of frame.slots) {
      const cleanup = (slot as { cleanup?: () => void } | null)?.cleanup;
      cleanup?.();
    }
  host.frames.clear();
  host.effects = [];
}
afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('wires the real run view to legacy RPC, SDK reads, identities, details and split navigation', async () => {
  vi.useFakeTimers();
  // @ts-expect-error The plugin compiles JSX with its own tsconfig.
  const { RunDetailView } = await import('../../bb-plugin-postbox/app.tsx');
  const members = [
    { id: 'a', role: 'worker', state: 'active', bbThreadId: 'hidden', currentActivity: null },
    { id: 'b', role: 'worker', state: 'finished', bbThreadId: 'other', currentActivity: null },
  ];
  const tasks = [
    {
      id: 'claimed',
      description: 'Work now',
      dependsOn: [],
      state: 'claimed',
      claimedBy: 'a',
      attempt: 0,
    },
    {
      id: 'finished',
      description: 'Finished work',
      dependsOn: [],
      state: 'completed',
      claimedBy: null,
      attempt: 0,
    },
    {
      id: 'review',
      description: 'Review work',
      dependsOn: [],
      state: 'completed',
      claimedBy: null,
      attempt: 0,
      awaitingReview: true,
    },
  ];
  const events = [
    {
      id: 'event',
      kind: 'message',
      actorId: 'a',
      role: 'worker',
      taskId: null,
      summary: 'Working',
      detail: null,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
  let activityFails = false;
  const rpc = {
    call: vi.fn(async (name: string) =>
      name === 'getRun'
        ? {
            ok: true,
            data: {
              id: 'run',
              title: 'Run',
              state: 'executing',
              createdAt: '',
              summary: null,
              members,
              tasks,
            },
          }
        : activityFails
          ? { ok: false, error: { code: 'unreachable', message: 'offline' } }
          : { ok: true, data: events },
    ),
  };
  host.sdk.threads.list.mockImplementation(async (args: { archived: boolean }) =>
    args.archived
      ? []
      : [
          {
            id: 'hidden',
            archivedAt: null,
            status: 'active',
            runtime: { displayStatus: 'active' },
            queuedWork: 'none',
            hasPendingInteraction: false,
          },
        ],
  );
  let root = { type: RunDetailView, props: { rpc, runId: 'run', onBack: vi.fn() } };
  let nodes: Node[] = [];
  async function settle() {
    for (let i = 0; i < 8; i++) {
      nodes = render(root);
      const effects = host.effects.splice(0);
      effects.forEach((effect) => effect());
      await Promise.resolve();
      await Promise.resolve();
    }
    nodes = render(root);
  }
  await settle();
  let flat = all(nodes);
  expect(flat.some((n) => n.props['aria-label'] === 'Member overview')).toBe(true);
  expect(flat.some((n) => n.text === 'Worker 1' && n.type === 'button')).toBe(true);
  expect(flat.some((n) => n.text === 'Working')).toBe(true);
  expect(flat.some((n) => n.text === 'Finished work')).toBe(false);
  const overview = flat.find((n) => n.props['aria-label'] === 'Member overview')!;
  expect(String(overview.props.className)).toContain('grid-cols-[repeat(auto-fit');
  expect(String(overview.props.className)).toContain('max-h-[min(38vh,18rem)]');
  expect(String(overview.props.className)).toContain('min(100%,12rem)');
  (
    all([overview]).find((n) => n.type === 'button' && n.text === 'Worker 1')!.props
      .onClick as () => void
  )();
  expect(host.nav.toThread).toHaveBeenCalledWith('hidden', { split: true });
  expect(host.sdk.threads.list).toHaveBeenCalledWith(
    expect.objectContaining({
      threadIds: ['hidden', 'other'],
      includeHidden: true,
      archived: false,
    }),
  );
  const details = flat.find((n) => n.props['aria-label'] === 'Show run details')!;
  (details.props.onClick as () => void)();
  await settle();
  flat = all(nodes);
  expect(flat.some((n) => n.text === 'Finished work')).toBe(true);
  expect(flat.filter((n) => n.type === 'span' && n.text === 'Awaiting review')).toHaveLength(1);
  expect(flat.filter((n) => n.text === 'Worker 1').length).toBeGreaterThanOrEqual(3);
  (flat.find((n) => n.props['aria-label'] === 'Hide run details')!.props.onClick as () => void)();
  await settle();
  activityFails = true;
  await vi.advanceTimersByTimeAsync(3000);
  await settle();
  flat = all(nodes);
  expect(
    flat.some((n) => n.text.includes('Activity refresh failed; showing previous history.')),
  ).toBe(true);
  expect(flat.some((n) => n.text === 'Working')).toBe(true);
  host.sdk.threads.list.mockRejectedValue(new Error('offline'));
  await vi.advanceTimersByTimeAsync(3000);
  await settle();
  flat = all(nodes);
  expect(
    all([flat.find((n) => n.props['aria-label'] === 'Member overview')!]).some(
      (n) => n.text === 'unknown',
    ),
  ).toBe(true);
  let resolveOld!: (value: unknown[]) => void;
  host.sdk.threads.list.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(3000);
  dispose();
  host.sdk.threads.list.mockResolvedValue([]);
  const newRpc = {
    call: vi.fn(async (name: string) =>
      name === 'getRun'
        ? {
            ok: true,
            data: {
              id: 'new',
              title: 'New run',
              state: 'done',
              createdAt: '',
              summary: null,
              members: [],
              tasks: [],
            },
          }
        : { ok: true, data: [] },
    ),
  };
  root = { type: RunDetailView, props: { rpc: newRpc, runId: 'new', onBack: vi.fn() } };
  await settle();
  resolveOld([
    {
      id: 'hidden',
      archivedAt: null,
      status: 'active',
      runtime: { displayStatus: 'active' },
      queuedWork: 'none',
      hasPendingInteraction: false,
    },
  ]);
  await settle();
  flat = all(nodes);
  expect(flat.some((n) => n.text === 'New run')).toBe(true);
  expect(flat.some((n) => n.text === 'Worker 1')).toBe(false);
});
