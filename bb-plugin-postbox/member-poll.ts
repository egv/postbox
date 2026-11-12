/** One in-flight read at a time; stopped views never accept late responses. */
export function createPollController<T>(
  load: () => Promise<T>,
  accept: (value: T) => void,
  fail: () => void,
) {
  let stopped = false;
  let busy = false;
  return {
    async tick() {
      if (stopped || busy) return;
      busy = true;
      try {
        const value = await load();
        if (!stopped) accept(value);
      } catch {
        if (!stopped) fail();
      } finally {
        busy = false;
      }
    },
    stop() {
      stopped = true;
    },
  };
}
export function taskReviewLabel(task: { state: string; awaitingReview?: boolean }): string | null {
  return task.state === 'completed' && task.awaitingReview === true ? 'Awaiting review' : null;
}
