import type { QuotaWindowState } from './wave1-types';

export interface RoleModelCandidate {
  provider?: string;
  model?: string | null;
  reasoningLevel?: string;
}

export interface ModelSelectionDecision {
  selected: RoleModelCandidate | null;
  isFallback: boolean;
  /** Position in the candidate list, or -1 if no candidate can run. */
  fallbackIndex: number;
  reason:
    'primary' | 'primary_quota_hibernating' | 'all_candidates_exhausted' | 'provider_unavailable';
  earliestResetAt: string | null;
}

/** Uncertain turn outcomes leave the current model in place. */
export function isDeterministicQuotaFailure(diagnostic: {
  kind: string;
  quota?: QuotaWindowState;
}): diagnostic is { kind: 'quota'; quota: QuotaWindowState & { state: 'paused_limit' } } {
  return diagnostic.kind === 'quota' && diagnostic.quota?.state === 'paused_limit';
}

/** Provider-wide quota pauses apply to every model on that provider. A
 * providerless fallback uses the primary's provider. If the primary is
 * providerless too, it must be resolved by the caller or the sole local driver.
 */
export function selectModelCandidate(
  candidates: readonly RoleModelCandidate[],
  quotaStates: readonly QuotaWindowState[],
  availableProviders: Iterable<string>,
  now: Date | number,
): ModelSelectionDecision {
  const unavailable: ModelSelectionDecision = {
    selected: null,
    isFallback: false,
    fallbackIndex: -1,
    reason: 'provider_unavailable',
    earliestResetAt: null,
  };
  const primary = candidates[0];
  if (!primary) return unavailable;
  const available = new Set(availableProviders);
  const primaryProvider =
    primary.provider ?? (available.size === 1 ? available.values().next().value : undefined);
  if (primaryProvider === undefined) return unavailable;

  const nowMs = typeof now === 'number' ? now : now.getTime();
  const pauses = new Map<string, { resetsAt: string; resetMs: number }>();
  for (const { provider, state, resetsAt } of quotaStates) {
    if (state !== 'paused_limit' || resetsAt === null) continue;
    const resetMs = Date.parse(resetsAt);
    if (resetMs > nowMs && resetMs > (pauses.get(provider)?.resetMs ?? -Infinity)) {
      pauses.set(provider, { resetsAt, resetMs });
    }
  }
  const primaryPause = pauses.get(primaryProvider);
  if (!primaryPause && !available.has(primaryProvider)) return unavailable;

  let earliestPause: typeof primaryPause;
  for (const [index, candidate] of candidates.entries()) {
    const provider = candidate.provider ?? primaryProvider;
    if (!available.has(provider)) continue;
    const pause = pauses.get(provider);
    if (pause) {
      if (!earliestPause || pause.resetMs < earliestPause.resetMs) earliestPause = pause;
      continue;
    }
    return {
      selected: candidate,
      isFallback: index > 0,
      fallbackIndex: index,
      reason: index === 0 ? 'primary' : 'primary_quota_hibernating',
      earliestResetAt: earliestPause?.resetsAt ?? primaryPause?.resetsAt ?? null,
    };
  }
  if (!earliestPause) return unavailable;
  return {
    selected: null,
    isFallback: false,
    fallbackIndex: -1,
    reason: 'all_candidates_exhausted',
    earliestResetAt: earliestPause.resetsAt,
  };
}
