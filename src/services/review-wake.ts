import type { CrewMember, CrewRun } from '../domain/types';
import type { Store } from '../store/store';

// Initial wake, two retries, then a final grace period before notifying the owner.
// A reminder is not proof of delivery, progress, failure, or permission to replace a member.
const quietPeriods = [120_000, 300_000, 600_000];
const keyFor = (reviewId: string, memberId: string) => JSON.stringify([reviewId, memberId]);

/** Reserve before sending, inside the transaction that rechecked this pending review. */
export function reserveReviewWake(
  store: Store,
  run: CrewRun,
  reviewId: string,
  member: CrewMember,
  now: number,
  lastProgressAt: string | null,
): boolean {
  const key = keyFor(reviewId, member.id);
  const previous = store.input('reviewWake', run.tenantId, run.id, key)?.value;
  if (previous?.exhausted) return false;
  const slot = { kind: 'reviewWake' as const, tenantId: run.tenantId, runId: run.id, key };
  const attempts = previous?.attempts ?? 0;
  const progressAt = Math.max(
    previous?.progressAt ?? 0,
    lastProgressAt ? Math.min(now, Date.parse(lastProgressAt)) : 0,
  );
  if (previous) {
    const quiet = now - Math.max(previous.lastSent, progressAt);
    if (quiet < quietPeriods[attempts - 1]!) {
      // Keep observed progress across engine restarts without refreshing the retry budget.
      if (progressAt !== previous.progressAt)
        store.saveInput({ ...slot, value: { ...previous, progressAt } });
      return false;
    }
    if (attempts >= quietPeriods.length) {
      store.saveInput({ ...slot, value: { ...previous, progressAt, exhausted: true } });
      return false;
    }
  }
  store.saveInput({
    ...slot,
    value: { attempts: attempts + 1, lastSent: now, progressAt, exhausted: false },
  });
  return true;
}

export function reviewWakeExhausted(store: Store, run: CrewRun, reviewId: string, role: string) {
  const coordinators = store
    .listCrewMembers(run.id)
    .filter(
      (member) =>
        member.role === role && (member.state === 'active' || member.state === 'spawning'),
    );
  return (
    coordinators.length > 0 &&
    coordinators.every(
      (member) =>
        store.input('reviewWake', run.tenantId, run.id, keyFor(reviewId, member.id))?.value
          .exhausted,
    )
  );
}
