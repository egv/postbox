import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SessionPolicy, verifyCharterPin } from '../src/adapters/session-policy';
import { FakeClock } from '../src/domain/clock';

const first = { runId: 'run-1', taskId: 'T1', attempt: 0 };
const rework = { ...first, attempt: 1 };

describe('asymmetric runner sessions', () => {
  it('defaults to fresh reviews, bounded reviewer fan-out and a 45-second rework window', () => {
    expect(new SessionPolicy().config).toMatchObject({
      reviewerLifecycle: 'per_attempt',
      reworkAffinitySeconds: 45,
      maxParallelReviewers: 1,
    });
    expect(
      new SessionPolicy({ maxParallelWorkers: 8, reworkAffinitySeconds: 720 }).config,
    ).toMatchObject({ reworkAffinitySeconds: 600, maxParallelReviewers: 2 });
    expect(
      new SessionPolicy({ reviewerLifecycle: 'pooled', reworkAffinitySeconds: -3 }).config,
    ).toMatchObject({ reviewerLifecycle: 'pooled', reworkAffinitySeconds: 0 });
  });

  it('holds rework for the previous available worker and only resumes its matching provider session', () => {
    const clock = new FakeClock();
    const policy = new SessionPolicy({}, clock);
    policy.rememberWorkerSession(first, 'alice', 'claude-code', 'alice-session');
    const affinity = policy.recordRework(rework, 'alice');
    expect(affinity).toEqual({
      preferredActorId: 'alice',
      affinityUntil: '2026-01-01T00:00:45.000Z',
    });
    const alice = { state: 'online', busy: false } as const;
    expect(policy.canClaim(rework, 'bob', alice)).toBe(false);
    expect(policy.canClaim(rework, 'alice', alice)).toBe(true);
    expect(policy.canClaim({ ...rework, taskId: 'T2' }, 'bob', alice)).toBe(true);
    expect(policy.workerSession(rework, 'alice', 'claude-code')).toEqual({
      policy: 'sticky_rework',
      resumeSessionId: 'alice-session',
    });
    for (const session of [
      policy.workerSession(first, 'alice', 'claude-code'),
      policy.workerSession(rework, 'bob', 'claude-code'),
      policy.workerSession(rework, 'alice', 'codex'),
      policy.workerSession({ ...rework, runId: 'run-2' }, 'alice', 'claude-code'),
      policy.workerSession({ ...rework, attempt: 2 }, 'alice', 'claude-code'),
    ])
      expect(session).toEqual({ policy: 'sticky_rework' });
    clock.advanceMs(45_000);
    expect(policy.canClaim(rework, 'bob', alice)).toBe(true);
    expect(policy.workerSession(rework, 'alice', 'claude-code').resumeSessionId).toBeUndefined();
  });

  it.each([
    { state: 'offline', busy: false },
    { state: 'dead', busy: false },
    { state: 'active', busy: true },
  ] as const)('clears affinity immediately for an unavailable worker %j', (worker) => {
    const policy = new SessionPolicy();
    policy.recordRework(rework, 'alice');
    expect(policy.canClaim(rework, 'bob', worker)).toBe(true);
    expect(policy.canClaim(rework, 'bob', { state: 'online', busy: false })).toBe(true);
  });

  it('binds fresh review and QA sessions to exact targets, enforces capacity, and finishes on commit', () => {
    const policy = new SessionPolicy({ maxParallelWorkers: 2 });
    const review = policy.beginReview(first, 'reviewer');
    const qa = policy.beginReview(first, 'qa');
    expect(review).toMatchObject({ ...first, state: 'active', policy: 'fresh_per_attempt' });
    expect(review.id).not.toBe(qa.id);
    expect(() => policy.beginReview(rework, 'reviewer')).toThrow(
      expect.objectContaining({ code: 'CAPACITY_EXCEEDED' }),
    );
    expect(() => policy.finishReview(review.id, rework)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    expect(() => policy.assertReviewTarget(review.id, { ...first, runId: 'run-2' })).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    expect(policy.finishReview(review.id, first)).toMatchObject({ state: 'finished' });
    const next = policy.beginReview(rework, 'reviewer');
    expect(next.id).not.toBe(review.id);
    expect(next).not.toHaveProperty('resumeSessionId');
    expect(() => policy.assertReviewTarget(review.id, first)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
  });

  it('retains byte-for-byte Charter snapshot integrity', () => {
    const charter = 'Run the test suite π\n';
    const pin = createHash('sha256').update(charter).digest('hex');
    expect(verifyCharterPin(pin, charter)).toBe(charter);
    expect(verifyCharterPin(null, charter)).toBe(charter);
    expect(() => verifyCharterPin(pin, charter.trim())).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => verifyCharterPin(pin, undefined)).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
  });
});
