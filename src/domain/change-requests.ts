import type { CrewChangeRecord } from './types';

/** Request receipts are immutable. Later decisions and amendments determine their current state. */
export function effectiveChangeRequests(records: CrewChangeRecord[]): CrewChangeRecord[] {
  const decisions = new Map<string, CrewChangeRecord>();
  const applied = new Set<string>();
  for (const record of records) {
    const id = record.payload.requestId ?? record.payload.changeRequestId;
    if (typeof id !== 'string') continue;
    if (record.kind === 'decision') decisions.set(id, record);
    if (record.kind === 'amendment') applied.add(id);
  }
  return records
    .filter((r) => r.kind === 'request')
    .map((request) => {
      const decision = decisions.get(request.key);
      const shared = request.payload.shared === true;
      const field = shared ? 'state' : 'status';
      const authorized = shared ? 'approved' : 'authorize';
      const state = applied.has(request.key)
        ? 'applied'
        : decision
          ? decision.payload.decision === authorized
            ? shared
              ? 'approved'
              : 'pending'
            : 'declined'
          : request.result[field];
      return {
        ...request,
        result: {
          ...request.result,
          [field]: state,
          ...(decision ? { decision: decision.payload } : {}),
        },
      };
    });
}
