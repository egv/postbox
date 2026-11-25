import { afterEach, expect, it, vi } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT } from '../../src/domain/types';
import { startFakeCommittedService } from '../../bb-plugin-postbox/tests/committed-service';

// These organizer cases use a fake external engine; embedded startup is forbidden.
vi.mock('../../bb-plugin-postbox/vendor/engine.mjs', async (importOriginal) => {
  const engine = await importOriginal<typeof import('../../bb-plugin-postbox/vendor/engine.mjs')>();
  return {
    ...engine,
    startEmbeddedEngine: () => {
      throw new Error('Organizer fixture must not start an embedded engine');
    },
  };
});

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});
it('notifies after member linkage and task claims without propagating listener failures', async () => {
  h = await makeHarness();
  const crew = h.services.crew as unknown as { onActivity: (fn: () => void) => () => void };
  let events = 0;
  const off = crew.onActivity(() => {
    events++;
    throw new Error('observer failure');
  });
  const run = await h.services.crew.start(
    { tenantId: DEFAULT_TENANT, actorId: 'operator' },
    {
      brief: 'task',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { workerConcurrency: 1, reviewIterationCap: 3 },
    },
  );
  expect(h.services.store.listCrewMembers(run.id).some((m) => m.bbThreadId)).toBe(true);
  expect(events).toBeGreaterThan(0);
  const before = events;
  off();
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: DEFAULT_TENANT, actorId: planner.id }, run.id, [
    { id: 'one', description: 'First task', dependsOn: [] },
  ]);
  expect(events).toBe(before);
});

it('does not organize on native idle, early linkage, preferences, cleanup or service restart', async () => {
  const testingPath =
    '../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/dist/testing/index.js';
  const { createFakePluginHost, makeThreadResponse } = (await import(
    testingPath
  )) as typeof import('../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk-testing');
  const { default: plugin } = await import('../../bb-plugin-postbox/server');
  const thread = makeThreadResponse({
    id: 'member',
    title: 'postbox worker run',
    visibility: 'visible',
    environmentId: 'env',
    status: 'active',
    runtime: { displayStatus: 'active' } as never,
  });
  const run = {
    id: 'run',
    title: 'Crew',
    state: 'executing',
    members: [{ id: 'm', role: 'worker', bbThreadId: null as string | null }],
    tasks: [] as Array<{ id: string; description: string; state: string; claimedBy: string }>,
  };
  let archives = 0;
  let blockSafety = false;
  let reads = 0;
  let completeSafety: (() => void) | undefined;
  let safetySignal: AbortSignal | undefined;
  let meta: Record<string, unknown> = {};
  const fake = createFakePluginHost({
    settings: { engineBaseUrl: 'http://engine', organizeCrewThreads: true, hideCrewThreads: true },
    sdk: {
      threads: {
        get: async (args: { signal?: AbortSignal }) => {
          if (blockSafety && ++reads === 2) {
            safetySignal = args.signal;
            await new Promise<void>((resolve) => {
              completeSafety = resolve;
            });
          }
          return thread;
        },
        getPluginMetadata: async () => meta,
        updatePluginMetadata: async (args: { set?: Record<string, unknown> }) => {
          meta = { ...meta, ...args.set };
          return meta;
        },
        update: async (args: { title?: string | null; parentThreadId?: string | null }) => {
          Object.assign(thread, args);
          return thread;
        },
        list: async (args?: { threadIds?: readonly string[]; archived?: boolean }) =>
          args?.archived
            ? []
            : [
                {
                  ...thread,
                  activity: {
                    activeBackgroundAgentCount: 0,
                    activeBackgroundCommandCount: 0,
                    activePlanModeCount: 0,
                    activeWorkflowCount: 0,
                  },
                  hasPendingInteraction: false,
                  queuedWork: 'none',
                },
              ],
        queuedMessages: { list: async () => [] },
        interactions: { list: async () => [] },
        experimental_listDescendants: async () => ({
          threads: [{ threadId: 'member', descendantIds: [] }],
        }),
        experimental_listCascade: async () => ({
          threads: [{ threadId: 'member', cascadeThreadIds: [] }],
        }),
        archive: async () => {
          archives++;
          thread.archivedAt = 1;
          return { ok: true, archivedThreadIds: ['member'] };
        },
      },
      environments: { get: async () => ({ managed: false, workspaceProvisionType: 'unmanaged' }) },
    },
  });
  let failure = false;
  vi.stubGlobal(
    'fetch',
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes('/crew/members/by-thread/')
            ? { id: 'm', role: 'worker', crewRunId: 'run', state: 'active' }
            : url.endsWith('/tasks/claim')
              ? { id: 'task' }
              : url.endsWith('/crew/runs')
                ? [run]
                : run,
        ),
        {
          status: failure ? 401 : 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  );
  try {
    await plugin(fake.bb);
    const service = await startFakeCommittedService(fake);
    await fake.harness.emitThreadEvent('thread.created', { thread });
    run.members[0]!.bbThreadId = 'member';
    expect(
      await fake.harness.callAgentTool('crew_claim_task', {}, { threadId: 'member' }),
    ).toContain('task');
    await fake.harness.setSettings({ hideCrewThreads: false });
    await fake.harness.setSettings({ hideCrewThreads: true });
    await fake.harness.emitThreadEvent('thread.active', { thread });
    run.tasks.push({ id: 't', description: 'Fix #42', state: 'claimed', claimedBy: 'm' });
    await fake.harness.emitThreadEvent('experimental_thread.events', { thread, sequence: 1 });
    run.state = 'done';
    thread.status = 'idle';
    thread.runtime.displayStatus = 'idle';
    await fake.harness.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
    expect(await fake.harness.callRpc('previewFinishedCrewThreads', null)).toMatchObject({
      ok: true,
      data: { eligible: 1, archived: 0 },
    });
    await expect(fake.harness.callRpc('cleanupFinishedCrewThreads', {})).rejects.toThrow();
    failure = true;
    expect(await fake.harness.callRpc('previewFinishedCrewThreads', null)).toMatchObject({
      ok: false,
      error: { code: 'unauthorized' },
    });
    expect(await fake.harness.callRpc('cleanupFinishedCrewThreads', null)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('companion') },
    });
    failure = false;
    blockSafety = true;
    const oldPreview = fake.harness.callRpc('previewFinishedCrewThreads', null);
    await expect.poll(() => Boolean(completeSafety)).toBe(true);
    const readsAfterGet = () =>
      (
        [
          'threads.list',
          'threads.queuedMessages.list',
          'threads.interactions.list',
          'environments.get',
          'threads.experimental_listDescendants',
          'threads.experimental_listCascade',
        ] as const
      ).map((name) => fake.harness.sdk.callsTo(name).length);
    const beforeAbort = readsAfterGet();
    service.controller.abort();
    await service.done;
    await startFakeCommittedService(fake);
    completeSafety!();
    expect(await oldPreview).toMatchObject({ ok: false, error: { code: 'engineNotReady' } });
    expect(safetySignal?.aborted).toBe(true);
    expect(readsAfterGet()).toEqual(beforeAbort);
    expect(thread.title).toBe('postbox worker run');
    expect(thread.visibility).toBe('visible');
    expect(archives).toBe(0);
    expect(fake.harness.sdk.callsTo('threads.update')).toHaveLength(0);
    expect(fake.harness.sdk.callsTo('threads.updatePluginMetadata')).toHaveLength(0);
  } finally {
    await fake.harness.dispose();
    vi.unstubAllGlobals();
  }
});

it('includes an explicitly imported historical member in the existing preview RPC', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const testingPath =
    '../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/dist/testing/index.js';
  const { createFakePluginHost, makeThreadResponse } = (await import(
    testingPath
  )) as typeof import('../../bb-plugin-postbox/node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk-testing');
  const { default: plugin } = await import('../../bb-plugin-postbox/server');
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'crew-organizer-history-'));
  const path = join(root, 'crew-history.json');
  try {
    const thread = makeThreadResponse({
      id: 'legacy',
      title: 'postbox worker old',
      pinnedAt: 1,
      environmentId: 'env',
      status: 'idle',
      runtime: { displayStatus: 'idle' } as never,
    });
    const fake = createFakePluginHost({
      settings: { engineBaseUrl: 'http://engine' },
      sdk: {
        threads: {
          get: async () => thread,
          getPluginMetadata: async () => ({}),
          updatePluginMetadata: async () => ({}),
          list: async () => [
            {
              ...thread,
              activity: {
                activeBackgroundAgentCount: 0,
                activeBackgroundCommandCount: 0,
                activePlanModeCount: 0,
                activeWorkflowCount: 0,
              },
              hasPendingInteraction: false,
              queuedWork: 'none',
            },
            { ...thread, id: 'unknown', title: 'postbox worker mystery' },
          ],
          experimental_listDescendants: async () => ({
            threads: [{ threadId: 'legacy', descendantIds: [] }],
          }),
          experimental_listCascade: async () => ({
            threads: [{ threadId: 'legacy', cascadeThreadIds: [] }],
          }),
        },
      },
    });
    try {
      vi.spyOn(fake.bb.storage, 'database').mockReturnValue({
        name: join(root, 'data.db'),
      } as never);
      vi.stubGlobal(
        'fetch',
        async () =>
          new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
      );
      await writeFile(
        path,
        JSON.stringify({
          version: 1,
          source: {
            databasePath: '/old/postbox.db',
            sha256: 'a'.repeat(64),
            capturedAt: '2026-01-01T00:00:00Z',
          },
          runs: [
            {
              id: 'old',
              title: 'Old crew',
              state: 'done',
              createdAt: '2026-01-01T00:00:00Z',
              summary: null,
              members: [
                {
                  id: 'm',
                  role: 'worker',
                  state: 'finished',
                  bbThreadId: 'legacy',
                  currentActivity: null,
                },
              ],
              tasks: [],
            },
          ],
        }),
      );
      await plugin(fake.bb);
      await startFakeCommittedService(fake);
      const response = await fake.harness.callRpc('previewFinishedCrewThreads', null);
      expect(response).toMatchObject({
        ok: true,
        data: { examined: 1, skipped: 1, entries: [{ threadId: 'legacy', reason: 'Pinned' }] },
      });
      expect(await fake.harness.callRpc('auditCrewThreadCoverage', null)).toMatchObject({
        ok: true,
        data: { candidates: 2, matched: 1, unmatched: 1, entries: [{ id: 'unknown' }] },
      });
      await writeFile(path, 'invalid');
      expect(await fake.harness.callRpc('previewFinishedCrewThreads', null)).toMatchObject({
        ok: false,
        error: { code: 'engineError' },
      });
      await rm(path);
      expect(await fake.harness.callRpc('previewFinishedCrewThreads', null)).toMatchObject({
        ok: true,
        data: { examined: 0 },
      });
    } finally {
      try {
        await fake.harness.dispose();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
