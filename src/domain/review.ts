import type { TaskState } from './taskgraph';

export type ReviewDecision = 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';

export interface ReviewOutcome {
  state: TaskState;
  attempt: number;
}

/**
 * Apply a review decision to a completed task attempt (FR-022, SC-003).
 * SHIP → terminal `completed`. NEEDS_WORK/MAJOR_RETHINK → re-queue (`ready`) with
 * an incremented attempt, until `reviewIterationCap` rework rounds are exhausted,
 * after which the task is parked as `needs_human` (bounded — never loops forever).
 */
export function applyReview(
  decision: ReviewDecision,
  attempt: number,
  reviewIterationCap: number,
): ReviewOutcome {
  if (decision === 'SHIP') return { state: 'completed', attempt };
  const nextAttempt = attempt + 1;
  if (nextAttempt >= reviewIterationCap) return { state: 'needs_human', attempt: nextAttempt };
  return { state: 'ready', attempt: nextAttempt };
}
