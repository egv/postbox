import type { SharedBlocker } from './shared';
import { workerFailure } from './worker-failure';

const retryableCauses = new Set([
  'Provider reported incomplete work',
  'typecheck failed',
  'lint failed',
  'tests failed',
  'isolated verification failed',
  'worker produced no edits',
  'command timed out',
]);

export type SharedWorkerFailureTransition =
  | { kind: 'retry'; attempt: number }
  | { kind: 'needs_human' | 'structured_blocker'; attempt: number; reason: string };

/** A worker failure gets one automatic correction within the ordinary task attempt budget. */
export function sharedWorkerFailureTransition({
  attempt,
  reviewIterationCap,
  note,
  blocker,
}: {
  attempt: number;
  reviewIterationCap: number;
  note: string;
  blocker?: SharedBlocker;
}): SharedWorkerFailureTransition {
  // Structured requests retain their existing authorized prerequisite/operator handling.
  if (blocker) {
    return {
      kind: 'structured_blocker',
      attempt,
      reason: 'Operator attention required: structured worker blocker',
    };
  }
  const cause = workerFailure(note);
  let reason: string;
  if (!cause.split('; ').every((entry) => retryableCauses.has(entry))) {
    reason = `Worker failure is not automatically retriable: ${cause}`;
  } else if (attempt !== 0) {
    reason = `Worker retry exhausted after attempt ${attempt}: ${cause}`;
  } else if (attempt + 1 >= reviewIterationCap) {
    reason = `Worker retry would exceed reviewIterationCap ${reviewIterationCap}: ${cause}`;
  } else {
    return { kind: 'retry', attempt: attempt + 1 };
  }
  return { kind: 'needs_human', attempt, reason: `${reason}; operator attention required` };
}
