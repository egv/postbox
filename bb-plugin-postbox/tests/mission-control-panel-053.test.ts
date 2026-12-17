import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CrewBoardResponse,
  CrewHistoryResponse,
  MissionControlResponse,
} from '../../src/contracts/mission-control';

// Minimal DOM shim for mounting React 19 with createRoot + act in Node
class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  _text = '';
  value = '';
  checked = false;
  disabled = false;
  type = '';
  clientWidth = 1280;

  constructor(nodeType: number, nodeName: string, doc: MiniDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeName;
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get nodeValue() {
    return this._text;
  }
  set nodeValue(v: string) {
    this._text = String(v ?? '');
  }
  get textContent(): string {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    if (this.nodeType === 3) {
      this._text = String(v ?? '');
    } else {
      this.childNodes = [];
      if (v) this.appendChild(this.ownerDocument.createTextNode(String(v)));
    }
  }
  get className() {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val));
    if (name === 'value') this.value = String(val);
    if (name === 'type') this.type = String(val);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean }) {
    ev.target = ev.target ?? this;
    let cur: MiniNode | null = this;
    while (cur) {
      ev.currentTarget = cur;
      for (const fn of cur.listeners.get(ev.type) ?? []) fn(ev);
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return true;
  }
  focus() {}
  blur() {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
  }
}

class MiniDocument extends MiniNode {
  body: MiniNode;
  documentElement: MiniNode;
  defaultView: unknown = null;
  constructor() {
    super(9, '#document', null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniNode(1, 'HTML', this);
    this.body = new MiniNode(1, 'BODY', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createElementNS(_ns: string, tag: string) {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createTextNode(text: string) {
    const n = new MiniNode(3, '#text', this);
    n._text = String(text ?? '');
    return n;
  }
  createComment(text: string) {
    const n = new MiniNode(8, '#comment', this);
    n._text = String(text ?? '');
    return n;
  }
  createDocumentFragment() {
    return new MiniNode(11, '#document-fragment', this);
  }
}

function findAll(root: MiniNode, pred: (n: MiniNode) => boolean): MiniNode[] {
  const out: MiniNode[] = [];
  const walk = (n: MiniNode) => {
    if (pred(n)) out.push(n);
    for (const c of n.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function clickNode(node: MiniNode) {
  node.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as { type: string; bubbles: boolean });
}

const mockRpcCall = vi.fn();
const mockToPluginPanel = vi.fn();
const mockThreadsList = vi.fn(async () => []);
const mockThreadsGet = vi.fn(async () => null);
const stableRpc = { call: mockRpcCall };
const stableNav = { toPluginPanel: mockToPluginPanel };
const stableContext = { projectId: null };
const stableSdk = { threads: { list: mockThreadsList, get: mockThreadsGet } };

vi.mock('@get-bb/plugin-sdk/app', () => ({
  definePluginApp: (fn: unknown) => fn,
  useRpc: () => stableRpc,
  useBbContext: () => stableContext,
  useBbNavigate: () => stableNav,
  useSdk: () => stableSdk,
}));
vi.mock('../components/ui/icon', () => ({ Icon: () => null }));

function makeBoard(
  runId: string,
  state: CrewBoardResponse['state'] = 'executing',
  title = `Run ${runId}`,
): CrewBoardResponse {
  return {
    runId,
    sourceKind: 'local_crew',
    title,
    brief: `Brief for ${runId}`,
    state,
    bucket: state === 'done' ? 'recent_completed' : 'active',
    stage: state === 'done' ? 'delivered' : 'in_dev',
    ownerNeeded: false,
    waitReason: 'none',
    currentWave: 1,
    totalWaves: 1,
    horizon: {
      calibrating: true,
      estimatedRemainingSeconds: null,
      stageTelemetry: [],
    },
    counts: {
      totalTasks: 1,
      shippedTasks: state === 'done' ? 1 : 0,
      activeTasks: state === 'done' ? 0 : 1,
      blockedTasks: 0,
      needsAuthorTasks: 0,
      needsTriageTasks: 0,
    },
    github: null,
    tokenUsage: {
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      totalTokens: 150,
      estimatedCostUsd: 0.01,
    },
    updatedAt: '2026-06-15T12:00:00.000Z',
    createdAt: '2026-06-15T11:00:00.000Z',
    activeMembersCount: state === 'done' ? 0 : 2,
    historicalMembersCount: 2,
    charterSha256: null,
    tasks: [
      {
        taskId: `${runId}:T1`,
        title: 'Implement feature',
        description: 'Implement feature',
        role: 'worker',
        state: state === 'done' ? 'completed' : 'claimed',
        stage: state === 'done' ? 'delivered' : 'in_dev',
        waveIndex: 0,
        dependsOn: [],
        attempt: 1,
        maxAttempts: 3,
        ownerNeeded: false,
        waitReason: 'none',
        assignee: null,
        decisionsCount: 0,
        updatedAt: '2026-06-15T12:00:00.000Z',
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
        reviewedSha: null,
        integratedSha: null,
      },
    ],
  };
}

function makeSnapshot(): MissionControlResponse {
  return {
    generatedAt: '2026-06-15T12:00:00.000Z',
    attentionCounts: {
      needsAuthor: 1,
      needsTriage: 2,
      silentSlots: 3,
      hibernatingSlots: 4,
    },
    buckets: {
      needsAttention: [],
      active: [makeBoard('run-active-1', 'executing', 'Alpha Active Run')],
      recentCompleted: [makeBoard('run-done-1', 'done', 'Beta Done Run')],
      historyCount: 42,
    },
    contributorPool: [
      {
        nodeId: 'node-busy',
        label: 'node-busy',
        sourceKind: 'local_crew',
        state: 'online',
        roles: ['worker'],
        providers: ['codex'],
        maxConcurrency: 2,
        quotaStates: [],
        activeAssignments: [
          {
            runId: 'run-active-1',
            taskId: 'run-active-1:T1',
            attempt: 1,
            role: 'worker',
            pulse: {
              phase: 'editing',
              summary: 'Working',
              lastHeartbeatAt: '2026-06-15T12:00:00.000Z',
              isSilent: false,
              recentSteps: [],
              stepCount: 1,
              activeSubagents: 0,
              tokenUsage: null,
            },
          },
        ],
      },
      {
        nodeId: 'node-hibernating',
        label: 'node-hibernating',
        sourceKind: 'local_crew',
        state: 'paused_limit',
        roles: ['worker'],
        providers: ['codex'],
        maxConcurrency: 2,
        quotaStates: [],
        activeAssignments: [],
      },
      {
        nodeId: 'node-idle',
        label: 'node-idle',
        sourceKind: 'local_crew',
        state: 'online',
        roles: ['worker'],
        providers: ['codex'],
        maxConcurrency: 2,
        quotaStates: [],
        activeAssignments: [],
      },
    ] as unknown as MissionControlResponse['contributorPool'],
  };
}

describe('Feature 053 (FR-004): Unified Full-Width 3-Pane Mission Control Plugin Panel', () => {
  let doc: MiniDocument;
  let container: MiniNode;
  let root: Root | null = null;
  const origDoc = (globalThis as unknown as Record<string, unknown>).document;
  const origWin = (globalThis as unknown as Record<string, unknown>).window;
  const origIS_ACT = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    doc = new MiniDocument();
    container = doc.createElement('div');
    doc.body.appendChild(container);
    const win = {
      document: doc,
      innerWidth: 1280,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      navigator: { userAgent: 'node' },
      HTMLElement: MiniNode,
      HTMLIFrameElement: MiniNode,
      Element: MiniNode,
      Node: MiniNode,
    };
    doc.defaultView = win;
    (globalThis as unknown as Record<string, unknown>).document = doc;
    (globalThis as unknown as Record<string, unknown>).window = win;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = MiniNode;
    (globalThis as unknown as Record<string, unknown>).HTMLIFrameElement = MiniNode;
    (globalThis as unknown as Record<string, unknown>).Element = MiniNode;
    (globalThis as unknown as Record<string, unknown>).Node = MiniNode;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.useRealTimers();
    vi.clearAllMocks();
    (globalThis as unknown as Record<string, unknown>).document = origDoc;
    (globalThis as unknown as Record<string, unknown>).window = origWin;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = origIS_ACT;
  });

  it('mounts 3-pane console with positive getMissionControlNow, zero listRuns/redundant getRunBoard, single lazy History + Load more pagination, and pool Active/All toggle', async () => {
    const snapshot = makeSnapshot();
    const active = snapshot.buckets.active[0]!;
    active.attention = [{kind: 'deferred', reason: 'technical', deferredUntil: '2026-06-16T08:30:00Z'}];
    active.tasks[0]!.attention = active.attention;
    active.tasks[0]!.waitReason = 'input_deferred';
    snapshot.attentionCounts.needsAuthor = 0;
    snapshot.attentionCounts.deferred = 1;
    const page1: CrewHistoryResponse = {
      runs: [
        {
          id: 'run-hist-1',
          title: 'Old run 1',
          state: 'done',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T01:00:00.000Z',
          counts: { tasks: 2, shipped: 2, needsHuman: 0, failed: 0, blocked: 0 },
        },
      ],
      nextCursor: '2026-05-01T01:00:00.000Z|run-hist-1',
      total: 42,
    };
    const page2: CrewHistoryResponse = {
      runs: [
        {
          id: 'run-hist-2',
          title: 'Old run 2',
          state: 'stopped',
          createdAt: '2026-04-01T00:00:00.000Z',
          updatedAt: '2026-04-01T01:00:00.000Z',
          counts: { tasks: 1, shipped: 0, needsHuman: 0, failed: 0, blocked: 0 },
        },
      ],
      nextCursor: null,
      total: 42,
    };

    mockRpcCall.mockImplementation(async (method: string, args?: Record<string, unknown>) => {
      if (method === 'getMissionControlNow') return { ok: true, data: snapshot };
      if (method === 'listHistoryRuns') {
        return { ok: true, data: args?.cursor ? page2 : page1 };
      }
      if (method === 'getRun') {
        const id = String(args?.runId ?? 'run-active-1');
        const isTerminal = id.includes('hist') || id.includes('done');
        return {
          ok: true,
          data: {
            id,
            title: `Run ${id}`,
            state: isTerminal ? 'done' : 'executing',
            createdAt: '2026-06-15T11:00:00.000Z',
            counts: { tasks: 1, shipped: 0, needsHuman: 0, failed: 0, blocked: 0 },
            summary: null,
            tasks: [],
            members: [
              {
                id: 'member-w1',
                role: 'worker',
                state: isTerminal ? 'finished' : 'active',
                bbThreadId: isTerminal ? 'thr-hist-1' : 'thr-worker-1',
                currentActivity: isTerminal ? null : 'working',
              },
            ],
          },
        };
      }
      if (method === 'getRunBoard') {
        return { ok: true, data: makeBoard(String(args?.runId ?? 'run-hist-1'), 'done') };
      }
      if (method === 'getActivity') return { ok: true, data: [] };
      return { ok: true, data: null };
    });

    // @ts-expect-error The plugin project configures JSX.
    const { PostboxPage } = await import('../app');
    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(createElement(PostboxPage));
    });

    // Positive getMissionControlNow call, ZERO listRuns, ZERO listHistoryRuns, ZERO redundant getRunBoard
    const countOf = (m: string) => mockRpcCall.mock.calls.filter((c) => c[0] === m).length;
    expect(countOf('getMissionControlNow')).toBeGreaterThan(0);
    expect(countOf('getRun')).toBeGreaterThan(0);
    expect(countOf('getActivity')).toBeGreaterThan(0);
    expect(mockThreadsList.mock.calls.length).toBeGreaterThan(0);
    expect(countOf('listRuns')).toBe(0);
    expect(countOf('listHistoryRuns')).toBe(0);
    expect(countOf('getRunBoard')).toBe(0);

    // Active run continues polling getMissionControlNow, getRun, getActivity, and readMemberRuntime without getRunBoard/listRuns
    const activeNowBefore = countOf('getMissionControlNow');
    const activeRunBefore = countOf('getRun');
    const activeActBefore = countOf('getActivity');
    const activeThreadsBefore = mockThreadsList.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(countOf('getMissionControlNow')).toBeGreaterThan(activeNowBefore);
    expect(countOf('getRun')).toBeGreaterThan(activeRunBefore);
    expect(countOf('getActivity')).toBeGreaterThan(activeActBefore);
    expect(mockThreadsList.mock.calls.length).toBeGreaterThan(activeThreadsBefore);
    expect(countOf('getRunBoard')).toBe(0);
    expect(countOf('listRuns')).toBe(0);

    // Direct Now bucket label "Running" (not legacy "Active")
    expect(container.textContent).toContain('Running');
    expect(container.textContent).toContain('Deferred: 1');
    expect(container.textContent).toContain('Needs Author: 0');
    const rail = findAll(container, n => n.tagName === 'BUTTON' && n.textContent.includes('Alpha Active Run'))[0]!;
    expect(rail.textContent).toContain('Deferred');
    expect(rail.textContent).not.toContain('Needs Author');
    expect(container.textContent).toContain('Technical coordination until 2026-06-16 08:30 UTC');

    // Rail search input filters runs and preserves selected run across refreshed snapshots
    const searchInput = findAll(
      container,
      (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === 'Filter runs',
    )[0];
    expect(searchInput).toBeDefined();
    await act(async () => {
      const propsKey = Object.keys(searchInput!).find((k) => k.startsWith('__reactProps$'));
      const onChange = propsKey
        ? (searchInput as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]?.onChange
        : undefined;
      onChange?.({ target: { value: 'Beta Done' } });
    });
    expect(container.textContent).toContain('Beta Done Run');
    expect(container.textContent).not.toContain('Alpha Active Run');
    // Clear search filter
    await act(async () => {
      const propsKey = Object.keys(searchInput!).find((k) => k.startsWith('__reactProps$'));
      const onChange = propsKey
        ? (searchInput as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]?.onChange
        : undefined;
      onChange?.({ target: { value: '' } });
    });

    // 3-pane layout: rail + Kanban + Task X-Ray Inspector
    expect(findAll(container, (n) => n.getAttribute('aria-label') === 'Crew runs rail')).toHaveLength(1);
    expect(findAll(container, (n) => n.getAttribute('aria-label') === 'Task X-Ray')).toHaveLength(1);
    expect(container.textContent).toContain('Implement feature');

    // Single History (42) toggle (no duplicate legacy CrewRunSections toggle)
    const historyButtons = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('History (42)'),
    );
    expect(historyButtons).toHaveLength(1);

    // Expand History lazily -> fetches page 1
    await act(async () => {
      clickNode(historyButtons[0]!);
    });
    expect(mockRpcCall).toHaveBeenCalledWith('listHistoryRuns', { limit: 50 });
    expect(container.textContent).toContain('Old run 1');

    // Click Load more -> fetches page 2 with nextCursor and appends Old run 2
    const loadMoreBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Load more'),
    )[0];
    expect(loadMoreBtn).toBeDefined();
    await act(async () => {
      clickNode(loadMoreBtn!);
    });
    expect(mockRpcCall).toHaveBeenCalledWith('listHistoryRuns', {
      limit: 50,
      cursor: '2026-05-01T01:00:00.000Z|run-hist-1',
    });
    expect(container.textContent).toContain('Old run 1');
    expect(container.textContent).toContain('Old run 2');

    // Switch to Live Contributor Pool tab and test Active only vs All
    const poolTabBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Live Contributor Pool'),
    )[0]!;
    await act(async () => {
      clickNode(poolTabBtn);
    });
    expect(container.textContent).toContain('node-busy');
    expect(container.textContent).toContain('node-hibernating');
    expect(container.textContent).not.toContain('node-idle');

    const allToggleBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'All',
    )[0]!;
    await act(async () => {
      clickNode(allToggleBtn);
    });
    expect(container.textContent).toContain('node-idle');

    // Select a terminal history run absent from Now and verify polling stops across multiple ticks
    const histRunBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Old run 1'),
    )[0]!;
    await act(async () => {
      clickNode(histRunBtn);
    });
    // Snapshot call counts after initial load of terminal run
    const getNowAfterLoad = countOf('getMissionControlNow');
    const getRunAfterLoad = countOf('getRun');
    const getBoardAfterLoad = countOf('getRunBoard');
    const getActAfterLoad = countOf('getActivity');
    const threadsListAfterLoad = mockThreadsList.mock.calls.length;
    expect(getBoardAfterLoad).toBeGreaterThan(0);
    expect(threadsListAfterLoad).toBeGreaterThan(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // Per-run polls stop for terminal run, while getMissionControlNow keeps ticking
    expect(countOf('getMissionControlNow')).toBeGreaterThan(getNowAfterLoad);
    expect(countOf('getRun')).toBe(getRunAfterLoad);
    expect(countOf('getRunBoard')).toBe(getBoardAfterLoad);
    expect(countOf('getActivity')).toBe(getActAfterLoad);
    expect(mockThreadsList.mock.calls.length).toBe(threadsListAfterLoad);
  });

  it('keys TaskXRayInspector by task so switching needs_human tasks resets draft recovery state', async () => {
    // @ts-expect-error The plugin project configures JSX.
    const { PipelineBoard } = await import('../mission-control-board');
    const board = makeBoard('run-two-tasks', 'executing');
    board.tasks = [
      {
        ...board.tasks[0]!,
        taskId: 'run-two-tasks:A',
        title: 'Task Alpha',
        state: 'needs_human',
        stage: 'in_dev',
      },
      {
        ...board.tasks[0]!,
        taskId: 'run-two-tasks:B',
        title: 'Task Beta',
        state: 'needs_human',
        stage: 'in_dev',
      },
    ];

    const submitted: Array<{ taskId: string; draft: string }> = [];
    function DraftProbe({ taskId }: { taskId: string }) {
      const [draft, setDraft] = useState('');
      return createElement(
        'div',
        null,
        createElement('input', {
          'aria-label': 'Retry guidance',
          value: draft,
          onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
        }),
        createElement(
          'button',
          { type: 'button', onClick: () => submitted.push({ taskId, draft }) },
          'Submit retry',
        ),
      );
    }

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(
        createElement(PipelineBoard, {
          board,
          renderTaskActions: (card: CrewBoardResponse['tasks'][number]) =>
            createElement(DraftProbe, { taskId: card.taskId }),
        }),
      );
    });

    // Type draft for Task Alpha inside Task X-Ray Inspector
    const getXray = () =>
      findAll(container, (n) => n.getAttribute('aria-label') === 'Task X-Ray')[0]!;
    const inputA = findAll(
      getXray(),
      (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === 'Retry guidance',
    )[0]!;
    await act(async () => {
      const propsKey = Object.keys(inputA).find((k) => k.startsWith('__reactProps$'));
      const onChange = propsKey
        ? (inputA as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]?.onChange
        : undefined;
      onChange?.({ target: { value: 'Fix only Task Alpha' } });
    });

    // Switch inspector to Task Beta
    const taskBetaBtn = findAll(container, (n) => {
      if (!n.textContent.includes('Task Beta')) return false;
      const propsKey = Object.keys(n).find((k) => k.startsWith('__reactProps$'));
      return Boolean(
        propsKey &&
          typeof (n as unknown as Record<string, { onClick?: unknown }>)[propsKey]?.onClick ===
            'function',
      );
    }).at(-1)!;
    await act(async () => {
      const propsKey = Object.keys(taskBetaBtn).find((k) => k.startsWith('__reactProps$'))!;
      const onClick = (taskBetaBtn as unknown as Record<string, { onClick?: () => void }>)[propsKey]
        ?.onClick;
      onClick?.();
    });

    // Submit on Task Beta inside Task X-Ray Inspector — draft must be empty, NOT Task Alpha's text
    const submitBtn = findAll(
      getXray(),
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Submit retry',
    )[0]!;
    await act(async () => {
      clickNode(submitBtn);
    });
    expect(submitted).toEqual([{ taskId: 'run-two-tasks:B', draft: '' }]);
  });

  it('bounds narrow-viewport rail height so expanded history cannot collapse the workspace', async () => {
    const win = (globalThis as unknown as { window: { innerWidth: number } }).window;
    const prevWidth = win.innerWidth;
    const prevCreate = doc.createElement.bind(doc);
    win.innerWidth = 640;
    doc.createElement = (tag: string) => {
      const node = prevCreate(tag);
      node.clientWidth = 640;
      return node;
    };
    try {
      const snapshot = makeSnapshot();
      mockRpcCall.mockImplementation(async (method: string) => {
        if (method === 'getMissionControlNow') return { ok: true, data: snapshot };
        return { ok: true, data: null };
      });
      // @ts-expect-error The plugin project configures JSX.
      const { PostboxPage } = await import('../app');
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root!.render(createElement(PostboxPage));
      });
      const rail = findAll(container, (n) => n.getAttribute('aria-label') === 'Crew runs rail')[0]!;
      const main = findAll(container, (n) => n.tagName === 'MAIN')[0]!;
      expect(rail.getAttribute('class')).toContain('max-h-[40vh]');
      expect(main.getAttribute('class')).toContain('min-h-[240px]');
    } finally {
      doc.createElement = prevCreate;
      win.innerWidth = prevWidth;
    }
  });

  it('restores selected run and tab from incoming navPanel subPath/search deep links', async () => {
    const snapshot = makeSnapshot();
    mockRpcCall.mockImplementation(async (method: string) => {
      if (method === 'getMissionControlNow') return { ok: true, data: snapshot };
      if (method === 'getRun') {
        return {
          ok: true,
          data: {
            id: 'run-done-1',
            title: 'Beta Done Run',
            state: 'done',
            createdAt: '2026-06-15T11:00:00.000Z',
            counts: { tasks: 1, shipped: 1, needsHuman: 0, failed: 0, blocked: 0 },
            summary: null,
            tasks: [],
            members: [],
          },
        };
      }
      if (method === 'getActivity') return { ok: true, data: [] };
      return { ok: true, data: null };
    });

    // @ts-expect-error The plugin project configures JSX.
    const { PostboxPage, parsePanelLocation } = await import('../app');
    expect(parsePanelLocation('runs/run-done-1/decisions')).toEqual({
      runId: 'run-done-1',
      tab: 'decisions',
    });
    expect(parsePanelLocation('runs/run-done-1', '?tab=pool')).toEqual({
      runId: 'run-done-1',
      tab: 'pool',
    });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root!.render(createElement(PostboxPage, { subPath: 'runs/run-done-1/decisions' }));
    });

    // Deep-linked run-done-1 is preserved (NOT overwritten by auto-select of run-active-1)
    expect(mockRpcCall).toHaveBeenCalledWith('getRun', { runId: 'run-done-1' });
    const decisionsTab = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Decisions & Activity'),
    )[0]!;
    expect(decisionsTab.getAttribute('aria-pressed')).toBe('true');
  });
});
