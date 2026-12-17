import type { RunLifecycleBucket } from '../../src/domain/wave1-types';

export type CrewListRun = {
  id?: string;
  state: string;
  createdAt: string;
  updatedAt?: string | null;
  ownerNeeded?: boolean;
  acknowledged?: boolean;
  acknowledgedAt?: string | null;
  summary?: Record<string, unknown> | null;
  inputSupervision?: { phase?: string; inputCounts?: { waitingOwner?: number } };
};

type RunAttention = { ownerNeeded: boolean; attentionTier: 'needs_owner' | 'needs_triage' };
type RunGroup<T> = { bucket: RunLifecycleBucket; title: string; runs: T[] };
type RunGroups<T> = RunGroup<T>[] & { historyCount: number };

const bucketTitles: Record<RunLifecycleBucket, string> = {
  needs_attention: 'Needs Attention',
  active: 'Active',
  recent_completed: 'Recently Finished',
  history: 'History',
};

function failureAcknowledged(run: CrewListRun): boolean {
  return (
    run.acknowledged === true ||
    Boolean(run.acknowledgedAt) ||
    run.summary?.acknowledged === true ||
    typeof run.summary?.acknowledgedAt === 'string'
  );
}

export function runAttention(run: CrewListRun): RunAttention | null {
  if (run.state === 'done' || run.state === 'stopped') return null;
  if (run.state === 'failed')
    return failureAcknowledged(run) ? null : { ownerNeeded: false, attentionTier: 'needs_triage' };
  const reason = run.summary?.reason;
  const summaryOwnerNeeded = run.summary?.ownerNeeded;
  // A legacy input count describes the inbox, not who must make a decision.
  const unknownInput =
    run.ownerNeeded === undefined &&
    ((run.inputSupervision?.inputCounts?.waitingOwner ?? 0) > 0 ||
      run.inputSupervision?.phase === 'planning_blocked');
  const ownerNeeded =
    run.ownerNeeded ??
    (typeof summaryOwnerNeeded === 'boolean' ? summaryOwnerNeeded : undefined) ??
    ((!unknownInput && reason === 'needs_decision') ||
      reason === 'owner_decision' ||
      reason === 'intake_gate');
  if (!ownerNeeded && run.state !== 'paused' && !unknownInput) return null;
  return { ownerNeeded, attentionTier: ownerNeeded ? 'needs_owner' : 'needs_triage' };
}

/** Keep the array shape used by the sidebar and expose the archive count when collapsed. */
export function groupRuns<T extends CrewListRun>(
  runs: readonly T[],
  showHistory: boolean,
  { nowMs = Date.now(), recentHours = 24 }: { nowMs?: number; recentHours?: number } = {},
): RunGroups<T> {
  const cutoff = nowMs - recentHours * 60 * 60 * 1000;
  const buckets: Record<RunLifecycleBucket, T[]> = {
    needs_attention: [],
    active: [],
    recent_completed: [],
    history: [],
  };
  for (const run of runs) {
    if (run.state === 'paused') buckets.needs_attention.push(run);
    else if (run.state === 'failed') {
      buckets[failureAcknowledged(run) ? 'history' : 'needs_attention'].push(run);
    } else if (run.state === 'done' || run.state === 'stopped') {
      const recent = Date.parse(run.updatedAt ?? run.createdAt) >= cutoff;
      buckets[recent ? 'recent_completed' : 'history'].push(run);
    } else buckets.active.push(run);
  }
  const newest = (a: T, b: T) =>
    (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt) ||
    (a.id ?? '').localeCompare(b.id ?? '');
  buckets.needs_attention.sort(
    (a, b) =>
      Number(runAttention(b)?.ownerNeeded) - Number(runAttention(a)?.ownerNeeded) || newest(a, b),
  );
  const groups: RunGroup<T>[] = [];
  for (const bucket of Object.keys(bucketTitles) as RunLifecycleBucket[]) {
    if (buckets[bucket].length === 0 || (bucket === 'history' && !showHistory)) continue;
    if (bucket !== 'needs_attention') buckets[bucket].sort(newest);
    groups.push({ bucket, title: bucketTitles[bucket], runs: buckets[bucket] });
  }
  return Object.assign(groups, { historyCount: buckets.history.length });
}
