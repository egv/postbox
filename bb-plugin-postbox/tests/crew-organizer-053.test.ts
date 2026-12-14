import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { startFakeCommittedService } from './committed-service';
import type { RunSource } from '../crew-organizer';
import { registerCrewThreadOrganizer } from '../crew-organizer-sdk';

const { boot } = vi.hoisted(() => ({ boot: vi.fn() }));
vi.mock('../vendor/engine.mjs', () => ({ startEmbeddedEngine: boot }));

import serverPlugin, { rpcContract } from '../server';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.clearAllMocks();
});

function makeMockSdk(candidateIds: string[]) {
  const paginatedListCalls: Array<{ archived?: boolean; offset?: number }> = [];
  const allThreads = candidateIds.map((id) => ({
    id,
    title: `Thread ${id}`,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    visibility: 'hidden' as const,
    status: 'idle' as const,
    runtime: { displayStatus: 'idle' as const },
    activeBackgroundAgentCount: 0,
    queuedMessageCount: 0,
    environmentId: 'env-1',
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    hasPendingInteraction: false,
    queuedWork: 'none' as const,
  }));

  const sdk = {
    threads: {
      get: vi.fn(async ({ threadId }: { threadId: string }) => {
        const found = allThreads.find((t) => t.id === threadId);
        if (!found) throw new Error(`Unknown thread ${threadId}`);
        return found;
      }),
      list: vi.fn(async (opts: { threadIds?: string[]; archived?: boolean; offset?: number }) => {
        if (opts.threadIds) {
          return allThreads.filter((t) => opts.threadIds!.includes(t.id));
        }
        paginatedListCalls.push({ archived: opts.archived, offset: opts.offset });
        return opts.archived ? [] : allThreads;
      }),
      getPluginMetadata: vi.fn(async () => ({
        organization: { version: 1, runId: 'run-done', role: 'worker', managed: true },
      })),
      updatePluginMetadata: vi.fn(async () => ({})),
      update: vi.fn(async ({ threadId, ...rest }: { threadId: string; [key: string]: unknown }) => ({
        id: threadId,
        ...rest,
      })),
      archive: vi.fn(async ({ threadId }: { threadId: string }) => ({
        ok: true,
        archivedThreadIds: [threadId],
      })),
      queuedMessages: { list: vi.fn(async () => []) },
      interactions: { list: vi.fn(async () => []) },
      experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
      })),
      experimental_listCascade: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: [] })),
      })),
    },
    environments: {
      get: vi.fn(async () => ({
        id: 'env-1',
        managed: false,
        workspaceProvisionType: 'unmanaged',
      })),
    },
  } as unknown as PluginBbSdk;

  return { sdk, paginatedListCalls };
}

describe('Feature 053 (FR-003): crew-organizer batching & listHistoryRuns RPC', () => {
  it('paginates BB threads once per pass across all 5 candidates and refreshes cache on a second pass of the same organizer', async () => {
    const candidateIds = ['thr-1', 'thr-2', 'thr-3', 'thr-4', 'thr-5'];
    const { sdk, paginatedListCalls } = makeMockSdk(candidateIds);
    const runs: RunSource = {
      listRuns: async () => [
        {
          id: 'run-done',
          title: 'Done run',
          state: 'done',
          createdAt: '2026-06-01T00:00:00.000Z',
          counts: { tasks: 1, shipped: 1, needsHuman: 0, failed: 0, blocked: 0 },
        },
      ],
      getRun: async () => ({
        id: 'run-done',
        title: 'Done run',
        state: 'done',
        createdAt: '2026-06-01T00:00:00.000Z',
        counts: { tasks: 1, shipped: 1, needsHuman: 0, failed: 0, blocked: 0 },
        summary: null,
        tasks: [],
        members: candidateIds.map((bbThreadId, i) => ({
          id: `m-${i}`,
          role: 'worker',
          bbThreadId,
          state: 'finished',
          currentActivity: null,
        })),
      }),
    };

    const organizer = registerCrewThreadOrganizer({
      runs,
      sdk,
      automatic: false,
      subscribeNative: () => () => {},
      subscribeEngine: () => () => {},
      logError: () => {},
    });

    try {
      const preview = await organizer.previewCleanup();
      expect(preview.errors).toBe(0);
      expect(preview.examined).toBe(5);
      // 5 candidate threads, but full thread list pagination only runs once (archived=false + archived=true = 2 calls)
      expect(paginatedListCalls).toHaveLength(2);
      expect(paginatedListCalls).toEqual([
        { archived: false, offset: 0 },
        { archived: true, offset: 0 },
      ]);

      // Run a second pass on the SAME organizer instance to verify cache is NOT stale across passes
      paginatedListCalls.length = 0;
      const cleanup = await organizer.cleanup();
      expect(cleanup.errors).toBe(0);
      expect(cleanup.examined).toBe(5);
      expect(paginatedListCalls).toHaveLength(2);
      expect(paginatedListCalls).toEqual([
        { archived: false, offset: 0 },
        { archived: true, offset: 0 },
      ]);
    } finally {
      await organizer.dispose();
    }
  });

  it('validates listHistoryRuns RPC contract inputs including cursor maxLength 256', () => {
    const valid = rpcContract.listHistoryRuns.input.safeParse({
      projectPath: '/tmp/repo',
      recentHours: 24,
      limit: 50,
      cursor: '2026-06-01T00:00:00.000Z|run-1',
    });
    expect(valid.success).toBe(true);

    const empty = rpcContract.listHistoryRuns.input.safeParse({});
    expect(empty.success).toBe(true);

    const badLimit = rpcContract.listHistoryRuns.input.safeParse({ limit: 0 });
    expect(badLimit.success).toBe(false);

    const badLimitHigh = rpcContract.listHistoryRuns.input.safeParse({ limit: 500 });
    expect(badLimitHigh.success).toBe(false);

    const badCursor = rpcContract.listHistoryRuns.input.safeParse({ cursor: 'x'.repeat(257) });
    expect(badCursor.success).toBe(false);
  });

  it('forwards listHistoryRuns RPC query parameters (including | cursor and URL-encoded projectPath) to /v1/crew/history and returns { runs, nextCursor, total }', async () => {
    const receivedUrls: string[] = [];
    const expectedPage = {
      runs: [
        {
          id: 'run-hist-1',
          title: 'Archived run',
          state: 'done',
          createdAt: '2026-05-01T00:00:00.000Z',
          updatedAt: '2026-05-01T01:00:00.000Z',
          counts: { tasks: 2, shipped: 2, needsHuman: 0, failed: 0, blocked: 0 },
        },
      ],
      nextCursor: '2026-05-01T01:00:00.000Z|run-hist-1',
      total: 42,
    };

    const server = createServer((req, res) => {
      receivedUrls.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(expectedPage));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const dataDir = mkdtempSync(join(tmpdir(), 'postbox-history-rpc-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const host = createFakePluginHost({
      pluginId: 'postbox',
      dataDir,
      settings: { organizeCrewThreads: false, hideCrewThreads: false },
      sdk: {
        system: { config: async () => ({ primaryHostId: 'local-host', dataDir }) },
      },
    });
    cleanups.push(() => host.harness.lifecycle.dispose());
    boot.mockResolvedValue({
      baseUrl,
      dispose: async () => {},
      activate: () => {},
      getGlobalMemberLimit: () => 8,
      setGlobalMemberLimit: async () => {},
      onActivity: () => () => {},
    });

    await serverPlugin(host.bb);
    await startFakeCommittedService(host);

    const projectPath = '/tmp/my repo/with spaces&q=1';
    const cursor = '2026-06-01T00:00:00.000Z|run-1';
    const response = await host.harness.behavior.callRpc('listHistoryRuns', {
      projectPath,
      recentHours: 48,
      limit: 25,
      cursor,
    });

    expect(response).toEqual({ ok: true, data: expectedPage });
    expect(receivedUrls).toHaveLength(1);
    const parsed = new URL(receivedUrls[0]!, baseUrl);
    expect(parsed.pathname).toBe('/v1/crew/history');
    expect(parsed.searchParams.get('projectPath')).toBe(projectPath);
    expect(parsed.searchParams.get('recentHours')).toBe('48');
    expect(parsed.searchParams.get('limit')).toBe('25');
    expect(parsed.searchParams.get('cursor')).toBe(cursor);
  });
});
