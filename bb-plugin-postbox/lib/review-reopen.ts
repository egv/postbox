export const reopenUsage =
  'bb postbox reopen-review <run-id> <task-key> <parked-attempt> "<approved scope>"';

export function reviewReopenRequest(
  args: string[],
  ctx: { projectId?: string; threadId?: string },
  approval: string,
) {
  const [runId = "", taskKey = "", rawAttempt = "", scope = ""] = args;
  if (
    args.length !== 4 ||
    !/^[A-Z0-9]{26}$/.test(runId) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(taskKey) ||
    !/^[1-9][0-9]{0,8}$/.test(rawAttempt) ||
    !scope.trim() ||
    scope.trim().length > 2000
  )
    throw new Error(reopenUsage);
  const { projectId, threadId } = ctx;
  if (!projectId || !threadId || approval !== `${threadId}/${runId}/${taskKey}/${rawAttempt}`)
    throw new Error("No matching operator approval for this thread, run, task and attempt");
  return { projectId, threadId, runId, taskKey, attempt: Number(rawAttempt), reason: scope.trim() };
}
