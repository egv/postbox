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
    expect(applyReview('MAJOR_RETHINK', 2, cap)).toEqual({ state: 'needs_human', attempt: 3 });
  });
});
