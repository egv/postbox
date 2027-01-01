import type { EffectiveVerificationPolicy, SharedBlocker, SharedOutcomeInput } from './shared';
import { workerFailure } from './worker-failure';

export interface SharedWorkerRetryInput {
  readonly outcome: SharedOutcomeInput['outcome'];
  readonly note?: unknown;
  readonly attempt: number;
  readonly reviewIterationCap: number;
  readonly blocker?: SharedBlocker;
  readonly effectiveVerificationPolicy?: EffectiveVerificationPolicy;
  /** Whether this outcome is handled by a matching C3 waiting candidate. */
  readonly hasWaitingCandidate: boolean;
}

const retryableCauses = new Set([
  'tests failed',
  'typecheck failed',
  'lint failed',
  'command timed out',
  'Provider reported incomplete work',
]);

/** Decide eligibility for one ordinary worker retry without changing coordinator state. */
export function shouldRetrySharedWorkerFailure(input: SharedWorkerRetryInput): boolean {
  if (
    input.outcome !== 'failed' ||
    input.attempt !== 0 ||
    !(input.attempt + 1 < input.reviewIterationCap) ||
    input.blocker !== undefined ||
    input.effectiveVerificationPolicy !== undefined ||
    input.hasWaitingCandidate
  ) {
    return false;
  }

  return workerFailure(input.note)
    .split('; ')
    .every((cause) => retryableCauses.has(cause));
}
