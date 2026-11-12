import { expect, it, vi } from 'vitest';
import { createPollController, taskReviewLabel } from '../../bb-plugin-postbox/member-poll';

it('ignores obsolete responses, avoids overlap and clears failed observations', async () => {
  let resolve!: (value: string) => void;
  const load = vi.fn(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  const accept = vi.fn();
  const fail = vi.fn();
  const poll = createPollController(load, accept, fail);
  const pending = poll.tick();
  await poll.tick();
  expect(load).toHaveBeenCalledTimes(1);
  poll.stop();
  resolve('obsolete');
  await pending;
  expect(accept).not.toHaveBeenCalled();
  const failing = createPollController(
    async () => {
      throw new Error('offline');
    },
    accept,
    fail,
  );
  await failing.tick();
  expect(fail).toHaveBeenCalledOnce();
});

it('does not infer review or shipment from a completed legacy task', () => {
  expect(taskReviewLabel({ state: 'completed' })).toBeNull();
  expect(taskReviewLabel({ state: 'completed', awaitingReview: true })).toBe('Awaiting review');
  expect(taskReviewLabel({ state: 'completed', awaitingReview: false })).toBeNull();
});

it('uses shared identities in the overview and opens a hidden member via split navigation', async () => {
  const { createIdentityRegistry } = await import('../../bb-plugin-postbox/member-model');
  const { readMemberRuntime } = await import('../../bb-plugin-postbox/member-runtime');
  // @ts-expect-error The plugin compiles JSX with its own tsconfig.
  const { MemberOverview } = await import('../../bb-plugin-postbox/member-overview');
  const members = [
    { id: 'a', role: 'worker', state: 'active', bbThreadId: 'hidden', currentActivity: null },
    { id: 'b', role: 'worker', state: 'finished', bbThreadId: null, currentActivity: null },
  ];
  const events = [
    {
      id: 'event',
      actorId: 'a',
      role: 'worker',
      kind: 'message',
      taskId: null,
      summary: 'working',
      detail: null,
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
  const tasks = [
    {
      id: 'task',
      description: 'Legacy task',
      state: 'claimed',
      claimedBy: 'a',
      attempt: 0,
      dependsOn: [],
    },
  ];
  const identities = createIdentityRegistry();
  identities.update(members, events);
  const list = vi.fn(async () => [
    {
      id: 'hidden',
      archivedAt: null,
      status: 'active' as const,
      runtime: { displayStatus: 'active' as const },
      queuedWork: 'none' as const,
      hasPendingInteraction: false,
    },
  ]);
  const runtime = await readMemberRuntime({ list }, ['hidden']);
  const nav = { toThread: vi.fn() };
  const tree = MemberOverview({
    members,
    tasks,
    events,
    activityStatus: 'ok',
    identities,
    runtime,
    nav,
  });
  type Element = { type: unknown; props: { children?: unknown; onClick?: () => void } };
  function find(node: unknown): Element | undefined {
    if (!node || typeof node !== 'object') return undefined;
    const element = node as Element;
    if (
      element.type === 'button' &&
      element.props.children === identities.actorLabel('a', 'worker')
    )
      return element;
    return (
      Array.isArray(element.props?.children) ? element.props.children : [element.props?.children]
    )
      .flat(Infinity)
      .map(find)
      .find(Boolean);
  }
  const button = find(tree);
  expect(button).toBeDefined();
  button?.props.onClick?.();
  expect(nav.toThread).toHaveBeenCalledWith('hidden', { split: true });
  expect(list.mock.calls).toHaveLength(2);
  expect(identities.actorLabel('a', 'worker')).toBe('Worker 1');
});
