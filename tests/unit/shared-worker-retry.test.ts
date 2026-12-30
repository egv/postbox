import { describe, expect, it } from 'vitest';
import { sharedWorkerFailureTransition } from '../../src/domain/shared-worker-retry';

describe('shared worker failure retry policy', () => {
  const transition = (note: string, attempt = 0, reviewIterationCap = 3) =>
    sharedWorkerFailureTransition({ note, attempt, reviewIterationCap });

  it.each([
    'tests failed',
    'Provider reported incomplete work',
    'typecheck failed',
    'lint failed',
    'isolated verification failed',
    'worker produced no edits',
    'command timed out',
    'the provider returned an unknown failure',
  ])('allows one retry for an initial recoverable failure: %s', (note) => {
    expect(transition(note)).toEqual({ kind: 'retry', attempt: 1 });
  });

  it.each([
    'Git index write denied',
    'sandbox restricted the command',
    'missing or mismatched dependencies',
    'runner commit failed',
    'rescue restore failed',
    'permission denied',
    'tests failed: listen EPERM',
  ])('requires operator attention for a non-retriable failure: %s', (note) => {
    expect(transition(note)).toMatchObject({
      kind: 'needs_human',
      attempt: 0,
      reason: expect.stringMatching(/operator attention/i),
    });
  });

  it.each([2, 3, 10])('allows attempt 1 below reviewIterationCap %i', (cap) => {
    expect(transition('tests failed', 0, cap)).toEqual({ kind: 'retry', attempt: 1 });
  });

  it('does not exceed the task review cap to create its first retry', () => {
    expect(transition('tests failed', 0, 1)).toMatchObject({
      kind: 'needs_human',
      attempt: 0,
      reason: expect.stringMatching(/reviewIterationCap.*operator attention/i),
    });
  });

  it.each([1, 2, 3, 10])('never retries a failed later attempt %i', (attempt) => {
    expect(transition('Provider reported incomplete work', attempt, 10)).toMatchObject({
      kind: 'needs_human',
      attempt,
      reason: expect.stringMatching(/exhausted.*operator attention/i),
    });
  });

  it.each([
    'in_scope_prerequisite',
    'owner_decision',
    'authority_decision',
    'execution_failure',
  ] as const)('preserves explicit %s handling before automatic retry', (classification) => {
    expect(
      sharedWorkerFailureTransition({
        note: 'tests failed',
        attempt: 0,
        reviewIterationCap: 3,
        blocker: {
          classification,
          reason: 'Existing authorized structured blocker',
          affectedTaskIds: ['task-1'],
          evidenceDigest: 'a'.repeat(64),
        },
      }),
    ).toEqual({
      kind: 'structured_blocker',
      attempt: 0,
      reason: 'Operator attention required: structured worker blocker',
    });
  });

  it('projects only bounded failure labels into operator attention reasons', () => {
    const result = transition('rescue restore failed at /secret/path with token=secret');
    expect(result).toMatchObject({
      kind: 'needs_human',
      reason: expect.stringContaining('rescue restore failed'),
    });
    if (result.kind !== 'needs_human') throw new Error('expected operator attention');
    expect(result.reason).not.toContain('/secret/path');
    expect(result.reason).not.toContain('token=secret');
  });
});
