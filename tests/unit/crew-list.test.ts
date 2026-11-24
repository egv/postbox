import { describe, expect, it } from 'vitest';
import { groupRuns } from '../../bb-plugin-postbox/lib/crew-list';

type Run = { id: string; state: string; createdAt: string };
const runs: Run[] = [
  { id: 'finished', state: 'done', createdAt: '2026-01-04' },
  { id: 'paused', state: 'paused', createdAt: '2026-01-03' },
  { id: 'active', state: 'executing', createdAt: '2026-01-02' },
  { id: 'unknown', state: 'future-state', createdAt: '2026-01-01' },
];

describe('crew list', () => {
  it('shows active and unknown states by default while leaving paused and finished recoverable', () => {
    expect(groupRuns(runs, false).map((g) => [g.title, g.runs.map((r) => r.id)])).toEqual([
      ['Active', ['active', 'unknown']],
    ]);
    expect(runs.map((r) => r.id)).toEqual(['finished', 'paused', 'active', 'unknown']);
  });
  it('shows paused and finished runs when the user opens history', () => {
    expect(groupRuns(runs, true).map((g) => [g.title, g.runs.map((r) => r.id)])).toEqual([
      ['Active', ['active', 'unknown']],
      ['Paused', ['paused']],
      ['Finished', ['finished']],
    ]);
  });
  it('returns no active group when there are only inactive runs', () => {
    expect(groupRuns(runs.slice(0, 2), false)).toEqual([]);
  });
});
