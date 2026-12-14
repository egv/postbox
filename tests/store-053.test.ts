import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import type { Store } from '../src/store/store';
import type { CrewRun, Review, Task } from '../src/domain/types';

const TENANT = 'default';

function makeRun(
  id: string,
  state: CrewRun['state'],
  updatedAt: string,
  summary: CrewRun['summary'] = null,
): CrewRun {
  return {
    id,
    tenantId: TENANT,
    brief: `Brief for ${id}`,
    workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    state,
    summary,
    territory: [],
    territoryUpdated: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

function makeTask(id: string, crewRunId: string, state: Task['state'], attempt = 1): Task {
  return {
    id,
    tenantId: TENANT,
    crewRunId,
    description: `Task ${id}`,
    dependsOn: [],
    state,
    claimedBy: null,
    attempt,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeReview(
  id: string,
  crewRunId: string,
  taskId: string,
  attempt: number,
  decision: Review['decision'],
  createdAt: string,
): Review {
  return {
    id,
    tenantId: TENANT,
    crewRunId,
    taskId,
    attempt,
    decision,
    feedback: `${decision} on ${taskId}#${attempt}`,
    createdAt,
  };
}

function runParitySuite(name: string, createStore: () => Store) {
  describe(`053 store methods (${name})`, () => {
    it('listReviewsForRun returns all reviews for a run in chronological order', () => {
      const store = createStore();
      try {
        store.insertCrewRun(makeRun('run-1', 'executing', '2026-06-01T10:00:00.000Z'));
        store.insertCrewRun(makeRun('run-2', 'executing', '2026-06-01T10:00:00.000Z'));
        store.insertTask(makeTask('t1', 'run-1', 'completed', 2));
        store.insertTask(makeTask('t2', 'run-1', 'completed', 1));
        store.insertTask(makeTask('t3', 'run-2', 'completed', 1));

        store.insertReview(makeReview('r2', 'run-1', 't2', 1, 'SHIP', '2026-06-01T10:02:00.000Z'));
        store.insertReview(
          makeReview('r1', 'run-1', 't1', 1, 'NEEDS_WORK', '2026-06-01T10:01:00.000Z'),
        );
        store.insertReview(makeReview('r3', 'run-1', 't1', 2, 'SHIP', '2026-06-01T10:03:00.000Z'));
        store.insertReview(makeReview('r4', 'run-2', 't3', 1, 'SHIP', '2026-06-01T10:04:00.000Z'));

        const run1Reviews = store.listReviewsForRun('run-1');
        expect(run1Reviews.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
        expect(store.listReviewsForRun('run-2').map((r) => r.id)).toEqual(['r4']);
        expect(store.listReviewsForRun('run-missing')).toEqual([]);
      } finally {
        store.close();
      }
    });

    it('getTaskCountsByRun preserves exact current-attempt SHIP semantics', () => {
      const store = createStore();
      try {
        store.insertCrewRun(makeRun('run-a', 'executing', '2026-06-01T10:00:00.000Z'));
        store.insertCrewRun(makeRun('run-b', 'done', '2026-06-01T10:00:00.000Z'));

        // run-a:
        // t1: completed attempt 2, SHIP on attempt 2 -> shipped
        store.insertTask(makeTask('t1', 'run-a', 'completed', 2));
        store.insertReview(
          makeReview('rv1', 'run-a', 't1', 1, 'NEEDS_WORK', '2026-06-01T10:01:00.000Z'),
        );
        store.insertReview(makeReview('rv2', 'run-a', 't1', 2, 'SHIP', '2026-06-01T10:02:00.000Z'));

        // t2: completed attempt 2, SHIP only on attempt 1 -> NOT shipped
        store.insertTask(makeTask('t2', 'run-a', 'completed', 2));
        store.insertReview(makeReview('rv3', 'run-a', 't2', 1, 'SHIP', '2026-06-01T10:01:00.000Z'));

        // t3: in_progress attempt 1, SHIP on attempt 1 -> NOT shipped (not completed)
        store.insertTask(makeTask('t3', 'run-a', 'in_progress', 1));
        store.insertReview(makeReview('rv4', 'run-a', 't3', 1, 'SHIP', '2026-06-01T10:01:00.000Z'));

        // t4: needs_human, t5: failed, t6: blocked
        store.insertTask(makeTask('t4', 'run-a', 'needs_human', 1));
        store.insertTask(makeTask('t5', 'run-a', 'failed', 1));
        store.insertTask(makeTask('t6', 'run-a', 'blocked', 0));

        // run-b: 1 shipped task
        store.insertTask(makeTask('tb1', 'run-b', 'completed', 1));
        store.insertReview(
          makeReview('rvb1', 'run-b', 'tb1', 1, 'SHIP', '2026-06-01T10:01:00.000Z'),
        );

        const counts = store.getTaskCountsByRun(TENANT);
        expect(counts.get('run-a')).toEqual({
          tasks: 6,
          shipped: 1,
          needsHuman: 1,
          failed: 1,
          blocked: 1,
        });
        expect(counts.get('run-b')).toEqual({
          tasks: 1,
          shipped: 1,
          needsHuman: 0,
          failed: 0,
          blocked: 0,
        });
      } finally {
        store.close();
      }
    });

    it('partitions active/recent vs history runs accurately and paginates history with cursors', () => {
      const store = createStore();
      try {
        const cutoff = '2026-06-10T00:00:00.000Z';

        // Active / recent runs (should be in listActiveAndRecentCrewRuns, NOT history):
        store.insertCrewRun(makeRun('r-exec', 'executing', '2026-06-01T00:00:00.000Z'));
        store.insertCrewRun(makeRun('r-pause', 'paused', '2026-06-02T00:00:00.000Z'));
        store.insertCrewRun(makeRun('r-recent-done', 'done', '2026-06-10T00:00:00.000Z'));
        store.insertCrewRun(makeRun('r-recent-stop', 'stopped', '2026-06-11T00:00:00.000Z'));
        store.insertCrewRun(makeRun('r-unack-fail', 'failed', '2026-05-01T00:00:00.000Z', null));

        // History runs (should be in listHistoryCrewRuns, NOT active/recent):
        store.insertCrewRun(makeRun('r-hist-1', 'done', '2026-06-09T23:59:59.000Z'));
        store.insertCrewRun(makeRun('r-hist-2b', 'stopped', '2026-06-08T12:00:00.000Z'));
        store.insertCrewRun(makeRun('r-hist-2a', 'done', '2026-06-08T12:00:00.000Z'));
        store.insertCrewRun(
          makeRun('r-ack-fail-1', 'failed', '2026-06-12T00:00:00.000Z', { acknowledged: true }),
        );
        store.insertCrewRun(
          makeRun('r-ack-fail-2', 'failed', '2026-06-05T00:00:00.000Z', {
            acknowledgedAt: '2026-06-05T01:00:00.000Z',
          }),
        );

        const active = store.listActiveAndRecentCrewRuns(TENANT, cutoff);
        expect(active.map((r) => r.id)).toEqual([
          'r-ack-fail-1',
          'r-recent-stop',
          'r-recent-done',
          'r-pause',
          'r-exec',
          'r-unack-fail',
        ]);

        expect(store.countHistoryCrewRuns(TENANT, cutoff)).toBe(5);

        const page1 = store.listHistoryCrewRuns(TENANT, cutoff, { limit: 2 });
        expect(page1.total).toBe(5);
        expect(page1.runs.map((r) => r.id)).toEqual(['r-ack-fail-1', 'r-hist-1']);
        expect(page1.nextCursor).not.toBeNull();

        const page2 = store.listHistoryCrewRuns(TENANT, cutoff, {
          limit: 2,
          cursor: page1.nextCursor!,
        });
        expect(page2.total).toBe(5);
        expect(page2.runs.map((r) => r.id)).toEqual(['r-hist-2b', 'r-hist-2a']);
        expect(page2.nextCursor).not.toBeNull();

        const page3 = store.listHistoryCrewRuns(TENANT, cutoff, {
          limit: 2,
          cursor: page2.nextCursor!,
        });
        expect(page3.total).toBe(5);
        expect(page3.runs.map((r) => r.id)).toEqual(['r-ack-fail-2']);
        expect(page3.nextCursor).toBeNull();
      } finally {
        store.close();
      }
    });

    it('listCrewRecords returns full payload and result in insertion order', () => {
      const store = createStore();
      try {
        store.insertCrewRun(makeRun('run-rec', 'executing', '2026-06-01T00:00:00.000Z'));
        store.putCrewRecord({
          tenantId: TENANT,
          crewRunId: 'run-rec',
          kind: 'request',
          key: 'k1',
          payload: { reason: 'first' },
          result: { id: 'req-1' },
        });
        store.putCrewRecord({
          tenantId: TENANT,
          crewRunId: 'run-rec',
          kind: 'request',
          key: 'k2',
          payload: { reason: 'second' },
          result: { id: 'req-2' },
        });

        const getRecordSpy = vi.spyOn(store, 'getCrewRecord');
        const records = store.listCrewRecords(TENANT, 'run-rec');
        expect(getRecordSpy).not.toHaveBeenCalled();
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({
          kind: 'request',
          key: 'k1',
          payload: { reason: 'first' },
          result: { id: 'req-1' },
        });
        expect(records[1]).toMatchObject({
          kind: 'request',
          key: 'k2',
          payload: { reason: 'second' },
          result: { id: 'req-2' },
        });
      } finally {
        store.close();
      }
    });

    it('listCrewMembers preserves insertion order across mixed member states', () => {
      const store = createStore();
      try {
        store.insertCrewRun(makeRun('run-mem', 'executing', '2026-06-01T00:00:00.000Z'));
        const states: Array<'finished' | 'active' | 'dead' | 'spawning'> = [
          'finished',
          'active',
          'dead',
          'spawning',
        ];
        states.forEach((state, idx) => {
          store.insertCrewMember({
            id: `m-${idx}-${state}`,
            tenantId: TENANT,
            crewRunId: 'run-mem',
            role: idx === 0 || idx === 1 ? 'planner' : 'worker',
            bbThreadId: null,
            state,
            lastHeartbeatAt: '2026-06-01T00:00:00.000Z',
            currentActivity: null,
            createdAt: '2026-06-01T00:00:00.000Z',
          });
        });
        const members = store.listCrewMembers('run-mem');
        expect(members.map((m) => m.id)).toEqual([
          'm-0-finished',
          'm-1-active',
          'm-2-dead',
          'm-3-spawning',
        ]);
      } finally {
        store.close();
      }
    });
  });
}

runParitySuite('MemoryStore', () => new MemoryStore());
runParitySuite('SqliteStore', () => new SqliteStore(':memory:'));

describe('053 SQLite index & EXPLAIN QUERY PLAN verification', () => {
  it('creates all 4 indexes and uses them without full-table scans on review or crew_member', () => {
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

      const reviewTaskPlan = explain(
        'SELECT * FROM review WHERE task_id = ? ORDER BY created_at ASC, id ASC',
        't1',
      );
      expect(reviewTaskPlan).toContain('ix_review_task');
      expect(reviewTaskPlan).not.toMatch(/\bSCAN review\b/);

      const reviewRunPlan = explain(
        'SELECT * FROM review WHERE crew_run_id = ? ORDER BY created_at ASC, id ASC',
        'run-1',
      );
      expect(reviewRunPlan).toContain('ix_review_run');
      expect(reviewRunPlan).not.toMatch(/\bSCAN review\b/);

      const memberRunPlan = explain(
        'SELECT * FROM crew_member WHERE crew_run_id = ? ORDER BY rowid',
        'run-1',
      );
      expect(memberRunPlan).toContain('ix_crew_member_run');
      expect(memberRunPlan).not.toMatch(/\bSCAN crew_member\b/);

      const activeRunsPlan = explain(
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
        TENANT,
        '2026-06-10T00:00:00.000Z',
      );
      expect(activeRunsPlan).toContain('ix_crew_run_tenant_updated');
      expect(activeRunsPlan).not.toMatch(/\bSCAN crew_run\b/);
    } finally {
      store.close();
    }
  });

  it('recreates ix_crew_member_run on first open when migrating legacy crew_member table', () => {
    const rawDb = new Database(':memory:');
    rawDb.exec(`
      CREATE TABLE crew_member (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        crew_run_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('planner','worker','reviewer')),
        bb_thread_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('spawning','active','dead','finished')),
        last_heartbeat_at TEXT,
        current_activity TEXT,
        created_at TEXT NOT NULL
      );
    `);

    const store = new SqliteStore(':memory:', () => rawDb);
    try {
      const indexes = rawDb.prepare(`PRAGMA index_list('crew_member')`).all() as Array<{
        name: string;
      }>;
      expect(indexes.map((i) => i.name)).toContain('ix_crew_member_run');

      const planRows = rawDb
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM crew_member WHERE crew_run_id = ?')
        .all('run-1') as Array<{ detail: string }>;
      const plan = planRows.map((r) => r.detail).join(' | ');
      expect(plan).toContain('ix_crew_member_run');
      expect(plan).not.toMatch(/\bSCAN crew_member\b/);
    } finally {
      store.close();
    }
  });
});
