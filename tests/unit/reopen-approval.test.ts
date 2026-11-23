import { expect, it } from 'vitest';
import { reviewReopenRequest } from '../../bb-plugin-postbox/lib/review-reopen';

it('requires an exact settings grant and derives the thread and project from BB, not arguments', () => {
  const run = '01M81BSYJS7046MERVTV12TJJX';
  const grant = `operator/${run}/task/3`,
    ctx = { projectId: 'project', threadId: 'operator' },
    args = [run, 'task', '3', '  sizing only  '];
  expect(reviewReopenRequest(args, ctx, grant)).toEqual({
    runId: run,
    taskKey: 'task',
    attempt: 3,
    reason: 'sizing only',
    ...ctx,
  });
  for (const [a, c, g] of [
    [args, ctx, ''],
    [args, { ...ctx, threadId: 'other' }, grant],
    [args, { threadId: 'operator' }, grant],
    [[run, 'sibling', '3', 'scope'], ctx, grant],
    [[run, 'task', '4', 'scope'], ctx, grant],
    [[...args, 'unexpected'], ctx, grant],
    [[run, 'task', '3', ''], ctx, grant],
  ] as const)
    expect(() => reviewReopenRequest([...a], c, g)).toThrow();
});
