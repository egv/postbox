import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock('../../bb-plugin-postbox/node_modules/react/index.js', () => ({
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [
      hooks.values[index],
      (value: unknown) => {
        hooks.values[index] = value;
      },
    ];
  },
}));

type Element = {
  type: string;
  props: Record<string, unknown> & { children?: Element | Element[] };
};
type Props = {
  runId: string;
  taskId: string;
  retry: (input: {
    runId: string;
    taskId: string;
    guidance: string;
    description?: string;
    autoResume: boolean;
  }) => Promise<unknown>;
  refresh: () => void;
};
async function component(): Promise<(props: Props) => Element> {
  const path = '../../bb-plugin-postbox/recovery-form.tsx';
  const module = (await import(path)) as { RecoveryForm: (props: Props) => Element };
  return module.RecoveryForm;
}
function find(element: Element, predicate: (item: Element) => boolean): Element {
  if (predicate(element)) return element;
  const children = Array.isArray(element.props.children)
    ? element.props.children
    : [element.props.children];
  for (const child of children) {
    if (child && typeof child === 'object') {
      try {
        return find(child, predicate);
      } catch {
        /* look at next child */
      }
    }
  }
  throw new Error('element not found');
}
const field = (tree: Element, label: string) =>
  find(tree, (item) => item.props['aria-label'] === label);
const render = (Form: (props: Props) => Element, props: Props) => {
  hooks.cursor = 0;
  return Form(props);
};
const change = (element: Element, value: string) =>
  (element.props.onChange as (e: unknown) => void)({ target: { value } });
const submit = async (tree: Element) =>
  (tree.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault: () => {} });

beforeEach(() => {
  hooks.values = [];
  hooks.cursor = 0;
});
describe('parked task recovery form', () => {
  it('submits guidance and optional revision, then refreshes on success', async () => {
    const Form = await component();
    const retry = vi.fn().mockResolvedValue({ ok: true, data: {} });
    const refresh = vi.fn();
    const props = { runId: 'run', taskId: 'task', retry, refresh };
    let tree = render(Form, props);
    change(field(tree, 'Recovery guidance'), 'correct the scope');
    change(field(tree, 'Revised description (optional)'), 'new description');
    tree = render(Form, props);
    await submit(tree);
    expect(retry).toHaveBeenCalledWith({
      runId: 'run',
      taskId: 'task',
      key: expect.any(String),
      expectedRevision: 0,
      guidance: 'correct the scope',
      description: 'new description',
      autoResume: true,
    });
    expect(refresh).toHaveBeenCalledOnce();
  });
  it('retains both inputs and shows an error on failure', async () => {
    const Form = await component();
    const retry = vi.fn().mockResolvedValue({ ok: false, error: { message: 'retry refused' } });
    const refresh = vi.fn();
    const props = { runId: 'run', taskId: 'task', retry, refresh };
    let tree = render(Form, props);
    change(field(tree, 'Recovery guidance'), 'guidance');
    change(field(tree, 'Revised description (optional)'), 'revision');
    tree = render(Form, props);
    await submit(tree);
    tree = render(Form, props);
    expect(field(tree, 'Recovery guidance').props.value).toBe('guidance');
    expect(field(tree, 'Revised description (optional)').props.value).toBe('revision');
    expect(find(tree, (item) => item.props.role === 'alert').props.children).toBe('retry refused');
    expect(refresh).not.toHaveBeenCalled();
  });
  it('omits an untouched description and rejects a whitespace-only revision', async () => {
    const Form = await component();
    const retry = vi.fn().mockResolvedValue({ ok: true, data: {} });
    const props = { runId: 'run', taskId: 'task', retry, refresh: vi.fn() };
    let tree = render(Form, props);
    change(field(tree, 'Recovery guidance'), 'instruction');
    change(field(tree, 'Revised description (optional)'), '   ');
    tree = render(Form, props);
    await submit(tree);
    expect(retry).not.toHaveBeenCalled();
    tree = render(Form, props);
    expect(find(tree, (item) => item.props.role === 'alert').props.children).toContain(
      'description',
    );
    change(field(tree, 'Revised description (optional)'), '');
    await submit(render(Form, props));
    expect(retry).toHaveBeenCalledWith({
      runId: 'run',
      taskId: 'task',
      key: expect.any(String),
      expectedRevision: 0,
      guidance: 'instruction',
      autoResume: true,
    });
  });
  it('lets the operator opt out and gives the changed retry request a new key', async () => {
    const Form = await component();
    const retry = vi
      .fn()
      .mockResolvedValue({ ok: false, error: { message: 'retry response unknown' } });
    const props = { runId: 'paused', taskId: 'task', retry, refresh: vi.fn() };
    let tree = render(Form, props);
    change(field(tree, 'Recovery guidance'), 'keep paused while I check this');
    tree = render(Form, props);
    expect(field(tree, 'Auto-resume paused run').props.checked).toBe(true);
    await submit(tree);
    tree = render(Form, props);
    (field(tree, 'Auto-resume paused run').props.onChange as (event: unknown) => void)({
      target: { checked: false },
    });
    await submit(render(Form, props));
    expect(retry.mock.calls[0]?.[0]).toMatchObject({ autoResume: true });
    expect(retry.mock.calls[1]?.[0]).toMatchObject({ autoResume: false });
    expect(retry.mock.calls[1]?.[0].key).not.toBe(retry.mock.calls[0]?.[0].key);
  });
});

describe('finished crew cleanup action', () => {
  it('runs cleanup and presents archived, skipped and failed results', async () => {
    const path = '../../bb-plugin-postbox/cleanup-action.tsx';
    const { CleanupAction } = (await import(path)) as {
      CleanupAction: (props: { cleanup: () => Promise<unknown> }) => Element;
    };
    const cleanup = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        version: 1,
        examined: 3,
        eligible: 0,
        updated: 0,
        archived: 1,
        skipped: 1,
        errors: 1,
        omitted: 0,
        entries: [
          { runId: 'r', memberId: 'm', threadId: 't', outcome: 'skipped', reason: 'Pinned' },
          {
            runId: 'r',
            memberId: 'n',
            threadId: 'u',
            outcome: 'error',
            reason: 'Could not inspect or archive thread',
          },
        ],
      },
    });
    hooks.cursor = 0;
    let tree = CleanupAction({ cleanup });
    const button = find(tree, (item) => item.type === 'button');
    await (button.props.onClick as () => Promise<void>)();
    expect(cleanup).toHaveBeenCalledOnce();
    hooks.cursor = 0;
    tree = CleanupAction({ cleanup });
    const text = JSON.stringify(tree);
    expect(text).toContain('1 archived');
    expect(text).toContain('1 skipped');
    expect(text).toContain('1 failed');
    expect(text).toContain('Pinned');
  });
  it('identifies distinct threads with the same skip reason', async () => {
    const path = '../../bb-plugin-postbox/cleanup-action.tsx';
    const { CleanupAction } = (await import(path)) as {
      CleanupAction: (props: { cleanup: () => Promise<unknown> }) => Element;
    };
    const cleanup = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        version: 1,
        examined: 2,
        eligible: 0,
        updated: 0,
        archived: 0,
        skipped: 2,
        errors: 0,
        omitted: 0,
        entries: [
          {
            runId: 'a',
            memberId: 'one',
            threadId: 'thread-first',
            outcome: 'skipped',
            reason: 'Pinned',
          },
          {
            runId: 'b',
            memberId: 'two',
            threadId: 'thread-second',
            outcome: 'skipped',
            reason: 'Pinned',
          },
        ],
      },
    });
    hooks.cursor = 0;
    const initial = CleanupAction({ cleanup });
    await (find(initial, (item) => item.type === 'button').props.onClick as () => Promise<void>)();
    hooks.cursor = 0;
    const tree = CleanupAction({ cleanup });
    expect(
      find(
        tree,
        (item) =>
          item.type === 'li' && String(item.props.children) === 'Thread thread-first: Pinned',
      ),
    ).toBeDefined();
    expect(
      find(
        tree,
        (item) =>
          item.type === 'li' && String(item.props.children) === 'Thread thread-second: Pinned',
      ),
    ).toBeDefined();
  });
  it('shows an engine error and permits retry', async () => {
    const path = '../../bb-plugin-postbox/cleanup-action.tsx';
    const { CleanupAction } = (await import(path)) as {
      CleanupAction: (props: { cleanup: () => Promise<unknown> }) => Element;
    };
    const cleanup = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'unreachable', message: 'cannot reach the engine' },
    });
    hooks.cursor = 0;
    let tree = CleanupAction({ cleanup });
    await (find(tree, (item) => item.type === 'button').props.onClick as () => Promise<void>)();
    hooks.cursor = 0;
    tree = CleanupAction({ cleanup });
    expect(find(tree, (item) => item.props.role === 'alert').props.children).toBe(
      'cannot reach the engine',
    );
    expect(find(tree, (item) => item.type === 'button').props.disabled).toBe(false);
  });
});

it('previews cleanup with unmatched visible candidates clearly reported', async () => {
  const path = '../../bb-plugin-postbox/cleanup-action.tsx';
  const { CleanupAction } = (await import(path)) as {
    CleanupAction: (props: {
      cleanup: () => Promise<unknown>;
      preview: () => Promise<unknown>;
      audit: () => Promise<unknown>;
    }) => Element;
  };
  const props = {
    cleanup: vi.fn(),
    preview: vi.fn().mockResolvedValue({
      ok: true,
      data: {
        version: 1,
        examined: 1,
        eligible: 1,
        updated: 0,
        archived: 0,
        skipped: 0,
        errors: 0,
        entries: [],
        omitted: 0,
      },
    }),
    audit: vi.fn().mockResolvedValue({
      ok: true,
      data: {
        version: 1,
        scope: 'visible unarchived Postbox-looking threads',
        candidates: 2,
        matched: 1,
        unmatched: 1,
        entries: [{ id: 'unknown', title: 'postbox worker unknown' }],
        omitted: 0,
      },
    }),
  };
  hooks.cursor = 0;
  let tree = CleanupAction(props);
  const button = find(
    tree,
    (item) => item.type === 'button' && String(item.props.children) === 'Preview finished threads',
  );
  await (button.props.onClick as () => Promise<void>)();
  hooks.cursor = 0;
  tree = CleanupAction(props);
  expect(JSON.stringify(tree)).toContain('1 unmatched');
  expect(JSON.stringify(tree)).toContain('unknown');
  expect(props.cleanup).not.toHaveBeenCalled();
});
