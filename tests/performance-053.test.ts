import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { buildServices } from '../src/services/container';
import { loadConfig } from '../src/config/config';
import { buildApp } from '../src/http/app';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { DEFAULT_TENANT } from '../src/domain/types';
import type { Clock } from '../src/domain/clock';
import type { CrewMember, CrewRun, Review, Task } from '../src/domain/types';

describe('Feature 053: Constant-Time Engine Performance & Paginated History', () => {
  it('uses SQLite indexes for review, crew_member, and active/recent crew_run queries', () => {
    let rawDb!: Database.Database;
    const store = new SqliteStore(':memory:', (path) => {
      rawDb = new Database(path);
      return rawDb;
    });
    try {
      const explain = (sql: string, ...params: unknown[]): string => {
        const rows = rawDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
          detail: string;
        }>;
        return rows.map((r) => r.detail).join(' | ');
      };

      expect(
        explain('SELECT * FROM review WHERE task_id = ? ORDER BY created_at ASC, id ASC', 't1'),
      ).toMatch(/ix_review_task/);
      expect(
        explain('SELECT * FROM review WHERE task_id = ? ORDER BY created_at ASC, id ASC', 't1'),
      ).not.toMatch(/\bSCAN review\b/);

      expect(
        explain('SELECT * FROM review WHERE crew_run_id = ? ORDER BY created_at ASC, id ASC', 'r1'),
      ).toMatch(/ix_review_run/);
      expect(
        explain('SELECT * FROM review WHERE crew_run_id = ? ORDER BY created_at ASC, id ASC', 'r1'),
      ).not.toMatch(/\bSCAN review\b/);

      expect(explain('SELECT * FROM crew_member WHERE crew_run_id = ?', 'r1')).toMatch(
        /ix_crew_member_run/,
      );
      expect(explain('SELECT * FROM crew_member WHERE crew_run_id = ?', 'r1')).not.toMatch(
        /\bSCAN crew_member\b/,
      );

      expect(
        explain(
          `SELECT * FROM crew_run
           WHERE tenant_id = ?
             AND (
               state NOT IN ('done', 'stopped', 'failed')
               OR updated_at >= ?
               OR (
                 state = 'failed'
                 AND (
                   summary IS NULL
                   OR (
                     coalesce(json_extract(summary, '$.acknowledged'), 0) != 1
                     AND coalesce(json_type(summary, '$.acknowledgedAt'), '') != 'text'
                   )
                 )
               )
             )
           ORDER BY updated_at DESC, id DESC`,
          DEFAULT_TENANT,
          '2026-06-10T00:00:00.000Z',
        ),
      ).toMatch(/ix_crew_run_tenant_updated/);
    } finally {
      store.close();
    }
  });

  it('keeps getNow, getBoard, listRuns, and GET /v1/crew/history well under 150ms with 500 historical runs + 5 active runs', async () => {
    let nowMs = Date.parse('2026-06-15T12:00:00.000Z');
    const clock: Clock = { now: () => new Date(nowMs) };
    const store = new SqliteStore(':memory:');
    const services = buildServices(loadConfig({}), store, clock);
    const app = buildApp(services);

    try {
      const actor = services.actors.register(DEFAULT_TENANT, {
        displayName: 'operator',
        kind: 'human',
      });
      const { token } = services.credentials.provision(DEFAULT_TENANT, actor.id);
      const caller = { tenantId: DEFAULT_TENANT, actorId: actor.id };

      // Seed 500 historical runs (older than 24h; last 50 inside the 30-day telemetry window) + 5 active runs
      const oldHistStartMs = Date.parse('2026-04-01T00:00:00.000Z');
      const inWindowStartMs = Date.parse('2026-06-01T00:00:00.000Z');
      for (let i = 0; i < 500; i++) {
        const runId = `run-hist-${String(i).padStart(4, '0')}`;
        const ts = new Date(
          i < 450 ? oldHistStartMs + i * 60_000 : inWindowStartMs + (i - 450) * 60_000,
        ).toISOString();
        const run: CrewRun = {
          id: runId,
          tenantId: DEFAULT_TENANT,
          brief: `Historical run ${i}`,
          workingContext: { repoPath: '/tmp/repo-perf', isolation: 'shared' },
          config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
          state: i % 10 === 0 ? 'stopped' : 'done',
          summary: null,
          territory: [],
          territoryUpdated: false,
          createdAt: ts,
          updatedAt: ts,
        };
        store.insertCrewRun(run);
        for (let m = 0; m < 3; m++) {
          const member: CrewMember = {
            id: `${runId}-m${m}`,
            tenantId: DEFAULT_TENANT,
            crewRunId: runId,
            role: m === 0 ? 'planner' : m === 1 ? 'worker' : 'reviewer',
            bbThreadId: null,
            state: 'finished',
            lastHeartbeatAt: ts,
            currentActivity: null,
            createdAt: ts,
          };
          store.insertCrewMember(member);
        }
        for (let t = 0; t < 5; t++) {
          const taskId = `${runId}:T${t}`;
          const task: Task = {
            id: taskId,
            tenantId: DEFAULT_TENANT,
            crewRunId: runId,
            description: `Task ${t} of ${runId}`,
            dependsOn: [],
            state: 'completed',
            claimedBy: `${runId}-m1`,
            attempt: 1,
            createdAt: ts,
            updatedAt: ts,
          };
          store.insertTask(task);
          const review: Review = {
            id: `${taskId}-rev1`,
            tenantId: DEFAULT_TENANT,
            crewRunId: runId,
            taskId,
            attempt: 1,
            decision: 'SHIP',
            feedback: 'Looks good',
            createdAt: ts,
          };
          store.insertReview(review);
        }
      }

      for (let i = 0; i < 5; i++) {
        const runId = `run-active-${String(i).padStart(2, '0')}`;
        const ts = new Date(nowMs - (5 - i) * 60_000).toISOString();
        store.insertCrewRun({
          id: runId,
          tenantId: DEFAULT_TENANT,
          brief: `Active run ${i}`,
          workingContext: { repoPath: '/tmp/repo-perf', isolation: 'shared' },
          config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
          state: 'executing',
          summary: null,
          territory: [],
          territoryUpdated: false,
          createdAt: ts,
          updatedAt: ts,
        });
        store.insertCrewMember({
          id: `${runId}-m0`,
          tenantId: DEFAULT_TENANT,
          crewRunId: runId,
          role: 'worker',
          bbThreadId: null,
          state: 'active',
          lastHeartbeatAt: ts,
          currentActivity: 'working',
          createdAt: ts,
        });
        for (let t = 0; t < 5; t++) {
          const taskId = `${runId}:T${t}`;
          store.insertTask({
            id: taskId,
            tenantId: DEFAULT_TENANT,
            crewRunId: runId,
            description: `Active task ${t}`,
            dependsOn: [],
            state: t < 2 ? 'completed' : 'in_progress',
            claimedBy: `${runId}-m0`,
            attempt: 1,
            createdAt: ts,
            updatedAt: ts,
          });
          if (t < 2) {
            store.insertReview({
              id: `${taskId}-rev1`,
              tenantId: DEFAULT_TENANT,
              crewRunId: runId,
              taskId,
              attempt: 1,
              decision: 'SHIP',
              feedback: 'Shipped',
              createdAt: ts,
            });
          }
        }
      }

      // Warm up stageTelemetry cache once, then measure steady-state polls
      const firstNow = services.missionControl.getNow(DEFAULT_TENANT);
      expect(firstNow.buckets.active).toHaveLength(5);
      expect(firstNow.buckets.historyCount).toBe(500);

      const tNow0 = performance.now();
      const nowSnap = services.missionControl.getNow(DEFAULT_TENANT);
      const tNowMs = performance.now() - tNow0;
      expect(tNowMs).toBeLessThan(150);
      expect(nowSnap.buckets.active).toHaveLength(5);
      expect(nowSnap.buckets.historyCount).toBe(500);

      const tBoard0 = performance.now();
      const board = services.missionControl.getBoard(DEFAULT_TENANT, 'run-active-00');
      const tBoardMs = performance.now() - tBoard0;
      expect(tBoardMs).toBeLessThan(150);
      expect(board.runId).toBe('run-active-00');
      expect(board.tasks).toHaveLength(5);

      const tList0 = performance.now();
      const listed = services.crew.listRuns(caller);
      const tListMs = performance.now() - tList0;
      expect(tListMs).toBeLessThan(150);
      expect(listed).toHaveLength(505);
      const sampleHist = listed.find((r) => r.id === 'run-hist-0499');
      expect(sampleHist?.counts).toEqual({
        tasks: 5,
        shipped: 5,
        needsHuman: 0,
        failed: 0,
        blocked: 0,
      });
      const sampleActive = listed.find((r) => r.id === 'run-active-00');
      expect(sampleActive?.counts).toEqual({
        tasks: 5,
        shipped: 2,
        needsHuman: 0,
        failed: 0,
        blocked: 0,
      });

      // Paginated history via HTTP route GET /v1/crew/history
      await app.ready();
      const tHist0 = performance.now();
      const res1 = await app.inject({
        method: 'GET',
        url: '/v1/crew/history?limit=25',
        headers: { authorization: `Bearer ${token}` },
      });
      const tHistMs = performance.now() - tHist0;
      expect(res1.statusCode).toBe(200);
      expect(tHistMs).toBeLessThan(150);
      const body1 = res1.json() as {
        runs: Array<{ id: string; counts: { tasks: number; shipped: number } }>;
        nextCursor: string | null;
        total: number;
      };
      expect(body1.total).toBe(500);
      expect(body1.runs).toHaveLength(25);
      expect(body1.runs[0]?.id).toBe('run-hist-0499');
      expect(body1.runs[0]?.counts).toEqual({
        tasks: 5,
        shipped: 5,
        needsHuman: 0,
        failed: 0,
        blocked: 0,
      });
      expect(body1.nextCursor).not.toBeNull();

      const res2 = await app.inject({
        method: 'GET',
        url: `/v1/crew/history?limit=25&cursor=${encodeURIComponent(body1.nextCursor!)}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res2.statusCode).toBe(200);
      const body2 = res2.json() as typeof body1;
      expect(body2.total).toBe(500);
      expect(body2.runs).toHaveLength(25);
      expect(body2.runs[0]?.id).toBe('run-hist-0474');

      // Verify terminal inputSupervision parity between listRuns and getRunDetail
      const sampleHistDetail = services.crew.getRunDetail(caller, 'run-hist-0499');
      expect(sampleHist?.inputSupervision).toEqual(sampleHistDetail.inputSupervision);
      const sampleStopped = listed.find((r) => r.id === 'run-hist-0490');
      const sampleStoppedDetail = services.crew.getRunDetail(caller, 'run-hist-0490');
      expect(sampleStopped?.inputSupervision).toEqual(sampleStoppedDetail.inputSupervision);
      expect(sampleStopped?.inputSupervision.diagnoses).toContainEqual({
        cause: 'terminal_stopped',
        nextAction: 'inspect_stop',
      });
      expect(sampleStopped?.inputSupervision.demand).toEqual({
        readyWorkers: 0,
        claimedWorkers: 0,
        workerRoster: 0,
        awaitingReview: 0,
        reviewerRoster: 0,
      });

      // Verify telemetry cache reuse before TTL and refresh after TTL expiry
      const activeRunsSpy = vi.spyOn(store, 'listActiveAndRecentCrewRuns');
      activeRunsSpy.mockClear();
      services.missionControl.getBoard(DEFAULT_TENANT, 'run-active-00');
      expect(activeRunsSpy).toHaveBeenCalledTimes(0);

      nowMs += 6 * 60_000;
      const afterTtl = services.missionControl.getBoard(DEFAULT_TENANT, 'run-active-00');
      expect(afterTtl.runId).toBe('run-active-00');
      expect(activeRunsSpy).toHaveBeenCalledTimes(1);
      activeRunsSpy.mockRestore();

      // Verify failed terminal run parity (listRuns vs getRunDetail)
      store.insertCrewRun({
        id: 'run-failed-parity',
        tenantId: DEFAULT_TENANT,
        brief: 'Failed terminal parity run',
        workingContext: { repoPath: '/tmp/repo-perf', isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
        state: 'failed',
        summary: { reason: 'planner failed to join' },
        territory: [],
        territoryUpdated: false,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      });
      const failedListed = services.crew.listRuns(caller).find((r) => r.id === 'run-failed-parity');
      const failedDetail = services.crew.getRunDetail(caller, 'run-failed-parity');
      expect(failedListed?.inputSupervision).toEqual(failedDetail.inputSupervision);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('redacts private paths in GET /v1/crew/history titles and publishes /crew/history in OpenAPI', async () => {
    const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
    const clock: Clock = { now: () => new Date(nowMs) };
    const store = new SqliteStore(':memory:');
    const services = buildServices(loadConfig({}), store, clock);
    const app = buildApp(services);
    try {
      const actor = services.actors.register(DEFAULT_TENANT, {
        displayName: 'operator',
        kind: 'human',
      });
      const { token } = services.credentials.provision(DEFAULT_TENANT, actor.id);
      const oldTs = '2026-06-01T00:00:00.000Z';
      store.insertCrewRun({
        id: 'run-secret-path',
        tenantId: DEFAULT_TENANT,
        brief: 'Inspect /Users/alice/private-repo/secrets.env for token leak',
        workingContext: { repoPath: '/tmp/repo-perf', isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
        state: 'done',
        summary: null,
        territory: [],
        territoryUpdated: false,
        createdAt: oldTs,
        updatedAt: oldTs,
      });

      await app.ready();
      const res = await app.inject({
        method: 'GET',
        url: '/v1/crew/history?limit=10',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { runs: Array<{ id: string; title: string }> };
      const item = body.runs.find((r) => r.id === 'run-secret-path');
      expect(item).toBeDefined();
      expect(item?.title).not.toContain('/Users/alice/private-repo/secrets.env');

      // Verify OpenAPI contract publishes /crew/history with all 4 query params and CrewHistoryResponse
      const doc = buildOpenApiDocument() as {
        paths: Record<
          string,
          { get?: { parameters?: Array<{ name: string }>; responses?: Record<string, unknown> } }
        >;
        components: { schemas: Record<string, unknown> };
      };
      const histPath = doc.paths['/crew/history'];
      expect(histPath?.get).toBeDefined();
      const paramNames = (histPath?.get?.parameters ?? []).map((p) => p.name);
      expect(paramNames).toEqual(
        expect.arrayContaining(['projectPath', 'recentHours', 'limit', 'cursor']),
      );
      expect(doc.components.schemas.CrewHistoryResponse).toBeDefined();
    } finally {
      await app.close();
      store.close();
    }
  });

  it('automatically invalidates stageTelemetry on direct CrewService mutations before TTL and refreshes on TTL expiry', async () => {
    let nowMs = Date.parse('2026-06-15T12:00:00.000Z');
    const clock: Clock = { now: () => new Date(nowMs) };
    const store = new SqliteStore(':memory:');
    const services = buildServices(loadConfig({}), store, clock, {
      spawn: async () => ({ bbThreadId: 'thr_stub' }),
    });
    try {
      const op = services.actors.register(DEFAULT_TENANT, {
        displayName: 'operator',
        kind: 'human',
      });
      const caller = { tenantId: DEFAULT_TENANT, actorId: op.id };

      // Start a run and warm getBoard before any tasks complete
      const started = await services.crew.start(caller, {
        brief: 'Telemetry auto-invalidation test',
        workingContext: { repoPath: '/tmp/repo-telemetry', isolation: 'shared' },
      });
      const runId = started.id;
      const planner = services.actors.register(DEFAULT_TENANT, {
        displayName: 'planner',
        kind: 'agent',
      });
      const worker = services.actors.register(DEFAULT_TENANT, {
        displayName: 'worker',
        kind: 'agent',
      });
      const reviewer = services.actors.register(DEFAULT_TENANT, {
        displayName: 'reviewer',
        kind: 'agent',
      });
      const joinedAt = new Date(nowMs).toISOString();
      store.insertCrewMember({
        id: planner.id,
        tenantId: DEFAULT_TENANT,
        crewRunId: runId,
        role: 'planner',
        bbThreadId: null,
        state: 'active',
        lastHeartbeatAt: joinedAt,
        currentActivity: null,
        createdAt: joinedAt,
      });
      store.insertCrewMember({
        id: worker.id,
        tenantId: DEFAULT_TENANT,
        crewRunId: runId,
        role: 'worker',
        bbThreadId: null,
        state: 'active',
        lastHeartbeatAt: joinedAt,
        currentActivity: null,
        createdAt: joinedAt,
      });
      store.insertCrewMember({
        id: reviewer.id,
        tenantId: DEFAULT_TENANT,
        crewRunId: runId,
        role: 'reviewer',
        bbThreadId: null,
        state: 'active',
        lastHeartbeatAt: joinedAt,
        currentActivity: null,
        createdAt: joinedAt,
      });

      nowMs += 10_000;
      await services.crew.submitPlan({ tenantId: DEFAULT_TENANT, actorId: planner.id }, runId, [
        { id: 'T1', description: 'Task 1' },
      ]);

      // Warm cache: no completed/reviewed stages yet
      const warmBoard = services.missionControl.getBoard(DEFAULT_TENANT, runId);
      const warmInDev = warmBoard.horizon.stageTelemetry.find((s) => s.stage === 'in_dev');
      expect(warmInDev?.sampleCount ?? 0).toBe(0);

      // Advance clock by only 15s (well within 5-minute TTL) and complete + SHIP via direct CrewService
      nowMs += 15_000;
      const claimed = services.crew.claimTask(
        { tenantId: DEFAULT_TENANT, actorId: worker.id },
        runId,
      );
      expect(claimed).not.toBeNull();
      nowMs += 20_000;
      await services.crew.reportOutcome(
        { tenantId: DEFAULT_TENANT, actorId: worker.id },
        runId,
        claimed!.id,
        'completed',
        undefined,
        'done',
        claimed!.attempt,
      );
      nowMs += 10_000;
      await services.crew.submitReview(
        { tenantId: DEFAULT_TENANT, actorId: reviewer.id },
        runId,
        claimed!.id,
        'SHIP',
        'looks good',
        claimed!.attempt,
      );

      // Without manual invalidation and before TTL expires, getBoard must reflect new in_dev/in_review telemetry
      const refreshedBoard = services.missionControl.getBoard(DEFAULT_TENANT, runId);
      expect(
        refreshedBoard.horizon.stageTelemetry.find((s) => s.stage === 'in_dev')?.sampleCount,
      ).toBe(1);
      expect(
        refreshedBoard.horizon.stageTelemetry.find((s) => s.stage === 'in_review')?.sampleCount,
      ).toBe(1);

      // Also verify terminal listRuns vs getRunDetail parity on a cancelled run
      const toCancel = await services.crew.start(caller, {
        brief: 'Cancelled run parity test',
        workingContext: { repoPath: '/tmp/repo-telemetry', isolation: 'shared' },
      });
      services.crew.cancel(caller, toCancel.id);
      const listEntry = services.crew.listRuns(caller).find((r) => r.id === toCancel.id);
      const detailEntry = services.crew.getRunDetail(caller, toCancel.id);
      expect(listEntry?.inputSupervision).toEqual(detailEntry.inputSupervision);
    } finally {
      store.close();
    }
  });

  it('avoids per-task listReviewsForTask reads on shared boards and invalidates stageTelemetry on shared SHIP before TTL', async () => {
    const { coordinationHarness } = await import('./helpers/shared-026.coordination');
    const { tenant: sharedTenant, tokens } = await import('./helpers/shared-026');
    const h = await coordinationHarness('sqlite');
    try {
      const taskId = h.ids.a;
      const invite = (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!;
      expect(invite).toBeDefined();
      const work = (await h.claim('a', invite, 'work-053')).body as unknown as Parameters<
        typeof h.outcomeInput
      >[0];
      expect(
        (await h.request('outcome', await h.outcomeInput(work, 'outcome-053'), tokens.contributor))
          .status,
      ).toBe(200);
      const reviewInvite = (await h.inbox('b', 'reviewer')).find((i) => i.taskId === taskId)!;
      const review = (await h.claim('b', reviewInvite, 'review-053')).body as unknown as Parameters<
        typeof h.reviewInput
      >[0];

      const scopes = new Set(['scope']);
      // Warm board before SHIP review exists
      const warm = h.services.missionControl.getBoard(sharedTenant, h.runId, scopes);
      expect(
        warm.horizon.stageTelemetry.find((s) => s.stage === 'in_review')?.sampleCount ?? 0,
      ).toBe(0);

      // Submit a real shared SHIP review through SharedService before TTL expires
      h.clock.advanceMs(15_000);
      const shipRes = await h.request(
        'review',
        await h.reviewInput(review, 'SHIP', 'ship-053'),
        tokens.other,
      );
      expect(shipRes.body.state).toBe('accepted');

      // Install per-task spy ONLY after SHIP completes
      const perTaskSpy = vi.spyOn(h.store, 'listReviewsForTask');
      perTaskSpy.mockClear();
      const refreshed = h.services.missionControl.getBoard(sharedTenant, h.runId, scopes);
      expect(perTaskSpy).toHaveBeenCalledTimes(0);
      expect(
        refreshed.horizon.stageTelemetry.find((s) => s.stage === 'in_review')?.sampleCount,
      ).toBe(1);
      perTaskSpy.mockRestore();
    } finally {
      await h.close();
    }
  });
});
