import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import type { GitHubIssue } from '../../src/adapters/github';
import { loadConfig, type Config } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { newId } from '../../src/domain/ids';
import { registerMissionControlWebRoutes } from '../../src/http/routes/mission-control-web';
import { buildServices } from '../../src/services/container';
import {
  captureIssueMetadataObservation,
  ISSUE_METADATA_TTL_MS,
  observeIssueMetadata,
} from '../../src/services/issue-metadata';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { descendants, missionControlBrowser } from '../helpers/mission-control-dom';

it('keeps observed SQLite issue previews and stopped dependencies readable across browser refreshes without GitHub requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'postbox-preview-integration-'));
  const database = join(directory, 'store.sqlite');
  let store = new SqliteStore(database);
  const app = Fastify();
  const clock = new FakeClock();
  const now = clock.now().toISOString();
  const tenantId = 'shared:preview-integration';
  const scope = {
    tenantId,
    scopeId: 'scope',
    revision: 1,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    createdAt: now,
    updatedAt: now,
  };
  const githubRequest = vi.fn(() => {
    throw new Error('Page reads must use the persisted issue cache');
  });
  const verifyRepository = vi.fn(async () => {
    throw new Error('Page reads must not verify GitHub repositories');
  });
  const config: Config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared',
    missionControlPublicScopes: ['scope'],
    shared: {
      collaborationId: 'preview-integration',
      keyId: 'test-key',
      replayKey: Buffer.alloc(32, 7),
      verifyRepository,
      github: new Proxy({}, { get: () => githubRequest }) as NonNullable<
        NonNullable<Config['shared']>['github']
      >,
      credentials: [
        {
          id: 'observer',
          audience: 'shared-v1',
          tokenHash: createHash('sha256').update('synthetic-preview-observer').digest('hex'),
          userId: 'observer',
          poolId: null,
          scopeIds: ['scope'],
          permissions: ['watch'],
          repositories: [{ installationId: '10', repositoryId: '20' }],
          roles: [],
          capabilities: [],
          workspaces: [],
          maxConcurrent: 1,
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
    },
  };
  let closeWakeup: (() => void) | undefined;
  try {
    store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    store.putSharedScope(scope);
    const seedRun = (issueNumber: number) => {
      const runId = newId();
      store.insertCrewRun({
        id: runId,
        tenantId,
        brief: 'Authored run title is separate from cached issue metadata',
        workingContext: { repoPath: '/private/worktree', isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
        state: 'executing',
        summary: null,
        createdAt: now,
        updatedAt: now,
      });
      store.putSharedRun({
        tenantId,
        scopeId: scope.scopeId,
        runId,
        parentIssueId: String(1000 + issueNumber),
        projection: { parentIssueNumber: issueNumber, tasks: {}, intents: [] },
        planningAttempt: 0,
        planningState: 'planned',
        projectionState: 'confirmed',
        taskLabels: {},
        memberIdentities: [],
      });
      return runId;
    };
    const stoppedRunId = seedRun(218);
    const dependentRunId = seedRun(219);
    const issues: GitHubIssue[] = [218, 219].map((number) => ({
      id: String(1000 + number),
      number,
      title: `feat(mission-control): cached GitHub issue titles #${number} — ${'complete persisted title '.repeat(10)}end`,
      body: `Persisted excerpt for issue ${number} (first paragraph).\n\nSecond paragraph: use \`Preview\` & keyboard focus — café ✅.`,
      labels: ['crew', 'preview (cached)'],
      state: number === 218 ? 'closed' : 'open',
      htmlUrl: `https://github.com/owner/repo/issues/${number}`,
      pullRequest: false,
      appCreator: false,
    }));
    for (const issue of issues) {
      const observation = captureIssueMetadataObservation(store, tenantId, scope, issue.number);
      expect(observeIssueMetadata(store, clock, scope, issue, observation)).toBe(true);
    }
    for (const [index, dependentTaskId] of ['task-a', 'task-a', 'task-b'].entries()) {
      store.putCrossCrewDependency({
        tenantId,
        scopeId: scope.scopeId,
        depId: `dependency-${index}`,
        dependentRunId,
        dependentTaskId,
        upstreamRunId: stoppedRunId,
        gitMode: 'wait_only',
        state: 'upstream_failed',
        createdAt: now,
        updatedAt: now,
      });
    }
    store.updateCrewRun({ ...store.getCrewRun(tenantId, stoppedRunId)!, state: 'stopped' });

    store.close();
    store = new SqliteStore(database);
    clock.advanceMs(ISSUE_METADATA_TTL_MS + 1);
    for (const issue of issues) {
      expect(
        store.getIssueMetadata({
          tenantId,
          integrationId: scope.integrationId,
          installationId: scope.installationId,
          repositoryId: scope.repositoryId,
          issueNumber: issue.number,
        }),
      ).toMatchObject({ title: issue.title, labels: issue.labels, bodyExcerpt: issue.body });
    }
    const services = buildServices(
      config,
      store,
      clock,
      new FakeSpawner(),
      undefined,
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    closeWakeup = () => services.wakeup.close();
    registerMissionControlWebRoutes(app, services);
    await app.ready();
    const refreshScan = vi.spyOn(store, 'listDueIssueMetadata');
    const cacheWrite = vi.spyOn(store, 'putIssueMetadata');
    const reads: string[] = [];
    const read = async (url: string) => {
      reads.push(url);
      const response = await app.inject(url);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      return response.json();
    };
    const board = await read(`/mission-control/runs/${stoppedRunId}/board`);
    expect(board.state).toBe('stopped');
    expect(board.github.issueMetadata).toEqual({
      issueNumber: 218,
      title: issues[0]!.title,
      state: 'closed',
      htmlUrl: issues[0]!.htmlUrl,
      labels: issues[0]!.labels,
      bodyExcerpt: issues[0]!.body,
      fetchedAt: now,
    });
    expect(board.crossCrew.dependencyGroups).toEqual([
      expect.objectContaining({
        direction: 'downstream',
        state: 'upstream_failed',
        dependentTaskCount: 2,
        runWideDependencyCount: 0,
        peerDisplay: expect.objectContaining({
          runId: dependentRunId,
          issueNumber: 219,
          issueMetadata: expect.objectContaining({ title: issues[1]!.title }),
        }),
      }),
    ]);
    expect(JSON.stringify(board)).not.toContain('nextRefreshAt');

    for (let reload = 0; reload < 2; reload++) {
      const page = await app.inject('/mission-control');
      expect(page.statusCode).toBe(200);
      const browser = await missionControlBrowser(page.body, read, { selectedRun: stoppedRunId });
      const assertDisplay = () => {
        const content = browser.node('board');
        expect(content.text).toContain('Stopped');
        const groups = descendants(content, 'dependency-group');
        expect(groups).toHaveLength(1);
        expect(groups[0]!.text).toContain('Downstream #219 blocked (this run stopped)');
        expect(groups[0]!.text).toContain('2 dependent tasks');
        expect(groups[0]!.text).not.toContain('upstream failed');
        const labels = descendants(content, 'issue-label');
        expect(labels.some((label) => label.text.includes('#218'))).toBe(true);
        expect(labels.some((label) => label.text.includes('#219'))).toBe(true);
        expect(descendants(browser.node('finished'), 'issue-label')[0]!.text).toContain('#218');
        for (const [index, issue] of issues.entries()) {
          const label = labels[index]!;
          const link = descendants(label, 'issue-link')[0]!;
          expect(link.text).toContain(issue.title);
          expect(link.href).toBe(issue.htmlUrl);
          expect(link.target).toBe('_blank');
          expect(link.rel).toBe('noopener noreferrer');
          const trigger = descendants(label, 'issue-preview-toggle')[0]!;
          trigger.focus();
          const preview = descendants(label, 'issue-preview')[0]!;
          expect(preview.hidden).toBe(false);
          expect(preview.text).toContain(issue.title);
          expect(preview.text).toContain(issue.body);
          for (const tag of issue.labels) expect(preview.text).toContain(tag);
          trigger.fire('keydown', { key: 'Escape' });
          label.fire('mouseenter');
          expect(preview.hidden).toBe(false);
          label.fire('mouseleave');
          trigger.fire('keydown', { key: 'Escape' });
          trigger.click();
          expect(preview.hidden).toBe(false);
          trigger.fire('keydown', { key: 'Escape' });
        }
      };
      assertDisplay();
      for (let tick = 0; tick < 3; tick++) {
        clock.advanceMs(3000);
        await browser.poll();
        assertDisplay();
        await browser.refresh();
        assertDisplay();
      }
    }
    expect(reads.filter((url) => url === '/mission-control/data')).toHaveLength(14);
    expect(githubRequest).not.toHaveBeenCalled();
    expect(verifyRepository).not.toHaveBeenCalled();
    expect(refreshScan).not.toHaveBeenCalled();
    expect(cacheWrite).not.toHaveBeenCalled();
  } finally {
    await app.close();
    closeWakeup?.();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
