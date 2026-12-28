import { expect, it } from 'vitest';
import { buildMissionControlDocument } from '../src/http/routes/mission-control-web';
import { descendants, missionControlBrowser, type DomElement } from './helpers/mission-control-dom';

const cachedTitle = 'Cached issue title '.repeat(18).trim();
const metadata = (number: number, title = cachedTitle) => ({
  issueNumber: number,
  title,
  state: 'open',
  labels: ['bug', 'needs review'],
  bodyExcerpt: 'The full cached excerpt <script>must stay text</script>.',
  htmlUrl: `https://github.com/acme/project/issues/${number}`,
  fetchedAt: '2026-01-01T00:00:00.000Z',
});
const issue = (number: number, title = cachedTitle) => ({
  repo: 'acme/project',
  issueNumber: number,
  issueUrl: `https://github.com/acme/project/issues/${number}`,
  issueMetadata: metadata(number, title),
});
function fixtureBoard(runId: string, number: number) {
  const dependency = {
    peerRunId: 'run-peer',
    direction: 'downstream',
    state: 'upstream_failed',
    gitMode: 'wait_only',
    peerDisplay: { runId: 'run-peer', ...issue(219, 'Downstream cached title') },
  };
  return {
    runId,
    title: 'Run prose differs from the issue title',
    state: 'executing',
    bucket: 'active',
    updatedAt: '2026-01-01T00:00:00.000Z',
    currentWave: 0,
    totalWaves: 0,
    horizon: { calibrating: true, stageTelemetry: [] },
    counts: { shippedTasks: 0, totalTasks: 0 },
    tasks: [],
    github: issue(number),
    crossCrew: {
      pacts: [],
      dependencies: ['dep-a', 'dep-b', 'dep-c'].map((depId) => ({ ...dependency, depId })),
      dependencyGroups: [{ ...dependency, dependentTaskCount: 2, runWideDependencyCount: 1 }],
      conflictWarnings: [],
    },
  };
}
async function dashboard() {
  const board = fixtureBoard('run-main', 218);
  const peer = fixtureBoard('run-peer', 219);
  peer.crossCrew = { pacts: [], dependencies: [], dependencyGroups: [], conflictWarnings: [] };
  const boards = [board, peer];
  const buckets = {
    needsAttention: [] as typeof boards,
    active: boards,
    recentCompleted: [] as typeof boards,
    historyCount: 0,
  };
  const browser = await missionControlBrowser(
    buildMissionControlDocument().html,
    () => ({
      generatedAt: '2026-01-01T00:00:00.000Z',
      buckets: structuredClone(buckets),
      history: [],
      attentionCounts: {},
      contributorPool: [],
    }),
    { selectedRun: board.runId },
  );
  return { ...browser, board, peer, buckets };
}
const first = (node: DomElement, className: string) => {
  const result = descendants(node, className)[0];
  expect(result, className + ' exists').toBeDefined();
  return result!;
};

it('reuses cached issue labels in sidebar cards, run headers and peer identities with safe links', async () => {
  const browser = await dashboard();
  const sidebar = first(browser.node('running'), 'run');
  const heading = first(browser.node('board'), 'board-title');
  for (const context of [sidebar, heading]) {
    const label = first(context, 'issue-label');
    expect(label.text).toContain('#218');
    expect(label.text).toContain('Cached issue title');
    const anchor = first(label, 'issue-link');
    expect(anchor.text).toContain('#218');
    expect(anchor.text).toContain('Cached issue title');
    expect(anchor.href).toBe('https://github.com/acme/project/issues/218');
    expect(anchor.target).toBe('_blank');
    expect(anchor.rel).toBe('noopener noreferrer');
  }
  const group = first(browser.node('board'), 'dependency-group');
  expect(first(group, 'issue-label').text).toContain('#219');
  expect(first(group, 'issue-label').text).toContain('Downstream cached title');
  expect(first(group, 'peer-run-link').href).toContain('run=run-peer');
  for (const button of browser.document.querySelectorAll('button'))
    expect(button.querySelectorAll('a,button'), 'interactive controls must not be nested').toEqual(
      [],
    );
  expect(first(sidebar, 'run-select').tagName).toBe('BUTTON');
});

it('opens full cached preview by hover, keyboard focus and click, and dismisses with Escape', async () => {
  const browser = await dashboard();
  const label = first(first(browser.node('running'), 'run'), 'issue-label');
  const toggle = first(label, 'issue-preview-toggle');
  const preview = first(label, 'issue-preview');
  expect(preview.hidden).toBe(true);
  label.fire('mouseenter');
  expect(preview.hidden).toBe(false);
  for (const text of [cachedTitle, 'open', 'bug', 'needs review', metadata(218).bodyExcerpt])
    expect(preview.text).toContain(text);
  expect(preview.querySelectorAll('script')).toEqual([]);
  label.fire('mouseleave');
  expect(preview.hidden).toBe(true);
  toggle.focus();
  expect(preview.hidden).toBe(false);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  toggle.fire('keydown', { key: 'Escape' });
  expect(preview.hidden).toBe(true);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(browser.document.activeElement === toggle, 'focus stays on the matching control').toBe(
    true,
  );
  toggle.click();
  expect(preview.hidden).toBe(false);
  label.fire('mouseleave');
  expect(preview.hidden).toBe(false);
  toggle.fire('keydown', { key: 'Escape' });
  expect(preview.hidden).toBe(true);
  expect(browser.requests).toEqual(['/mission-control/data']);
});

it('retains the focused preview control and disclosure across polling and metadata changes', async () => {
  const browser = await dashboard();
  for (const container of ['running', 'board']) {
    const label = first(browser.node(container), 'issue-label');
    const toggle = first(label, 'issue-preview-toggle');
    toggle.focus();
    toggle.click();
    browser.board.github.issueMetadata.title =
      'Updated full cached title ' + container + ' ' + cachedTitle;
    browser.board.updatedAt = '2026-01-01T00:01:00.000Z';
    for (let tick = 0; tick < 3; tick += 1) {
      await browser.poll();
      const current = first(browser.node(container), 'issue-label');
      expect(
        browser.document.activeElement === first(current, 'issue-preview-toggle'),
        'focus stays on the matching control',
      ).toBe(true);
      expect(browser.document.activeElement?.isConnected).toBe(true);
      expect(first(current, 'issue-preview').hidden).toBe(false);
      expect(first(current, 'issue-preview').text).toContain('Updated full cached title');
    }
    browser.document.activeElement!.fire('keydown', { key: 'Escape' });
    await browser.poll();
    expect(first(first(browser.node(container), 'issue-label'), 'issue-preview').hidden).toBe(true);
  }
});

it('renders grouped dependencies once with distinct task counts and direction-aware terminal wording', async () => {
  const browser = await dashboard();
  browser.board.state = 'stopped';
  await browser.poll();
  expect(descendants(browser.node('board'), 'dependency-group')).toHaveLength(1);
  let group = first(browser.node('board'), 'dependency-group');
  expect(group.text).toContain('Downstream #219 blocked (this run stopped)');
  expect(group.text).toContain('2 dependent tasks');
  expect(group.text).not.toContain('3 dependent tasks');
  expect(group.text).not.toContain('upstream failed');
  browser.board.state = 'failed';
  await browser.poll();
  group = first(browser.node('board'), 'dependency-group');
  expect(group.text).toContain('Downstream #219 blocked (this run failed)');
});

it('keeps peer issue links and previews separate from selecting another run', async () => {
  const browser = await dashboard();
  const cards = descendants(browser.node('running'), 'run');
  const peerCard = cards.find((card) => card.dataset.runId === 'run-peer')!;
  const label = first(peerCard, 'issue-label');
  first(label, 'issue-link').click();
  first(label, 'issue-preview-toggle').click();
  expect(browser.requests).toEqual(['/mission-control/data']);
  expect(first(browser.node('board'), 'board-title').text).toContain('#218');
  expect(first(label, 'issue-preview').hidden).toBe(false);
});

it('retains a focused external issue link through changed polling data', async () => {
  const browser = await dashboard();
  const label = first(first(browser.node('running'), 'run'), 'issue-label');
  first(label, 'issue-link').focus();
  browser.board.github.issueMetadata.title = 'New cached title';
  await browser.poll();
  const current = first(first(browser.node('running'), 'run'), 'issue-label');
  expect(
    browser.document.activeElement === first(current, 'issue-link'),
    'focus stays on the matching control',
  ).toBe(true);
  expect(browser.document.activeElement?.isConnected).toBe(true);
  expect(first(current, 'issue-preview').hidden).toBe(false);
});

it('keeps unavailable metadata explicit and does not invent hidden peer navigation', async () => {
  const browser = await dashboard();
  Object.assign(browser.board.github, { issueMetadata: undefined });
  Object.assign(browser.board.crossCrew.dependencyGroups[0]!, { peerDisplay: undefined });
  await browser.poll();
  const label = first(first(browser.node('running'), 'run'), 'issue-label');
  expect(label.text).toContain('#218');
  expect(label.text).toMatch(/(?:title|metadata).*unavailable|not cached/i);
  const group = first(browser.node('board'), 'dependency-group');
  expect(group.text).toContain('Peer');
  expect(descendants(group, 'peer-run-link')).toHaveLength(0);
  expect(descendants(group, 'issue-link')).toHaveLength(0);
});

it('opens a different issue when keyboard focus moves after Escape dismissal', async () => {
  const browser = await dashboard();
  const cards = descendants(browser.node('running'), 'run');
  const current = first(cards[0]!, 'issue-label');
  const next = first(cards[1]!, 'issue-label');
  const currentToggle = first(current, 'issue-preview-toggle');
  currentToggle.focus();
  currentToggle.fire('keydown', { key: 'Escape' });
  expect(first(current, 'issue-preview').hidden).toBe(true);
  first(next, 'issue-preview-toggle').focus();
  expect(first(next, 'issue-preview').hidden).toBe(false);
  expect(first(current, 'issue-preview').hidden).toBe(true);
});

it.each(['issue-link', 'peer-run-link'])(
  'preserves focused peer %s across a dependency state change',
  async (className) => {
    const browser = await dashboard();
    const dependency = browser.board.crossCrew.dependencyGroups[0]!;
    dependency.state = 'waiting';
    await browser.poll();
    const group = first(browser.node('board'), 'dependency-group');
    first(group, className).focus();
    dependency.state = 'satisfied';
    dependency.peerDisplay.issueMetadata.title = 'Updated peer cache title';
    await browser.poll();
    const current = first(browser.node('board'), 'dependency-group');
    expect(
      browser.document.activeElement === first(current, className),
      'focus stays on the matching control',
    ).toBe(true);
    expect(browser.document.activeElement?.isConnected).toBe(true);
    if (className === 'issue-link') expect(first(current, 'issue-preview').hidden).toBe(false);
  },
);

it.each([
  ['running', 'issue-preview-toggle'],
  ['board', 'issue-preview-toggle'],
  ['board', 'issue-link'],
  ['board', 'peer-run-link'],
] as const)(
  'preserves %s peer %s focus when dependency groups merge',
  async (container, className) => {
    const browser = await dashboard();
    const dependency = browser.board.crossCrew.dependencyGroups[0]!;
    browser.board.crossCrew.dependencyGroups = [
      { ...dependency, state: 'satisfied', dependentTaskCount: 1 },
      { ...dependency, state: 'waiting', dependentTaskCount: 2 },
    ];
    await browser.poll();
    const groups = descendants(browser.node(container), 'dependency-group');
    expect(groups).toHaveLength(2);
    const focused = first(groups[1]!, className);
    if (className === 'issue-preview-toggle') focused.click();
    else focused.focus();
    browser.board.updatedAt = '2026-01-01T00:01:00.000Z';
    await browser.poll();
    expect(
      browser.document.activeElement ===
        first(descendants(browser.node(container), 'dependency-group')[1]!, className),
      'focus stays on the exact group while both groups exist',
    ).toBe(true);

    browser.board.crossCrew.dependencyGroups = [
      { ...dependency, state: 'satisfied', dependentTaskCount: 3 },
    ];
    for (let tick = 0; tick < 2; tick += 1) {
      await browser.poll();
      const merged = descendants(browser.node(container), 'dependency-group');
      expect(merged).toHaveLength(1);
      expect(merged[0]!.text).toContain('3 dependent tasks');
      expect(
        browser.document.activeElement === first(merged[0]!, className),
        'focus moves to the corresponding surviving peer control',
      ).toBe(true);
      expect(browser.document.activeElement?.isConnected).toBe(true);
    }
    if (className === 'issue-preview-toggle') {
      first(browser.node('running'), 'run-select').focus();
      expect(
        first(first(browser.node(container), 'dependency-group'), 'issue-preview').hidden,
      ).toBe(false);
    }
  },
);

it.each(['running', 'board'])(
  'retains Escape dismissal when the focused %s dependency preview merges into another group',
  async (container) => {
    const browser = await dashboard();
    const dependency = browser.board.crossCrew.dependencyGroups[0]!;
    browser.board.crossCrew.dependencyGroups = [
      { ...dependency, state: 'satisfied' },
      { ...dependency, state: 'waiting' },
    ];
    await browser.poll();
    const second = descendants(browser.node(container), 'dependency-group')[1]!;
    const toggle = first(second, 'issue-preview-toggle');
    toggle.focus();
    toggle.fire('keydown', { key: 'Escape' });
    browser.board.crossCrew.dependencyGroups.splice(1, 1);
    for (let tick = 0; tick < 2; tick += 1) {
      await browser.poll();
      const merged = first(browser.node(container), 'dependency-group');
      expect(
        browser.document.activeElement === first(merged, 'issue-preview-toggle'),
        'dismissed preview retains focus on the surviving control',
      ).toBe(true);
      expect(first(merged, 'issue-preview').hidden).toBe(true);
      expect(first(merged, 'issue-preview-toggle').getAttribute('aria-expanded')).toBe('false');
    }
  },
);

it.each(['running', 'board'])(
  'keeps the surviving %s preview pinned when an inactive peer preview merges with run-link focus',
  async (container) => {
    const browser = await dashboard();
    const dependency = browser.board.crossCrew.dependencyGroups[0]!;
    browser.board.crossCrew.dependencyGroups = [
      { ...dependency, state: 'satisfied', dependentTaskCount: 1 },
      { ...dependency, state: 'waiting', dependentTaskCount: 2 },
    ];
    await browser.poll();
    const groups = descendants(browser.node(container), 'dependency-group');
    expect(groups).toHaveLength(2);
    first(groups[0]!, 'issue-preview-toggle').click();
    first(groups[1]!, 'peer-run-link').focus();
    expect(first(groups[0]!, 'issue-preview').hidden).toBe(false);
    expect(first(groups[1]!, 'issue-preview').hidden).toBe(true);

    browser.board.crossCrew.dependencyGroups = [
      { ...dependency, state: 'satisfied', dependentTaskCount: 3 },
    ];
    for (let tick = 0; tick < 3; tick += 1) {
      await browser.poll();
      const merged = descendants(browser.node(container), 'dependency-group');
      expect(merged).toHaveLength(1);
      expect(
        browser.document.activeElement === first(merged[0]!, 'peer-run-link'),
        'run-link focus migrates without dismissing the surviving preview',
      ).toBe(true);
      expect(browser.document.activeElement?.isConnected).toBe(true);
      expect(first(merged[0]!, 'issue-preview').hidden).toBe(false);
      expect(first(merged[0]!, 'issue-preview-toggle').getAttribute('aria-expanded')).toBe('true');
    }
    const merged = first(browser.node(container), 'dependency-group');
    first(browser.node('running'), 'run-select').focus();
    expect(first(merged, 'issue-preview').hidden).toBe(false);
    first(merged, 'issue-preview-toggle').click();
    expect(first(merged, 'issue-preview').hidden).toBe(true);
  },
);

it('groups duplicate legacy dependency rows once without inventing task counts', async () => {
  const browser = await dashboard();
  Object.assign(browser.board.crossCrew, { dependencyGroups: undefined });
  await browser.poll();
  expect(descendants(browser.node('board'), 'dependency-group')).toHaveLength(1);
  const group = first(browser.node('board'), 'dependency-group');
  expect(group.text).toMatch(/(?:task|count).*unavailable/i);
  expect(group.text).not.toContain('3 dependent tasks');
  expect(first(group, 'issue-label').text).toContain('#219');
});

it('preserves sidebar preview focus when polling moves its run into recently finished', async () => {
  const browser = await dashboard();
  const label = first(first(browser.node('running'), 'run'), 'issue-label');
  first(label, 'issue-preview-toggle').click();
  browser.board.state = 'stopped';
  browser.buckets.active.splice(0, 1);
  browser.buckets.recentCompleted.push(browser.board);
  await browser.poll();
  const current = first(first(browser.node('finished'), 'run'), 'issue-label');
  expect(
    browser.document.activeElement === first(current, 'issue-preview-toggle'),
    'focus stays on the matching control',
  ).toBe(true);
  expect(browser.document.activeElement?.isConnected).toBe(true);
  expect(first(current, 'issue-preview').hidden).toBe(false);
});

it('keeps waiting downstream dependencies visible as blocked when this run has stopped', async () => {
  const browser = await dashboard();
  browser.board.state = 'stopped';
  browser.board.crossCrew.dependencyGroups[0]!.state = 'waiting';
  for (const dependency of browser.board.crossCrew.dependencies) dependency.state = 'waiting';
  await browser.poll();
  const group = first(browser.node('board'), 'dependency-group');
  expect(group.text).toContain('Downstream #219 blocked (this run stopped)');
  expect(group.text).toContain('2 dependent tasks');
});
