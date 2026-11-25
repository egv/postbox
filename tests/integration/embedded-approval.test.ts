import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner } from '../../src/services/spawner';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'default';
const op = { tenantId, actorId: 'operator' };
const projectId = 'proj_fixture';
const threadId = 'thr_fixture_owner';

function fixture(backend: string) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-approval-evidence-'));
  const path = join(dir, 'store.db');
  const store = backend === 'sqlite' ? new SqliteStore(path) : new MemoryStore();
  const spawner = new FakeSpawner();
  const waker = { wake: vi.fn(async () => {}) };
  const boot = (db: SqliteStore | MemoryStore) =>
    buildServices(
      { ...loadConfig({}), embeddedAdmission: true },
      db,
      new FakeClock(),
      spawner,
      waker,
      undefined,
      new FakeProjectResolver(),
    ).crew;
  const crew = boot(store);
  const start = (reviewIterationCap = 1) =>
    crew.start(op, {
      brief: 'synthetic',
      workingContext: { repoPath: dir, isolation: 'shared', bbProject: projectId },
      config: { reviewIterationCap, workerConcurrency: 1 },
    });
  const member = (runId: string, role: string) => ({
    tenantId,
    actorId: store.listCrewMembers(runId).findLast((m) => m.role === role)!.id,
  });
  return {
    store,
    crew,
    spawner,
    waker,
    start,
    member,
    forgetProof(taskId: string) {
      // Reproduce the value the old writer leaves on an untouched row; keep the real activity ledger.
      if (store instanceof MemoryStore)
        (store as unknown as { taskFailureProofs: Map<string, string> }).taskFailureProofs.delete(
          taskId,
        );
      else {
        const raw = new Database(path);
        try {
          raw.prepare('UPDATE task SET worker_failure_proof=NULL WHERE id=?').run(taskId);
        } finally {
          raw.close();
        }
      }
      expect(store.getTaskFailureProof(tenantId, taskId)).toBeNull();
    },
    async afterRestart(check: (successor: typeof crew, store: SqliteStore | MemoryStore) => void) {
      await crew.stopReviewRecoveryLoop();
      const reopened = backend === 'sqlite' ? new SqliteStore(path) : store;
      const successor = boot(reopened);
      try {
        check(successor, reopened);
      } finally {
        await successor.stopReviewRecoveryLoop();
        if (reopened !== store && reopened instanceof SqliteStore) reopened.close();
      }
    },
    async close() {
      await crew.stopReviewRecoveryLoop();
      if (store instanceof SqliteStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const snapshot = (store: SqliteStore | MemoryStore, id: string) => ({
  run: store.getCrewRun(tenantId, id),
  revision: store.getCrewRevision(tenantId, id),
  tasks: store.listTasks(id),
  members: store.listCrewMembers(id),
  events: store.listCrewActivity(id),
  records: store.listCrewRecords(tenantId, id),
});

describe.each(['sqlite', 'memory'])('%s conflicting approval evidence', (backend) => {
  it.each([
    [true, true, false],
    [true, false, true],
    [false, true, true],
  ] as const)('legacy=%s declined=%s allowed=%s', async (legacy, declined, allowed) => {
    const h = fixture(backend);
    try {
      const run = await h.start();
      const worker = () => h.member(run.id, 'worker');
      await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
        { id: 'work', description: 'synthetic' },
      ]);
      const task = h.crew.claimTask(worker(), run.id)!;
      await h.crew.reportOutcome(worker(), run.id, task.id, 'failed');
      const failureId = h.store.listCrewActivity(run.id).find((e) => e.kind === 'task_failed')!.id;
      if (declined) {
        await h.crew.requestChange(op, run.id, {
          key: 'change',
          affectedTaskIds: [task.id],
          scopeRationale: 'scope',
          reason: 'change',
          references: [],
          evidence: [],
          requiresDecision: true,
        });
        await h.crew.decideChange(op, run.id, 'change', {
          key: 'decline',
          expectedRevision: h.store.getCrewRevision(tenantId, run.id),
          decision: 'decline',
          guidance: 'do not change',
          affectedTaskIds: [task.id],
        });
      }
      if (legacy) h.forgetProof(task.id);
      const before = snapshot(h.store, run.id);
      const approval = {
        projectId,
        threadId,
        runId: run.id,
        taskKey: 'work',
        attempt: 0,
        failureId,
        reason: 'fixture',
      };
      if (allowed) expect(h.crew.continueEmbeddedApproval(approval)).toBe('recorded');
      else {
        expect(() => h.crew.continueEmbeddedApproval(approval)).toThrow(
          'No matching unreviewed worker refusal',
        );
        expect(snapshot(h.store, run.id)).toEqual(before);
      }
    } finally {
      await h.close();
    }
  });

  it('refuses a legacy claim activity explicitly labeled with the wrong role', async () => {
    const h = fixture(backend);
    try {
      const run = await h.start();
      await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
        { id: 'work', description: 'fixture' },
      ]);
      const worker = h.member(run.id, 'worker');
      const insert = h.store.insertCrewActivity.bind(h.store);
      const mock = vi
        .spyOn(h.store, 'insertCrewActivity')
        .mockImplementation((event) =>
          insert(event.kind === 'task_claimed' ? { ...event, role: 'reviewer' } : event),
        );
      const task = h.crew.claimTask(worker, run.id)!;
      mock.mockRestore();
      await h.crew.reportOutcome(worker, run.id, task.id, 'failed');
      const failureId = h.store.getTaskFailureProof(tenantId, task.id)!;
      h.forgetProof(task.id);
      const before = snapshot(h.store, run.id);
      expect(() =>
        h.crew.continueEmbeddedApproval({
          projectId,
          threadId,
          runId: run.id,
          taskKey: 'work',
          attempt: 0,
          failureId,
          reason: 'fixture',
        }),
      ).toThrow('No matching unreviewed worker refusal');
      expect(snapshot(h.store, run.id)).toEqual(before);
    } finally {
      await h.close();
    }
  });

  it.each([
    'matched',
    'different member',
    'different review',
    'missing status',
    'unknown',
  ] as const)('requires a causally bound recovery dispatch settlement: %s', async (variant) => {
    const h = fixture(backend);
    try {
      const run = await h.start();
      const planner = h.member(run.id, 'planner');
      await h.crew.submitPlan(planner, run.id, [{ id: 'work', description: 'fixture' }]);
      const worker = h.member(run.id, 'worker');
      const task = h.crew.claimTask(worker, run.id)!;
      await h.crew.reportOutcome(worker, run.id, task.id, 'failed');
      const receipt = { tenantId, crewRunId: run.id, kind: 'review_recovery_dispatch' as const };
      h.store.putCrewRecord({
        ...receipt,
        key: 'fixture-intent',
        payload: {
          type: 'intent',
          role: 'planner',
          memberId: planner.actorId,
          reviewId: null,
          deadline: '2099-01-01T00:00:00.000Z',
        },
        result: {},
      });
      h.store.putCrewRecord({
        ...receipt,
        key: 'fixture-intent:settled',
        payload: {
          type: 'settlement',
          memberId: variant === 'different member' ? worker.actorId : planner.actorId,
          reviewId: variant === 'different review' ? 'another-review' : null,
        },
        result:
          variant === 'missing status'
            ? {}
            : { status: variant === 'unknown' ? 'unknown' : 'joined' },
      });
      const before = snapshot(h.store, run.id),
        spawns = h.spawner.requests.length,
        wakes = h.waker.wake.mock.calls.length;
      const approval = {
        projectId,
        threadId,
        runId: run.id,
        taskKey: 'work',
        attempt: 0,
        failureId: h.store.getTaskFailureProof(tenantId, task.id)!,
        reason: 'fixture',
      };
      if (variant === 'matched') expect(h.crew.continueEmbeddedApproval(approval)).toBe('recorded');
      else {
        expect(() => h.crew.continueEmbeddedApproval(approval)).toThrow(
          'Run or task is not eligible for approval',
        );
        await Promise.resolve();
        expect(snapshot(h.store, run.id)).toEqual(before);
        expect(h.spawner.requests).toHaveLength(spawns);
        expect(h.waker.wake).toHaveBeenCalledTimes(wakes);
      }
    } finally {
      await h.close();
    }
  });

  it('uses the retained worker role rather than a reclassified global role for exact failure proof', async () => {
    const h = fixture(backend);
    try {
      h.store.upsertRoleDefinition(tenantId, {
        ...h.store.getRoleDefinition(tenantId, 'worker')!,
        key: 'old_worker',
      });
      const run = await h.start();
      await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
        { id: 'work', role: 'old_worker', description: 'synthetic' },
      ]);
      const worker = h.member(run.id, 'old_worker');
      const task = h.crew.claimTask(worker, run.id)!;
      await h.crew.reportOutcome(worker, run.id, task.id, 'failed');
      h.store.upsertRoleDefinition(tenantId, {
        ...h.store.getRoleDefinition(tenantId, 'reviewer')!,
        key: 'old_worker',
      });
      const failureId = h.store.getTaskFailureProof(tenantId, task.id)!;
      expect(
        h.crew.continueEmbeddedApproval({
          projectId,
          threadId,
          runId: run.id,
          taskKey: 'work',
          attempt: 0,
          failureId,
          reason: 'historical role',
        }),
      ).toBe('recorded');
    } finally {
      await h.close();
    }
  });

  it('replays a captured old consumption without completing its previously interrupted resume', async () => {
    const h = fixture(backend);
    try {
      const run = await h.start();
      await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
        { id: 'work', description: 'synthetic' },
      ]);
      const worker = h.member(run.id, 'worker');
      const task = h.crew.claimTask(worker, run.id)!;
      await h.crew.reportOutcome(worker, run.id, task.id, 'failed');
      const failure = h.store.listCrewActivity(run.id).find((e) => e.kind === 'task_failed')!;
      const reason = 'previously authorized';
      h.store.updateTask({
        ...h.store.getTask(tenantId, task.id)!,
        state: 'ready',
        claimedBy: null,
      });
      h.forgetProof(task.id);
      h.store.insertCrewActivity({
        ...failure,
        id: 'old-retained-consumption',
        kind: 'task_reopened',
        role: 'operator',
        actorId: threadId,
        detail: reason,
        summary: `resolved worker refusal ${failure.id} for work`,
      });
      await h.afterRestart((successor, store) => {
        const before = snapshot(store, run.id);
        expect(before.run?.state).toBe('paused');
        const command = {
          projectId,
          threadId,
          runId: run.id,
          taskKey: 'work',
          attempt: 0,
          failureId: failure.id,
          reason,
        };
        expect(successor.continueEmbeddedApproval(command)).toBe('alreadyConsumed');
        expect(() =>
          successor.continueEmbeddedApproval({ ...command, reason: 'replacement' }),
        ).toThrow();
        expect(snapshot(store, run.id)).toEqual(before);
      });
    } finally {
      await h.close();
    }
  });

  it.each([
    'valid',
    'claimant',
    'wrong role',
    'disagreement',
    'contradictory feedback',
    'contradictory verdict',
    'historical custom role',
    'orphan older recovery',
    'mislinked older recovery',
    'orphan resolved recovery',
    'orphan resolution only',
    'mislinked resolution',
    'duplicate review activity',
    'mislinked review activity',
    'wrong explicit review activity role',
    'mislinked escalation guidance',
    'corroborated sibling escalation guidance',
    'mislinked guidance duplicates sibling evidence',
    'duplicate sibling receipt cannot explain mislinked guidance',
    'sibling recovery disagrees with retained reviewer',
    'sibling recovery reviewer is an earlier claimant without review activity',
    'sibling recovery reviewer is an earlier claimant with anonymous review activity',
    'below-cap historical recovery receipt',
    'contradictory resolution key',
    'legacy null escalation claimant',
    'different valid worker in current escalation',
    'contradictory review disposition text',
    'contradictory resolution action',
    'contradictory resolution attempt',
    'contradictory resolution state',
    'contradictory resolution run',
    'contradictory resolution claimant',
    'contradictory resolution planner',
    'resolution actor disagrees with guidance',
    'escalation claimant disagrees with the current worker',
    'self-review in an older escalation snapshot',
    'nonworker claimant in an older escalation snapshot',
    'retry receipt contradicting current parked attempt',
    'resolution linked only by snapshot',
    'unrelated review with same display label',
    'misbound activity duplicates same-label sibling evidence',
    'misbound activity credits a same-label sibling claimant',
    'misbound activity credits a same-label sibling with conflicting recovery',
    'anonymous misbound activity hides a named sibling self-review',
    'anonymous same-label sibling has independent recovery',
    'anonymous same-label sibling has contradictory resolution claimant',
    'anonymous same-label sibling has matching distinct guidance',
    'anonymous same-label sibling has contradictory distinct guidance',
    'anonymous same-label sibling has duplicate distinct guidance',
    'anonymous same-label sibling has an orphan older recovery',
    'mismatching older identity',
    'corroborated older recovery',
    'corroborated older retry',
    'unresolved current recovery after older retry',
    'absent legacy identity',
    'legacy review names another run',
    'prerequisite has a valid SHIP',
    'prerequisite SHIP names another run',
  ])('checks reviewer activity against recovery during reopen: %s', async (variant) => {
    const h = fixture(backend);
    try {
      const custom = variant === 'historical custom role';
      if (custom)
        h.store.upsertRoleDefinition(tenantId, {
          ...h.store.getRoleDefinition(tenantId, 'reviewer')!,
          key: 'old_reviewer',
        });
      const belowCap = variant === 'below-cap historical recovery receipt';
      const run = await h.start(belowCap ? 2 : 1);
      const legacy =
        variant === 'absent legacy identity' || variant === 'legacy review names another run';
      const foreignRun = 'unrelated-fixture-run';
      if (variant.endsWith('names another run'))
        h.store.insertCrewRun({ ...run, id: foreignRun, state: 'done' });
      await h.crew.submitPlan(h.member(run.id, 'planner'), run.id, [
        { id: 'work', description: 'synthetic' },
      ]);
      let worker = h.member(run.id, 'worker');
      const unresolved = variant === 'unresolved current recovery after older retry';
      const retry = variant === 'corroborated older retry' || unresolved;
      const historical =
        retry ||
        [
          'mismatching older identity',
          'mislinked older recovery',
          'corroborated older recovery',
          'self-review in an older escalation snapshot',
          'nonworker claimant in an older escalation snapshot',
        ].includes(variant);
      let task = h.crew.claimTask(worker, run.id)!;
      if (belowCap) {
        await h.crew.reportOutcome(worker, run.id, task.id, 'completed');
        await h.crew.submitReview(
          h.member(run.id, 'reviewer'),
          run.id,
          task.id,
          'NEEDS_WORK',
          'real below-cap review',
        );
        task = h.crew.claimTask(worker, run.id)!;
        expect(task.attempt).toBe(1);
      }
      if (historical) {
        await h.crew.reportOutcome(worker, run.id, task.id, 'completed');
        const earlierReviewer = h.member(run.id, 'reviewer');
        await h.crew.submitReview(
          earlierReviewer,
          run.id,
          task.id,
          'NEEDS_WORK',
          'earlier independent review',
        );
        const earlier = h.store.listReviewsForTask(task.id)[0]!;
        await h.crew.recoverReview(h.member(run.id, 'planner'), run.id, task.id, {
          reviewId: earlier.id,
          key: 'earlier-escalation',
          expectedRevision: h.store.getCrewRevision(tenantId, run.id),
          action: retry ? 'retry' : 'escalate',
          guidance: 'synthetic rework',
        });
        if (!retry) {
          expect(
            h.crew.continueEmbeddedApproval({
              projectId,
              threadId,
              runId: run.id,
              taskKey: 'work',
              attempt: 1,
              reason: 'historical approval',
            }),
          ).toBe('recorded');
          await expect
            .poll(() =>
              h.store
                .listCrewMembers(run.id)
                .some(
                  (m) =>
                    m.role === 'worker' &&
                    m.id !== worker.actorId &&
                    m.bbThreadId &&
                    m.state === 'spawning',
                ),
            )
            .toBe(true);
        }
        worker = h.member(run.id, 'worker');
        task = h.crew.claimTask(worker, run.id)!;
        expect(task.attempt).toBe(retry ? 2 : 1);
      }
      await h.crew.reportOutcome(
        worker,
        run.id,
        task.id,
        'completed',
        undefined,
        undefined,
        task.attempt,
      );
      const reviewer = h.member(run.id, custom ? 'old_reviewer' : 'reviewer');
      const insert = h.store.putCrewRecord.bind(h.store);
      const otherReviewer = 'synthetic_alternate_reviewer';
      const contradictActivity =
        variant === 'contradictory feedback' || variant === 'contradictory verdict';
      if (variant === 'disagreement' || contradictActivity) {
        const member = h.store.getCrewMember(tenantId, reviewer.actorId)!;
        h.store.insertCrewMember({
          ...member,
          id: otherReviewer,
          bbThreadId: null,
          state: 'finished',
        });
      }
      const insertActivity = h.store.insertCrewActivity.bind(h.store);
      const activityMock = vi.spyOn(h.store, 'insertCrewActivity').mockImplementation((row) => {
        if (row.kind === 'review' && legacy) return;
        if (row.kind === 'review' && variant === 'wrong explicit review activity role')
          return insertActivity({ ...row, role: 'worker' });
        if (row.kind === 'review' && variant === 'mislinked review activity')
          return insertActivity({ ...row, taskId: `${run.id}:nonexistent` });
        if (row.kind === 'review' && variant === 'contradictory review disposition text')
          return insertActivity({
            ...row,
            summary: row.summary.replace('sent back for rework', 'shipped'),
          });
        if (
          row.kind === 'review' &&
          [
            'unrelated review with same display label',
            'misbound activity duplicates same-label sibling evidence',
            'misbound activity credits a same-label sibling claimant',
            'misbound activity credits a same-label sibling with conflicting recovery',
            'anonymous misbound activity hides a named sibling self-review',
            'anonymous same-label sibling has independent recovery',
            'anonymous same-label sibling has contradictory resolution claimant',
            'anonymous same-label sibling has matching distinct guidance',
            'anonymous same-label sibling has contradictory distinct guidance',
            'anonymous same-label sibling has duplicate distinct guidance',
            'anonymous same-label sibling has an orphan older recovery',
          ].includes(variant)
        ) {
          const sibling = `${run.id}:sibling:work`;
          h.store.insertTask({
            ...h.store.getTask(tenantId, task.id)!,
            id: sibling,
            state: 'needs_human',
          });
          h.store.insertReview({
            id: 'sibling-review',
            tenantId,
            crewRunId: run.id,
            taskId: sibling,
            attempt: 0,
            decision: 'NEEDS_WORK',
            feedback: row.detail!,
            createdAt: row.createdAt,
          });
          if (variant === 'misbound activity credits a same-label sibling claimant') {
            insertActivity({
              ...row,
              id: 'sibling-claim',
              kind: 'task_claimed',
              role: 'worker',
              taskId: sibling,
              summary: 'claimed sibling',
              detail: null,
            });
            return insertActivity({ ...row, taskId: sibling });
          }
          const anonymous = variant.startsWith('anonymous ');
          const selfReview =
            variant === 'anonymous misbound activity hides a named sibling self-review';
          if (
            anonymous ||
            variant === 'misbound activity credits a same-label sibling with conflicting recovery'
          ) {
            if (!anonymous)
              h.store.insertCrewMember({
                ...h.store.getCrewMember(tenantId, reviewer.actorId)!,
                id: otherReviewer,
                state: 'finished',
                bbThreadId: null,
              });
            insert({
              tenantId,
              crewRunId: run.id,
              kind: 'review_recovery',
              key: 'sibling-review',
              payload: {
                taskId: sibling,
                attempt: 1,
                reviewer: selfReview
                  ? worker.actorId
                  : anonymous
                    ? reviewer.actorId
                    : otherReviewer,
                feedback: row.detail,
              },
              result: {},
            });
            // A retained sibling receipt avoids the unrelated unresolved-028 veto.
            const key = 'sibling-escalate';
            insert({
              tenantId,
              crewRunId: run.id,
              kind: 'review_recovery_resolution',
              key,
              payload: {
                key,
                taskId: sibling,
                reviewId: 'sibling-review',
                action: 'escalate',
                planner: h.member(run.id, 'planner').actorId,
                guidance:
                  variant === 'anonymous same-label sibling has contradictory distinct guidance'
                    ? 'different legacy sibling'
                    : 'legacy sibling',
              },
              result: {
                task: {
                  ...h.store.getTask(tenantId, sibling)!,
                  attempt: 1,
                  ...(variant ===
                  'anonymous same-label sibling has contradictory resolution claimant'
                    ? { claimedBy: reviewer.actorId }
                    : {}),
                },
              },
            });
            h.store.updateTask({ ...h.store.getTask(tenantId, sibling)!, attempt: 1 });
            if (variant === 'anonymous same-label sibling has an orphan older recovery') {
              insert({
                tenantId,
                crewRunId: run.id,
                kind: 'review_recovery',
                key: 'sibling-fictional-review',
                payload: {
                  taskId: sibling,
                  attempt: 9,
                  reviewer: worker.actorId,
                  feedback: 'retained contradiction',
                },
                result: {},
              });
            }
            if (
              variant.endsWith('distinct guidance') ||
              variant === 'anonymous same-label sibling has an orphan older recovery'
            ) {
              const siblingGuidance = {
                ...row,
                id: 'sibling-distinct-guidance',
                taskId: sibling,
                kind: 'guidance' as const,
                role: 'planner' as const,
                actorId: h.member(run.id, 'planner').actorId,
                summary: 'escalated a capped review to the operator',
                detail: 'legacy sibling',
              };
              insertActivity(siblingGuidance);
              if (variant === 'anonymous same-label sibling has duplicate distinct guidance')
                insertActivity({ ...siblingGuidance, id: 'duplicate-sibling-distinct-guidance' });
            }
            if (anonymous && !selfReview) insertActivity(row);
            return insertActivity({
              ...row,
              taskId: sibling,
              ...(anonymous ? { actorId: null } : {}),
              ...(anonymous && !selfReview ? { id: 'sibling-anonymous-review' } : {}),
            });
          }
          insertActivity({ ...row, id: 'sibling-review-activity', taskId: sibling });
          if (variant === 'misbound activity duplicates same-label sibling evidence')
            return insertActivity({ ...row, taskId: sibling });
        }
        if (row.kind === 'review' && variant === 'duplicate review activity')
          insertActivity({ ...row, id: 'duplicate-review-timeline-row' });
        if (row.kind !== 'review' || !contradictActivity) return insertActivity(row);
        insertActivity({
          ...row,
          actorId: otherReviewer,
          ...(variant === 'contradictory verdict'
            ? { summary: row.summary.replace('NEEDS_WORK', 'SHIP') }
            : { detail: 'conflicting retained feedback' }),
        });
      });
      const fake = vi.spyOn(h.store, 'putCrewRecord').mockImplementation((row) => {
        // The historical retry positive has no current 028 record (legacy data),
        // unlike the negative where a real second capped review creates one.
        if (row.kind === 'review_recovery' && (legacy || (retry && !unresolved))) return row;
        if (
          row.kind === 'review_recovery' &&
          ['claimant', 'wrong role', 'disagreement'].includes(variant)
        ) {
          const reviewer =
            variant === 'claimant'
              ? worker.actorId
              : variant === 'wrong role'
                ? h.member(run.id, 'planner').actorId
                : otherReviewer;
          return insert({ ...row, payload: { ...row.payload, reviewer } });
        }
        return insert(row);
      });
      const storeReview = h.store.insertReview.bind(h.store);
      const misboundReview =
        variant === 'legacy review names another run'
          ? vi
              .spyOn(h.store, 'insertReview')
              .mockImplementation((row) => storeReview({ ...row, crewRunId: foreignRun }))
          : undefined;
      try {
        await h.crew.submitReview(
          reviewer,
          run.id,
          task.id,
          'NEEDS_WORK',
          'unique fixture feedback',
          task.attempt,
        );
      } finally {
        misboundReview?.mockRestore();
      }
      fake.mockRestore();
      activityMock.mockRestore();
      const review = h.store.listReviewsForTask(task.id).find((r) => r.attempt === task.attempt)!;
      const guidanceMock =
        variant === 'mislinked escalation guidance'
          ? vi
              .spyOn(h.store, 'insertCrewActivity')
              .mockImplementation((row) =>
                insertActivity(
                  row.kind === 'guidance' ? { ...row, taskId: `${run.id}:unrelated` } : row,
                ),
              )
          : undefined;
      if (!legacy && !retry)
        await h.crew.recoverReview(h.member(run.id, 'planner'), run.id, task.id, {
          reviewId: review.id,
          key: 'escalate',
          expectedRevision: h.store.getCrewRevision(tenantId, run.id),
          action: 'escalate',
          guidance: 'operator decision',
        });
      guidanceMock?.mockRestore();
      if (variant.startsWith('prerequisite ')) {
        const dependency = `${run.id}:dependency`;
        const parked = h.store.getTask(tenantId, task.id)!;
        h.store.insertTask({
          ...parked,
          id: dependency,
          attempt: 0,
          state: 'completed',
          dependsOn: [],
        });
        h.store.updateTask({ ...parked, dependsOn: [dependency] });
        storeReview({
          ...review,
          id: 'dependency-review',
          taskId: dependency,
          attempt: 0,
          decision: 'SHIP',
          crewRunId: variant.endsWith('names another run') ? foreignRun : run.id,
        });
      }
      if (
        [
          'corroborated sibling escalation guidance',
          'mislinked guidance duplicates sibling evidence',
          'duplicate sibling receipt cannot explain mislinked guidance',
          'sibling recovery disagrees with retained reviewer',
          'sibling recovery reviewer is an earlier claimant without review activity',
          'sibling recovery reviewer is an earlier claimant with anonymous review activity',
        ].includes(variant)
      ) {
        const siblingId = `${run.id}:sibling`,
          reviewId = 'sibling-guidance-review';
        const sibling = { ...h.store.getTask(tenantId, task.id)!, id: siblingId };
        h.store.insertTask(sibling);
        h.store.insertReview({ ...review, id: reviewId, taskId: siblingId });
        const rows = h.store.listCrewRecords(tenantId, run.id);
        const recovery = rows.find(
          (row) => row.kind === 'review_recovery' && row.key === review.id,
        )!;
        const receipt = rows.find(
          (row) => row.kind === 'review_recovery_resolution' && row.key === 'escalate',
        )!;
        const claimConflict = variant.startsWith(
          'sibling recovery reviewer is an earlier claimant',
        );
        const conflicting =
          claimConflict || variant === 'sibling recovery disagrees with retained reviewer';
        if (conflicting)
          h.store.insertCrewMember({
            ...h.store.getCrewMember(tenantId, reviewer.actorId)!,
            id: otherReviewer,
            state: 'finished',
            bbThreadId: null,
          });
        insert({
          ...recovery,
          key: reviewId,
          payload: {
            ...recovery.payload,
            taskId: siblingId,
            ...(conflicting ? { reviewer: otherReviewer } : {}),
          },
        });
        if (conflicting) {
          const timeline = h.store
            .listCrewActivity(run.id)
            .find((event) => event.kind === 'review' && event.taskId === task.id)!;
          if (claimConflict)
            insertActivity({
              ...timeline,
              kind: 'task_claimed',
              role: 'worker',
              actorId: otherReviewer,
              id: 'sibling-contradictory-claim',
              taskId: siblingId,
              summary: 'claimed sibling',
              detail: null,
            });
          if (!claimConflict || variant.endsWith('with anonymous review activity'))
            insertActivity({
              ...timeline,
              id: 'sibling-review-conflict',
              ...(claimConflict ? { actorId: null } : {}),
              taskId: siblingId,
              summary: timeline.summary.replace('reviewed work:', 'reviewed sibling:'),
            });
        }
        const siblingReceipt = {
          ...receipt,
          key: 'sibling-escalation',
          payload: { ...receipt.payload, key: 'sibling-escalation', taskId: siblingId, reviewId },
          result: { task: sibling },
        };
        insert(siblingReceipt);
        if (variant === 'duplicate sibling receipt cannot explain mislinked guidance')
          insert({
            ...siblingReceipt,
            key: 'sibling-escalation-duplicate',
            payload: { ...siblingReceipt.payload, key: 'sibling-escalation-duplicate' },
          });
        const guidance = h.store
          .listCrewActivity(run.id)
          .find((event) => event.kind === 'guidance' && event.taskId === task.id)!;
        if (!conflicting)
          insertActivity({ ...guidance, id: 'sibling-guidance', taskId: siblingId });
        if (
          conflicting ||
          variant === 'mislinked guidance duplicates sibling evidence' ||
          variant === 'duplicate sibling receipt cannot explain mislinked guidance'
        ) {
          const events = h.store.listCrewActivity.bind(h.store);
          vi.spyOn(h.store, 'listCrewActivity').mockImplementation((id) =>
            events(id).map((event) =>
              event.id === guidance.id ? { ...event, taskId: siblingId } : event,
            ),
          );
        }
      }
      expect(h.store.getCrewRun(tenantId, run.id)?.state).toBe('paused');
      if (custom) h.store.deleteRoleDefinition(tenantId, 'old_reviewer');
      if (variant === 'orphan resolution only' || variant === 'mislinked resolution') {
        h.store.putCrewRecord({
          tenantId,
          crewRunId: run.id,
          kind: 'review_recovery_resolution',
          key: 'unmatched-resolution',
          payload: {
            action: 'escalate',
            reviewId: variant === 'orphan resolution only' ? 'missing-review' : review.id,
            taskId: variant === 'orphan resolution only' ? task.id : `${run.id}:wrong-task`,
          },
          result: {},
        });
      }
      if (variant === 'orphan older recovery' || variant === 'orphan resolved recovery') {
        h.store.putCrewRecord({
          tenantId,
          crewRunId: run.id,
          kind: 'review_recovery',
          key: 'fictional-review',
          payload: {
            taskId: task.id,
            attempt: 9,
            reviewer: worker.actorId,
            feedback: 'retained contradiction',
          },
          result: {},
        });
        if (variant === 'orphan resolved recovery')
          h.store.putCrewRecord({
            tenantId,
            crewRunId: run.id,
            kind: 'review_recovery_resolution',
            key: 'fictional-resolution',
            payload: { reviewId: 'fictional-review', taskId: task.id, action: 'escalate' },
            result: {},
          });
      }
      const records = h.store.listCrewRecords.bind(h.store);
      if (
        belowCap ||
        variant === 'legacy null escalation claimant' ||
        variant === 'different valid worker in current escalation'
      ) {
        if (belowCap) {
          const historicalReview = h.store
            .listReviewsForTask(task.id)
            .find((row) => row.attempt === 0)!;
          const current = records(tenantId, run.id).find(
            (row) => row.kind === 'review_recovery_resolution' && row.key === 'escalate',
          )!;
          const historicalTask = { ...h.store.getTask(tenantId, task.id)!, attempt: 1 };
          insert({
            tenantId,
            crewRunId: run.id,
            kind: 'review_recovery',
            key: historicalReview.id,
            payload: {
              taskId: task.id,
              attempt: 1,
              reviewer: reviewer.actorId,
              feedback: historicalReview.feedback,
              noticeNonce: 'fixture',
            },
            result: {},
          });
          insert({
            ...current,
            key: 'below-cap',
            payload: {
              ...current.payload,
              key: 'below-cap',
              reviewId: historicalReview.id,
              guidance: 'incompatible synthetic recovery',
            },
            result: { task: historicalTask },
          });
        } else {
          if (variant === 'different valid worker in current escalation')
            h.store.insertCrewMember({
              ...h.store.getCrewMember(tenantId, worker.actorId)!,
              id: 'another-worker',
              state: 'finished',
              bbThreadId: null,
            });
          vi.spyOn(h.store, 'listCrewRecords').mockImplementation((tenant, id) =>
            records(tenant, id).map((row) =>
              row.kind === 'review_recovery_resolution' && row.key === 'escalate'
                ? {
                    ...row,
                    result: {
                      task: {
                        ...(row.result.task as object),
                        claimedBy:
                          variant === 'legacy null escalation claimant' ? null : 'another-worker',
                      },
                    },
                  }
                : row,
            ),
          );
        }
      }
      if (
        variant.startsWith('contradictory resolution') ||
        variant === 'resolution actor disagrees with guidance' ||
        variant === 'escalation claimant disagrees with the current worker' ||
        variant === 'retry receipt contradicting current parked attempt'
      ) {
        if (variant === 'resolution actor disagrees with guidance')
          h.store.insertCrewMember({
            ...h.store.getCrewMember(tenantId, h.member(run.id, 'planner').actorId)!,
            id: 'alternate-planner',
            state: 'finished',
            bbThreadId: null,
          });
        vi.spyOn(h.store, 'listCrewRecords').mockImplementation((tenant, id) =>
          records(tenant, id).map((row) => {
            if (row.kind !== 'review_recovery_resolution' || row.key !== 'escalate') return row;
            const resultTask = row.result.task as ReturnType<typeof h.store.getTask>;
            switch (variant) {
              case 'contradictory resolution key':
                return { ...row, payload: { ...row.payload, key: 'not-the-ledger-key' } };
              case 'contradictory resolution action':
                return { ...row, payload: { ...row.payload, action: 'retry' } };
              case 'contradictory resolution attempt':
                return { ...row, result: { task: { ...resultTask, attempt: 99 } } };
              case 'contradictory resolution state':
                return { ...row, result: { task: { ...resultTask, state: 'ready' } } };
              case 'contradictory resolution run':
                return { ...row, result: { task: { ...resultTask, crewRunId: 'unrelated-run' } } };
              case 'resolution actor disagrees with guidance':
                return { ...row, payload: { ...row.payload, planner: 'alternate-planner' } };
              case 'contradictory resolution planner':
                return { ...row, payload: { ...row.payload, planner: worker.actorId } };
              case 'contradictory resolution claimant':
                return { ...row, result: { task: { ...resultTask, claimedBy: reviewer.actorId } } };
              case 'escalation claimant disagrees with the current worker':
                return {
                  ...row,
                  result: {
                    task: { ...resultTask, claimedBy: h.member(run.id, 'planner').actorId },
                  },
                };
              case 'retry receipt contradicting current parked attempt':
                return {
                  ...row,
                  payload: { ...row.payload, action: 'retry' },
                  result: {
                    task: {
                      ...resultTask,
                      attempt: task.attempt + 2,
                      state: 'ready',
                      claimedBy: null,
                    },
                  },
                };
              default:
                return row;
            }
          }),
        );
      }
      if (
        variant === 'self-review in an older escalation snapshot' ||
        variant === 'nonworker claimant in an older escalation snapshot'
      ) {
        const earlierActor =
          variant === 'nonworker claimant in an older escalation snapshot'
            ? h.member(run.id, 'planner').actorId
            : h.store
                .listCrewActivity(run.id)
                .find(
                  (event) =>
                    event.kind === 'review' && event.detail === 'earlier independent review',
                )!.actorId;
        vi.spyOn(h.store, 'listCrewRecords').mockImplementation((tenant, id) =>
          records(tenant, id).map((row) =>
            row.kind === 'review_recovery_resolution' && row.key === 'earlier-escalation'
              ? {
                  ...row,
                  result: { task: { ...(row.result.task as object), claimedBy: earlierActor } },
                }
              : row,
          ),
        );
      }
      if (variant === 'resolution linked only by snapshot') {
        const genuine = records(tenantId, run.id).find(
          (row) => row.kind === 'review_recovery_resolution' && row.key === 'escalate',
        )!;
        h.store.putCrewRecord({
          ...genuine,
          key: 'result-only',
          payload: {
            ...genuine.payload,
            reviewId: 'unrelated-review',
            taskId: `${run.id}:unrelated`,
          },
        });
      }
      if (variant === 'mislinked older recovery' || variant === 'mismatching older identity') {
        if (variant === 'mismatching older identity')
          h.store.insertCrewMember({
            ...h.store.getCrewMember(tenantId, reviewer.actorId)!,
            id: otherReviewer,
            bbThreadId: null,
            state: 'finished',
          });
        vi.spyOn(h.store, 'listCrewRecords').mockImplementation((tenant, id) =>
          records(tenant, id).map((row) =>
            row.kind === 'review_recovery' && row.payload.attempt === 1
              ? {
                  ...row,
                  payload: {
                    ...row.payload,
                    ...(variant === 'mislinked older recovery'
                      ? { taskId: `${run.id}:unrelated`, attempt: 7 }
                      : { reviewer: otherReviewer }),
                  },
                }
              : row,
          ),
        );
      }
      const before = snapshot(h.store, run.id);
      const spawnCount = h.spawner.requests.length;
      const wakeCount = h.waker.wake.mock.calls.length;
      const approval = {
        projectId,
        threadId,
        runId: run.id,
        taskKey: 'work',
        attempt: task.attempt + 1,
        reason: 'fixture scope',
      };
      if (
        variant === 'valid' ||
        custom ||
        variant === 'corroborated older recovery' ||
        variant === 'absent legacy identity' ||
        variant === 'prerequisite has a valid SHIP' ||
        (retry && !unresolved) ||
        variant === 'unrelated review with same display label' ||
        variant === 'anonymous same-label sibling has independent recovery' ||
        variant === 'anonymous same-label sibling has matching distinct guidance' ||
        variant === 'corroborated sibling escalation guidance' ||
        variant === 'legacy null escalation claimant'
      ) {
        expect(h.crew.continueEmbeddedApproval(approval)).toBe('recorded');
        await h.afterRestart((successor, store) => {
          const committed = snapshot(store, run.id);
          expect(successor.continueEmbeddedApproval(approval)).toBe('alreadyConsumed');
          expect(() =>
            successor.continueEmbeddedApproval({ ...approval, reason: 'different' }),
          ).toThrow();
          expect(snapshot(store, run.id)).toEqual(committed);
          expect(committed.events.filter((e) => e.kind === 'task_reopened')).toHaveLength(
            historical && !retry ? 2 : 1,
          );
        });
      } else {
        expect(() => h.crew.continueEmbeddedApproval(approval)).toThrow(
          unresolved
            ? 'Run or task is not eligible for approval'
            : variant.endsWith('names another run')
              ? 'Retained review does not belong to the approved run and task'
              : 'No qualifying independent review',
        );
        await Promise.resolve();
        expect(snapshot(h.store, run.id)).toEqual(before);
        expect(h.spawner.requests).toHaveLength(spawnCount);
        expect(h.waker.wake).toHaveBeenCalledTimes(wakeCount);
      }
    } finally {
      await h.close();
    }
  });
});

describe.each(['sqlite', 'memory'])('%s approval proof', (backend) => {
  it('approves the exact failure after service replacement even when it sorts before the earlier claim; replays once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-approval-'));
    const path = join(dir, 'store.db');
    let store = backend === 'sqlite' ? new SqliteStore(path) : new MemoryStore();
    const spawner = new FakeSpawner();
    const boot = () =>
      buildServices(
        { ...loadConfig({}), embeddedAdmission: true },
        store,
        new FakeClock(),
        spawner,
        undefined,
        undefined,
        new FakeProjectResolver(),
      ).crew;
    let crew = boot();
    try {
      const r = await crew.start(op, {
        brief: 'synthetic',
        workingContext: { repoPath: dir, isolation: 'shared', bbProject: projectId },
      });
      const caller = (role: string) => ({
        tenantId,
        actorId: store.listCrewMembers(r.id).find((m) => m.role === role)!.id,
      });
      await crew.submitPlan(caller('planner'), r.id, [{ id: 'work', description: 'fixture' }]);
      const task = crew.claimTask(caller('worker'), r.id)!;
      await crew.stopReviewRecoveryLoop();
      if (store instanceof SqliteStore) {
        store.close();
        store = new SqliteStore(path);
      }
      crew = boot();
      // The new monotonic ULID generator sees a smaller wall clock.
      vi.setSystemTime(new Date('2000-01-01T00:00:00.000Z'));
      try {
        await crew.reportOutcome(
          caller('worker'),
          r.id,
          task.id,
          'failed',
          undefined,
          'synthetic refusal',
          0,
        );
      } finally {
        vi.useRealTimers();
      }
      const failure = store.listCrewActivity(r.id).find((x) => x.kind === 'task_failed')!;
      const event = failure.id;
      expect(
        failure.id < store.listCrewActivity(r.id).find((x) => x.kind === 'task_claimed')!.id,
      ).toBe(true);
      const command = {
        projectId,
        threadId,
        runId: r.id,
        taskKey: 'work',
        attempt: 0,
        failureId: event,
        reason: 'approved synthetic scope',
      };
      const revision = store.getCrewRevision(tenantId, r.id);
      expect(() =>
        crew.continueEmbeddedApproval({ ...command, failureId: '1'.repeat(26) }),
      ).toThrow();
      expect(store.getCrewRevision(tenantId, r.id)).toBe(revision);
      const before = store.listCrewActivity(r.id);
      const append = store.insertCrewActivity.bind(store);
      const failAudit = vi.spyOn(store, 'insertCrewActivity').mockImplementation((e) => {
        if (e.kind === 'task_reopened') throw new Error('synthetic audit failure');
        append(e);
      });
      expect(() => crew.continueEmbeddedApproval(command)).toThrow('synthetic audit failure');
      failAudit.mockRestore();
      expect(store.getCrewRevision(tenantId, r.id)).toBe(revision);
      expect(store.listCrewActivity(r.id)).toEqual(before);
      expect(store.getTaskFailureProof(tenantId, task.id)).toBe(event);
      expect(crew.continueEmbeddedApproval(command)).toBe('recorded');
      expect(store.getTask(tenantId, task.id)).toMatchObject({
        state: 'ready',
        attempt: 0,
        claimedBy: null,
      });
      expect(store.getCrewRun(tenantId, r.id)?.state).toBe('executing');
      expect(crew.continueEmbeddedApproval(command)).toBe('alreadyConsumed');
      expect(() =>
        crew.continueEmbeddedApproval({ ...command, reason: 'different scope' }),
      ).toThrow();
      expect(
        store.listCrewActivity(r.id).filter((x) => (x.kind as string) === 'task_reopened'),
      ).toHaveLength(1);
    } finally {
      await crew.stopReviewRecoveryLoop();
      if (store instanceof SqliteStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
