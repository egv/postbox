export type CrewListRun = { state: string; createdAt: string };
const finishedStates = new Set(['done', 'stopped', 'failed']);

/** Unknown states remain visible so a new active state cannot disappear silently. */
export function groupRuns<T extends CrewListRun>(
  runs: T[],
  showHistory: boolean,
): Array<{ title: string; runs: T[] }> {
  const newest = (a: T, b: T) => b.createdAt.localeCompare(a.createdAt);
  const active = runs.filter((run) => run.state !== 'paused' && !finishedStates.has(run.state)).sort(newest);
  const paused = showHistory ? runs.filter((run) => run.state === 'paused').sort(newest) : [];
  const finished = showHistory ? runs.filter((run) => finishedStates.has(run.state)).sort(newest) : [];
  return [
    { title: 'Active', runs: active },
    { title: 'Paused', runs: paused },
    { title: 'Finished', runs: finished },
  ].filter((group) => group.runs.length > 0);
}
