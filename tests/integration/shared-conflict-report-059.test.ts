import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCrossCrewSummary } from '../../src/services/mission-control';
import { conflictHarness } from '../helpers/shared-conflict-059';
import { tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s conflict reporting service', (kind) => {
  let h: Awaited<ReturnType<typeof conflictHarness>>;
  beforeEach(async () => {
    h = await conflictHarness(kind);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  const report = (input = h.reportInput()) =>
    h.service.execute('conflict_report', tokens.contributor, input);
  const metadata = (runId = h.source) => h.store.getSharedRun(tenant, runId)!;
  const bulletins = (runId: string) =>
    metadata(runId).pendingBulletins?.filter((row) => row.kind === 'merge_conflict_detected') ?? [];

  it('records sanitized bilateral warnings and one bulletin for each Planner', async () => {
    const receipt = await report({
      ...h.reportInput(),
      paths: ['src/z.ts', '.env', '../private', '/tmp/private', 'src/z.ts', 'src/a.ts'],
    });
    expect(receipt).toEqual({
      runId: h.source,
      peerRunId: h.peer,
      paths: ['src/a.ts', 'src/z.ts'],
      reportedAt: h.clock.now().toISOString(),
    });
    for (const [runId, peerRunId] of [
      [h.source, h.peer],
      [h.peer, h.source],
    ] as const) {
      expect(metadata(runId).crossCrewConflictWarnings).toEqual([
        { peerRunId, paths: ['src/a.ts', 'src/z.ts'], reportedAt: h.clock.now().toISOString() },
      ]);
      expect(bulletins(runId)).toHaveLength(1);
      expect(bulletins(runId)[0]).toMatchObject({
        sourceRunId: peerRunId,
        targetRunId: runId,
        paths: ['src/a.ts', 'src/z.ts'],
      });
      const peerIssue = metadata(peerRunId).projection?.parentIssueNumber;
      expect(
        buildCrossCrewSummary(h.store, metadata(runId), h.clock.now().getTime())?.conflictWarnings,
      ).toEqual(
        metadata(runId).crossCrewConflictWarnings?.map((warning) => ({
          ...warning,
          ...(peerIssue
            ? {
                peerDisplay: {
                  runId: peerRunId,
                  repo: 'owner/repo',
                  issueNumber: peerIssue,
                  issueUrl: `https://github.com/owner/repo/issues/${peerIssue}`,
                },
              }
            : {}),
        })),
      );
    }
  });

  it('replays across service restart and rejects changed payloads under the request ID', async () => {
    const input = h.reportInput();
    const result = await report(input);
    const before = [metadata(), metadata(h.peer)];
    h.restart();
    expect(await report(input)).toEqual(result);
    for (const patch of [{ paths: ['src/other.ts'] }, { integratedSha: 'd'.repeat(40) }])
      await expect(report({ ...input, ...patch })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect([metadata(), metadata(h.peer)]).toEqual(before);
  });

  it.each(['review', 'publication_recovery'] as const)(
    'rejects cached %s reports after task attempt supersession',
    async (authority) => {
      const input = authority === 'review' ? h.reportInput() : h.recoveryInput();
      const execute = () => h.service.execute('conflict_report', tokens.contributor, input);
      const result = await execute();
      expect(await execute()).toEqual(result);
      const before = [metadata(), metadata(h.peer)];
      const receipt = h.store.getSharedRequest(
        tenant,
        'contributor',
        'conflict_report',
        input.requestId,
      );
      expect(receipt).toBeDefined();

      const task = h.store.getTask(tenant, input.taskId)!;
      h.store.updateTask({ ...task, attempt: task.attempt + 1 });
      await expect(execute()).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      h.restart();
      await expect(execute()).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });

      expect([metadata(), metadata(h.peer)]).toEqual(before);
      expect(
        h.store.getSharedRequest(tenant, 'contributor', 'conflict_report', input.requestId),
      ).toEqual(receipt);
    },
  );

  it('coalesces repeated reports with new request IDs without duplicate bulletins', async () => {
    const first = await report();
    h.clock.advanceMs(1000);
    expect(await report(h.reportInput('repeat'))).toEqual(first);
    expect(metadata().crossCrewConflictWarnings).toHaveLength(1);
    expect(bulletins(h.source)).toHaveLength(1);
    expect(bulletins(h.peer)).toHaveLength(1);
    await report({ ...h.reportInput('new-path'), paths: ['src/new.ts'] });
    expect(metadata().crossCrewConflictWarnings).toHaveLength(1);
    expect(bulletins(h.source)).toHaveLength(2);
    expect(bulletins(h.peer)).toHaveLength(2);
  });

  it.each([
    { generation: 2 },
    { sessionId: 'wrong-session' },
    { processInstanceId: 'wrong-process' },
    { assignmentId: 'wrong-assignment' },
    { token: 'X'.repeat(43) },
    { attempt: 9 },
    { taskId: 'wrong-task' },
  ])('fences stale runner identity %j', async (patch) => {
    const before = [metadata(), metadata(h.peer)];
    await expect(report({ ...h.reportInput(), ...patch })).rejects.toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
    expect([metadata(), metadata(h.peer)]).toEqual(before);
  });

  it.each(['active', 'fenced', 'suspect', 'completed'] as const)(
    'does not use publication to bypass a %s review assignment',
    async (state) => {
      const current = metadata();
      current.coordination!.assignments.find(
        (row) => row.assignmentId === h.review.assignmentId,
      )!.state = state;
      h.store.putSharedRun(current);
      await expect(report()).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect(metadata().crossCrewConflictWarnings).toBeUndefined();
    },
  );

  it('accepts a completed review after lease expiry but rejects a superseded session', async () => {
    const current = metadata();
    current.coordination!.assignments.find(
      (row) => row.assignmentId === h.review.assignmentId,
    )!.leaseExpiresAt = '2000-01-01T00:00:00.000Z';
    h.store.putSharedRun(current);
    await report();
    const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
    h.store.putSharedSession({ ...session, generation: session.generation + 1 });
    await expect(report()).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it('rolls back both warnings, bulletin messages and replay receipt if either delivery fails', async () => {
    const before = [metadata(), metadata(h.peer)];
    const send = h.bus.send.bind(h.bus);
    let calls = 0;
    vi.spyOn(h.bus, 'send').mockImplementation((...args) => {
      if (++calls === 2) throw new Error('injected delivery failure');
      return send(...args);
    });
    await expect(report()).rejects.toThrow('injected delivery failure');
    expect([metadata(), metadata(h.peer)]).toEqual(before);
    expect(
      h.store.getSharedRequest(tenant, 'contributor', 'conflict_report', h.reportInput().requestId),
    ).toBeUndefined();
    vi.restoreAllMocks();
    await report();
    expect(bulletins(h.source)).toHaveLength(1);
    expect(bulletins(h.peer)).toHaveLength(1);
  });
});
