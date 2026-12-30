import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  SharedAssignmentRecord,
  SharedOutcomeRecord,
  SharedRunRecord,
} from '../../src/domain/shared';
import type { TaskAttemptGitRecord } from '../../src/domain/wave1-types';
import { isReviewedReworkBase, selectReworkBase } from '../../src/services/rework-base-authority';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store, StoredPublication } from '../../src/store/store';

const tenant = 'tenant';
const runId = 'run';
const taskId = 'task';
const at = '2026-12-29T00:00:00.000Z';
const sourceDigest = 'a'.repeat(64);
const evidenceDigest = 'b'.repeat(64);
const reviewedSha = 'c'.repeat(40);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function producer(attempt: number): SharedAssignmentRecord {
  return {
    assignmentId: `work-${attempt}`,
    kind: 'work',
    runId,
    scopeId: 'scope',
    taskId,
    attempt,
    credentialId: 'credential',
    userId: 'user',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: 'session',
    generation: 1,
    memberId: 'member',
    workspaceId: 'workspace',
    tokenHash: 'd'.repeat(64),
    processInstanceId: 'process',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: at,
    renewBy: at,
    noProgressDeadlineAt: at,
    continuousDeadlineAt: at,
    state: 'completed',
    requiredChecks: ['test'],
    sourceDigest,
    createdAt: at,
    updatedAt: at,
    invitationMessageId: 'invitation',
  };
}
function completed(attempt: number): SharedOutcomeRecord {
  return {
    taskId,
    attempt,
    assignmentId: `work-${attempt}`,
    outcome: 'completed',
    sourceDigest,
    evidenceDigest,
    checks: [{ name: 'test', status: 'pass', evidenceDigest }],
    checksDigest: 'e'.repeat(64),
    completedAt: at,
    artifacts: [
      {
        kind: 'source',
        uri: 'https://artifacts.example/source',
        digest: sourceDigest,
        shareWithTaskIds: [taskId],
      },
      {
        kind: 'evidence',
        uri: 'https://artifacts.example/evidence',
        digest: evidenceDigest,
        shareWithTaskIds: [taskId],
      },
    ],
  };
}
function git(attempt: number): TaskAttemptGitRecord {
  return {
    tenantId: tenant,
    crewRunId: runId,
    taskId,
    attempt,
    baseSha: 'f'.repeat(40),
    reviewedSha,
    integratedSha: null,
    rescueRef: null,
    updatedAt: at,
  };
}
function fixture(kind: 'memory' | 'sqlite') {
  let store: Store;
  if (kind === 'memory') {
    store = new MemoryStore();
    cleanup.push(() => store.close());
  } else {
    const root = mkdtempSync(join(tmpdir(), 'rework-base-authority-'));
    store = new SqliteStore(join(root, 'test.sqlite'));
    cleanup.push(() => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    });
  }
  const metadata: SharedRunRecord = {
    tenantId: tenant,
    runId,
    scopeId: 'scope',
    parentIssueId: 'issue',
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
  };
  function seed(attempt: number, patch: Partial<TaskAttemptGitRecord> = {}, recordSource = true) {
    const outcome = completed(attempt);
    const assignment = producer(attempt);
    metadata.coordination!.outcomes.push(outcome);
    metadata.coordination!.assignments.push(assignment);
    store.upsertTaskAttemptGit({ ...git(attempt), ...patch });
    if (recordSource) {
      store.putAttemptSource(tenant, runId, taskId, attempt, {
        assignmentId: assignment.assignmentId,
        sourceDigest,
      });
    }
    store.putSharedRun(metadata);
    return { outcome, assignment };
  }
  function publish(attempt: number): StoredPublication {
    const reviewer: SharedAssignmentRecord = {
      ...producer(attempt),
      kind: 'review',
      assignmentId: `review-${attempt}`,
      checksDigest: completed(attempt).checksDigest,
    };
    metadata.coordination!.assignments.push(reviewer);
    const publication: StoredPublication = {
      scopeId: metadata.scopeId,
      runId,
      taskId,
      attempt,
      assignmentId: reviewer.assignmentId,
      sourceDigest,
      baseSha: git(attempt).baseSha,
      reviewedSha,
      integratedSha: null,
      state: 'retired',
      updatedAt: at,
    };
    store.putPublication(tenant, publication);
    return publication;
  }
  const select = (attempt = 4) => {
    store.putSharedRun(metadata);
    return selectReworkBase(store, tenant, runId, taskId, attempt);
  };
  return { store, metadata, seed, publish, select };
}

for (const kind of ['memory', 'sqlite'] as const) {
  describe(`reviewed source authority (${kind})`, () => {
    it('selects a matching source across two empty intervening attempts', () => {
      const f = fixture(kind);
      f.seed(0);
      expect(f.select(3)).toMatchObject({
        git: { attempt: 0, reviewedSha },
        outcome: { attempt: 0, sourceDigest },
      });
    });
    it('selects the greatest eligible attempt independent of insertion order', () => {
      const f = fixture(kind);
      f.seed(2);
      f.seed(0);
      expect(f.select()).toMatchObject({ git: { attempt: 2 } });
    });
    it('ignores current and future sources', () => {
      const f = fixture(kind);
      f.seed(4);
      f.seed(5);
      expect(f.select()).toBeUndefined();
    });
    it('requires an outcome with both source and check evidence', () => {
      const f = fixture(kind);
      const { outcome } = f.seed(0);
      outcome.artifacts = outcome.artifacts.filter(({ kind }) => kind !== 'evidence');
      expect(f.select()).toBeUndefined();
    });
    it('ignores unrelated tenant, run, and task Git records', () => {
      const f = fixture(kind);
      f.seed(0, { tenantId: 'unrelated-tenant' });
      f.seed(1, { crewRunId: 'unrelated-run' });
      f.seed(2, { taskId: 'unrelated-task' });
      expect(f.select()).toBeUndefined();
    });
    it('requires matching producer run and attempt', () => {
      const f = fixture(kind);
      const { assignment } = f.seed(0);
      assignment.runId = 'unrelated-run';
      expect(f.select()).toBeUndefined();
      assignment.runId = runId;
      assignment.attempt = 1;
      expect(f.select()).toBeUndefined();
    });
    it('requires source and check evidence digests to match their shared artifacts', () => {
      const f = fixture(kind);
      const { outcome } = f.seed(0);
      outcome.artifacts[0]!.digest = '0'.repeat(64);
      expect(f.select()).toBeUndefined();
      outcome.artifacts[0]!.digest = sourceDigest;
      outcome.checks[0]!.evidenceDigest = '1'.repeat(64);
      expect(f.select()).toBeUndefined();
    });
    it('skips an incomplete newer source and preserves the earlier matching source', () => {
      const f = fixture(kind);
      f.seed(0);
      f.seed(2).outcome.artifacts = [];
      expect(f.select()).toMatchObject({ git: { attempt: 0 } });
    });
    it('does not rescue a conflicting producer binding with a matching publication', () => {
      const f = fixture(kind);
      f.seed(0);
      f.seed(2);
      const publication = f.publish(2);
      expect(isReviewedReworkBase(f.metadata, git(2), taskId, 4, { publication })).toBe(true);
      f.store.putAttemptSource(tenant, runId, taskId, 2, {
        assignmentId: 'conflicting-producer',
        sourceDigest,
      });
      const source = f.store.getAttemptSource(tenant, runId, taskId, 2)!;
      expect(isReviewedReworkBase(f.metadata, git(2), taskId, 4, { source, publication })).toBe(
        false,
      );
      expect(f.select()).toMatchObject({ git: { attempt: 0 } });
    });
    it.each(['assignmentId', 'sourceDigest', 'reviewedSha'] as const)(
      'rejects a selected source when its immutable binding %s drifts',
      (field) => {
        const f = fixture(kind);
        f.seed(0);
        const selected = f.select()!;
        expect(isReviewedReworkBase(f.metadata, selected.git, taskId, 4, selected.binding)).toBe(
          true,
        );
        const binding = structuredClone(selected.binding);
        binding.source![field] =
          field === 'assignmentId'
            ? 'unrelated-producer'
            : '0'.repeat(field === 'reviewedSha' ? 40 : 64);
        expect(isReviewedReworkBase(f.metadata, selected.git, taskId, 4, binding)).toBe(false);
        expect(isReviewedReworkBase(f.metadata, selected.git, taskId, 4, undefined)).toBe(false);
      },
    );
    it.each(['baseSha', 'reviewedSha'] as const)(
      'rejects a selected publication when its immutable %s binding drifts',
      (field) => {
        const f = fixture(kind);
        f.seed(0, {}, false);
        f.publish(0);
        const selected = f.select()!;
        expect(selected.binding).toHaveProperty('publication');
        expect(isReviewedReworkBase(f.metadata, selected.git, taskId, 4, selected.binding)).toBe(
          true,
        );
        const binding = structuredClone(selected.binding);
        binding.publication![field] = '0'.repeat(40);
        expect(isReviewedReworkBase(f.metadata, selected.git, taskId, 4, binding)).toBe(false);
      },
    );
    it('returns no prior source when none was recorded', () => {
      const f = fixture(kind);
      expect(f.select()).toBeUndefined();
    });
  });
}
