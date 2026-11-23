export const decisionUsage = 'bb postbox resolve-decision <run-id> <task-key> <worker-failure-event-id> "<owner decision and scope>"';

export function workerDecisionRequest(args: string[], ctx: { projectId?: string; threadId?: string }, approval: string) {
  const [runId = '', taskKey = '', failureId = '', scope = ''] = args;
  if (args.length !== 4 || !/^[A-Z0-9]{26}$/.test(runId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(taskKey) ||
      !/^[A-Z0-9]{26}$/.test(failureId) || !scope.trim() || scope.trim().length > 2000) throw new Error(decisionUsage);
  const { projectId, threadId } = ctx;
  if (!projectId || !threadId || approval !== `${threadId}/${runId}/${taskKey}/${failureId}`)
    throw new Error('No matching operator approval for the worker decision');
  return { projectId, threadId, runId, taskKey, failureId, attempt: 0, reason: scope.trim() };
}
