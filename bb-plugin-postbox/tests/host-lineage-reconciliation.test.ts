import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { createInputAuthority } from '../../src/services/input-authority';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner, SpawnFailure } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../../tests/helpers';
import { registerCrewTools } from '../crew-tools';
import { reconcileEmbeddedHostLineage } from '../lib/host-lineage';

const projectId = 'prj_fixture';
const operatorThreadId = 'thr_operator';

type ThreadStubRow = {
  id: string;
  title: string | null;
  titleFallback: string | null;
  archived?: boolean;
  organization?: Record<string, unknown>;
};

function createLegacySqliteDb(dbPath: string, repoPath: string) {
  const store = new SqliteStore(dbPath);
  store.insertTenant({
    id: 'default',
    name: 'Default',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  store.insertCrewRun({
    id: '01LEGACY000000000000000000',
    tenantId: 'default',
    brief: 'legacy pre-030 run',
    territory: [],
    territoryUpdated: false,
    workingContext: { repoPath, bbProject: projectId, isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
    state: 'stopped',
    summary: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  store.insertCrewMember({
    id: 'member-legacy-unmapped',
    tenantId: 'default',
    crewRunId: '01LEGACY000000000000000000',
    bbThreadId: null,
    role: 'planner',
    state: 'dead',
    lastHeartbeatAt: null,
    currentActivity: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  store.close();

  const raw = new Database(dbPath);
  try {
    raw.exec(
      'DROP TABLE crew_input_record; DROP TABLE crew_input_lineage; DROP INDEX ix_crew_input_run_page; DROP INDEX ix_input_legacy_origin_thread',
    );
  } finally {
    raw.close();
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setupReconciledFixture(options: {
  seedInherited?: boolean;
  threads: ThreadStubRow[];
  failListTimes?: number;
  spawner?: FakeSpawner;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-lineage-'));
  const dbPath = join(dir, 'postbox.db');
  if (options.seedInherited) createLegacySqliteDb(dbPath, dir);

  const store = new SqliteStore(dbPath);
  const clock = new FakeClock();
  const spawner = options.spawner ?? new FakeSpawner();
  const waker = new FakeWaker();
  const authority = createInputAuthority(store, clock, async () => undefined);
  const threadDirs: Record<string, string> = { [operatorThreadId]: dir };
  const threadProjects: Record<string, string> = { [operatorThreadId]: projectId };
  for (const row of options.threads) {
    threadDirs[row.id] = dir;
    threadProjects[row.id] = projectId;
  }
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(threadDirs, [], false, threadProjects),
    new FakeProjectResolver(),
    authority.bridge,
  );
  const app = buildApp(services);
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  const host = createFakePluginHost({ pluginId: 'postbox', dataDir: join(dir, 'host') });
  const byId = new Map<string, ThreadStubRow>([
    [
      operatorThreadId,
      { id: operatorThreadId, title: 'Operator chat', titleFallback: 'Help me ship this feature' },
    ],
    ...options.threads.map((t) => [t.id, t] as const),
  ]);

  host.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) => {
    const row = byId.get(threadId);
    return makeThreadResponse({
      id: threadId,
      projectId,
      title: row?.title ?? null,
      titleFallback: row?.titleFallback ?? null,
    });
  });

  let remainingFailures = options.failListTimes ?? 0;
  host.harness.sdk.stub(
    'threads.list',
    ({
      archived,
      offset = 0,
      limit = 100,
    }: {
      archived?: boolean;
      offset?: number;
      limit?: number;
    }) => {
      if (remainingFailures > 0) {
        remainingFailures--;
        throw new Error('Transient SDK list failure');
      }
      const matching = [...byId.values()].filter((t) => Boolean(t.archived) === Boolean(archived));
      return matching.slice(offset, offset + limit).map((t) => ({
        ...makeThreadResponse({
          id: t.id,
          projectId,
          title: t.title,
          titleFallback: t.titleFallback,
          archivedAt: t.archived ? 1_700_000_000_000 : null,
        }),
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        hasPendingInteraction: false,
        queuedWork: 'none' as const,
      }));
    },
  );

  host.harness.sdk.stub(
    'threads.experimental_listPluginMetadata',
    ({ threadIds }: { threadIds: readonly string[] }) => ({
      threads: threadIds
        .map((id) => byId.get(id))
        .filter((row): row is ThreadStubRow & { organization: Record<string, unknown> } =>
          Boolean(row?.organization),
        )
        .map((row) => ({
          threadId: row.id,
          metadata: { organization: row.organization },
        })),
    }),
  );

  const engineHandle = {
    baseUrl,
    dispose: async () => undefined,
    activate: () => undefined,
    getGlobalMemberLimit: () => 16,
    setGlobalMemberLimit: async () => undefined,
    continueApproval: () => 'recorded' as const,
    continueUiApproval: async () => {
      throw new Error('unused');
    },
    onActivity: () => () => undefined,
    registerNativeInput: authority.register,
    resolveConventionalOutput: services.crew.conventionalNativeOutput,
    needsHostLineageReconciliation: authority.needsHostReconciliation,
    reconcileHostThreads: authority.reconcileHostThreads,
  };

  registerCrewTools(host.bb, {
    baseUrl,
    token: '',
    registerNativeInput: authority.register,
    resolveConventionalOutput: services.crew.conventionalNativeOutput,
    needsHostLineageReconciliation: authority.needsHostReconciliation,
    reconcileHostLineage: (signal) =>
      reconcileEmbeddedHostLineage(host.bb.sdk, engineHandle, signal),
  });

  cleanups.push(async () => {
    authority.close();
    await host.harness.lifecycle.dispose();
    services.crew.supervision.stopMaintenance();
    await services.crew.stopReviewRecoveryLoop();
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { app, dir, store, spawner, services, authority, host, engineHandle, byId };
}

it('reconciles an inherited pre-030 SQLite DB, quarantines stray Postbox crew threads, and restores supervised postbox_start_crew', async () => {
  const h = await setupReconciledFixture({
    seedInherited: true,
    threads: [
      {
        id: 'thr_stray_title',
        title: 'postbox worker 01LEGACY000000000000000000',
        titleFallback: 'custom prompt',
      },
      {
        id: 'thr_stray_fallback',
        title: 'Renamed worker thread',
        titleFallback:
          'You are part of a Postbox crew (run 01LEGACY000000000000000000) working in /tmp.',
        archived: true,
      },
      {
        id: 'thr_stray_metadata',
        title: 'Planner · Legacy run',
        titleFallback: 'custom coordinator prompt',
        organization: { version: 1, runId: '01LEGACY000000000000000000', memberId: 'm1' },
      },
    ],
  });

  expect(h.store.attributableCrewIdentity).toBe(false);
  expect(h.authority.needsHostReconciliation()).toBe(true);

  const started = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'ship feature from upgraded db' },
    { threadId: operatorThreadId, projectId },
  );
  expect(started).not.toMatchObject({ isError: true });
  expect(String(started)).toContain('supervision=supervised');
  expect(h.store.attributableCrewIdentity).toBe(true);
  expect(h.authority.needsHostReconciliation()).toBe(false);
  expect(h.store.listInput('identity', { tenantId: 'default', index: 'unresolved' })).toEqual([]);

  // Every unmapped Postbox crew thread marker discovered on the host must remain quarantined.
  for (const strayId of ['thr_stray_title', 'thr_stray_fallback', 'thr_stray_metadata']) {
    const attempt = await h.host.harness.behavior.callAgentTool(
      'postbox_start_crew',
      { brief: 'forged child crew', supervision: 'off' },
      { threadId: strayId, projectId },
    );
    expect(attempt).toMatchObject({ isError: true });
    expect(JSON.stringify(attempt)).toContain('FORBIDDEN');
  }
});

it('stays fail-closed when host thread pagination fails partway, then recovers on-demand once host listing succeeds', async () => {
  const h = await setupReconciledFixture({
    seedInherited: true,
    // Fail on the second `threads.list` call (archived=true page) to prove partial scans never bless lineage.
    failListTimes: 2,
    threads: [],
  });

  const firstAttempt = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'during transient list error' },
    { threadId: operatorThreadId, projectId },
  );
  expect(firstAttempt).toMatchObject({ isError: true });
  expect(JSON.stringify(firstAttempt)).toContain('FORBIDDEN');
  expect(h.store.attributableCrewIdentity).toBe(false);

  // Second attempt also hits the second remaining failure -> still fail-closed.
  const secondAttempt = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'second transient list error' },
    { threadId: operatorThreadId, projectId },
  );
  expect(secondAttempt).toMatchObject({ isError: true });
  expect(h.store.attributableCrewIdentity).toBe(false);

  // Third attempt succeeds cleanly and blesses lineage.
  const recovered = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'recovered after transient list error', supervision: 'required' },
    { threadId: operatorThreadId, projectId },
  );
  expect(recovered).not.toMatchObject({ isError: true });
  expect(String(recovered)).toContain('supervision=supervised');
  expect(h.store.attributableCrewIdentity).toBe(true);
});

it('keeps in-flight pending spawns locked, then automatically recovers after a settled SpawnFailure(unknown)', async () => {
  let rejectSpawn!: (err: Error) => void;
  let spawnEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    spawnEntered = resolve;
  });
  let firstCall = true;

  class ControlledSpawner extends FakeSpawner {
    override spawn(req: Parameters<FakeSpawner['spawn']>[0]) {
      if (firstCall) {
        firstCall = false;
        spawnEntered();
        return new Promise<Awaited<ReturnType<FakeSpawner['spawn']>>>((_resolve, reject) => {
          rejectSpawn = reject;
        });
      }
      return super.spawn(req);
    }
  }

  const h = await setupReconciledFixture({
    spawner: new ControlledSpawner(),
    threads: [
      {
        id: 'thr_second_operator',
        title: 'Another user thread',
        titleFallback: 'Start another crew in parallel',
      },
      {
        id: 'thr_possible_orphan',
        title: 'User-looking thread before spawn',
        titleFallback: 'Normal conversation',
      },
    ],
  });

  const firstLaunch = h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'first crew whose spawn hangs then fails ambiguously' },
    { threadId: operatorThreadId, projectId },
  );
  await entered;

  // While the spawn is actively in-flight (`state === 'pending'`), reconciliation must NOT clear the lock!
  await reconcileEmbeddedHostLineage(h.host.bb.sdk, h.engineHandle);
  const forgedWhilePending = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'forged while pending', supervision: 'off' },
    { threadId: 'thr_possible_orphan', projectId },
  );
  expect(forgedWhilePending).toMatchObject({ isError: true });
  expect(JSON.stringify(forgedWhilePending)).toContain('FORBIDDEN');

  // Simulate `bb thread spawn` having created a hidden Postbox child thread right before exiting non-zero.
  const firstRunId = h.store.listCrewRuns('default')[0]!.id;
  h.byId.set('thr_possible_orphan', {
    id: 'thr_possible_orphan',
    title: `postbox planner ${firstRunId}`,
    titleFallback: `You are part of a Postbox crew (run ${firstRunId}) working in ${h.dir}.`,
  });
  rejectSpawn(new SpawnFailure('unknown', 'bb exited 1: transient daemon timeout'));

  const firstResult = await firstLaunch;
  expect(firstResult).toMatchObject({ isError: true });
  expect(h.authority.needsHostReconciliation()).toBe(true);

  // Another operator thread is NOT poisoned by `FORBIDDEN`: it reconciles on-demand,
  // quarantines `thr_possible_orphan`, and starts its crew with full supervision!
  const siblingResult = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'sibling thread crew after ambiguous spawn settled' },
    { threadId: 'thr_second_operator', projectId },
  );
  expect(siblingResult).not.toMatchObject({ isError: true });
  expect(String(siblingResult)).toContain('supervision=supervised');
  expect(h.authority.needsHostReconciliation()).toBe(false);

  // Same-owner supervised retry preserves 029/030 per-origin `dispatch_unknown` (409), NOT `FORBIDDEN`.
  const duplicateSupervised = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'same owner duplicate supervised start' },
    { threadId: operatorThreadId, projectId },
  );
  expect(duplicateSupervised).toMatchObject({ isError: true });
  expect(JSON.stringify(duplicateSupervised)).toContain('dispatch_unknown');
  expect(JSON.stringify(duplicateSupervised)).not.toContain('FORBIDDEN');

  // And `operatorThreadId` retains full native owner attestation (`postbox_supervision` + `supervision: 'off'`).
  const supervisionStatus = await h.host.harness.behavior.callAgentTool(
    'postbox_supervision',
    {},
    { threadId: operatorThreadId, projectId },
  );
  expect(supervisionStatus).not.toMatchObject({ isError: true });
  expect(String(supervisionStatus)).toContain(firstRunId);

  const unsupervisedOnOwner = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'same owner explicit unsupervised start', supervision: 'off' },
    { threadId: operatorThreadId, projectId },
  );
  expect(unsupervisedOnOwner).not.toMatchObject({ isError: true });
  expect(String(unsupervisedOnOwner)).toContain('supervision=unbound');

  // Meanwhile the stray orphan child remains permanently quarantined from owner authority.
  const orphanAttempt = await h.host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'orphan child retry', supervision: 'off' },
    { threadId: 'thr_possible_orphan', projectId },
  );
  expect(orphanAttempt).toMatchObject({ isError: true });
  expect(JSON.stringify(orphanAttempt)).toContain('FORBIDDEN');
});
