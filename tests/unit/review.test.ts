import { describe, it, expect } from 'vitest';
import { applyReview } from '../../src/domain/review';

describe('review loop (T040, SC-003)', () => {
  it('SHIP terminates as completed', () => {
    expect(applyReview('SHIP', 0, 3)).toEqual({ state: 'completed', attempt: 0 });
  });

  it('NEEDS_WORK re-queues until the cap, then needs_human (bounded)', () => {
    const cap = 3;
    // attempt 0 -> 1 ready, 1 -> 2 ready, 2 -> 3 needs_human
    expect(applyReview('NEEDS_WORK', 0, cap)).toEqual({ state: 'ready', attempt: 1 });
    expect(applyReview('NEEDS_WORK', 1, cap)).toEqual({ state: 'ready', attempt: 2 });
    expect(applyReview('NEEDS_WORK', 2, cap)).toEqual({ state: 'needs_human', attempt: 3 });
  });

  it.each([0, 1, 2, 3])('MAJOR_RETHINK parks attempt %i immediately', (attempt) => {
    expect(applyReview('MAJOR_RETHINK', attempt, 3)).toEqual({
      state: 'needs_human',
      attempt: attempt + 1,
    });
  });

  it('parks a failed final attempt even when the ordinary cap has not been reached', () => {
    expect(applyReview('NEEDS_WORK', 1, 3, { finalAttempt: true })).toEqual({
      state: 'needs_human',
      attempt: 2,
    });
    expect(applyReview('SHIP', 1, 3, { finalAttempt: true })).toEqual({
      state: 'completed',
      attempt: 1,
    });
  });
});
