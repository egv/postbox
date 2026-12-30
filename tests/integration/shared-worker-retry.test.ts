import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHILD_RESULTS_PROTOCOL_V1 } from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { envelope, hash, scopeInput, tenant, tokens } from '../helpers/shared-026';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';

let h: CoordinationHarness;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
});

function failure(assignment: Assignment, note = 'tests failed', requestId = 'failed-outcome') {
  return {
    ...envelope(requestId),
    runId: assignment.runId,
    sessionId: assignment.sessionId,
    generation: assignment.generation,
    taskId: assignment.taskId,
    assignmentId: assignment.assignmentId,
    attempt: assignment.attempt,
    token: assignment.token,
    processInstanceId: assignment.processInstanceId,
    outcome: 'failed' as const,
    evidenceDigest: hash(note),
    note,
  };
}

async function claimInitial() {
  const claimed = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'initial');
  expect(claimed.status).toBe(200);
  return claimed.body as unknown as Assignment;
}

function metadata() {
  return h.store.getSharedRun(tenant, h.runId)!;
}

function retryInvitations() {
  return metadata().coordination!.invitations.filter(
    (invitation) => invitation.taskId === h.ids.a && invitation.state === 'active',
  );
}

async function status() {
  const result = await h.request('status', {
    contractVersion: '1.0',
    correlationId: 'retry-status',
    runId: h.runId,
  });
  expect(result.status).toBe(200);
  return result.body;
}

async function reopenedStatus() {
  const reopened = new SqliteStore(h.dbPath);
  const services = buildServices(h.services.config, reopened, h.clock, h.spawner);
  const app = buildApp(services);
  await app.ready();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/shared/status',
      headers: { authorization: 'Bearer ' + tokens.operator },
      payload: { contractVersion: '1.0', correlationId: 'structured-reopen', runId: h.runId },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as Record<string, unknown>;
  } finally {
    await app.close();
    reopened.close();
  }
}

function projectStructuredStatus() {
  const saved = metadata();
  saved.projection = { parentIssueNumber: 1, tasks: {}, intents: [] };
  saved.qaStage = 'off';
  saved.reconciliation = {
    ...saved.reconciliation,
    parentHash: hash(canonicalCrewPayload({ title: 'Structured worker recovery', body: '' })),
    decisions: saved.reconciliation?.decisions ?? {},
  };
  h.store.putSharedRun(saved);
  let comment = { id: 'structured-dashboard', appCreator: true, body: '' };
  Object.assign(h.shared, {
    github: {
      getIssue: async () => ({
        id: '30',
        number: 1,
        title: 'Structured worker recovery',
        body: '',
        labels: ['crew'],
        state: 'open',
        pullRequest: false,
        appCreator: false,
      }),
      comments: async () => (comment.body ? [comment] : []),
      getComment: async () => comment,
      writeComment: async (
        _scope: unknown,
        _number: number,
        body: string,
        _id: unknown,
        authorize: () => void,
      ) => {
        authorize();
        comment = { ...comment, body };
        return comment;
      },
    },
  });
  return async () => {
    const response = await h.request('reconcile', {
      ...envelope('structured-reconcile'),
      runId: h.runId,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return comment.body;
  };
}

describe.each(['memory', 'sqlite'] as const)('%s shared worker retry', (kind) => {
  it.each(['tests failed', 'Provider reported incomplete work'])(
    'advances %s exactly once while retaining the immutable failed attempt and rescue metadata',
    async (note) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const assignment = await claimInitial();
      const git = {
        tenantId: tenant,
        crewRunId: h.runId,
        taskId: h.ids.a,
        attempt: 0,
        baseSha: 'a'.repeat(40),
        reviewedSha: 'b'.repeat(40),
        integratedSha: null,
        rescueRef: `refs/postbox/rescue/${h.runId}/${h.ids.a}/0`,
        updatedAt: h.clock.now().toISOString(),
      };
      h.store.upsertTaskAttemptGit(git);
      const input = failure(assignment, note);
      const [first, duplicate] = await Promise.all([
        h.request('outcome', input, tokens.contributor),
        h.request('outcome', input, tokens.contributor),
      ]);
      expect(duplicate).toEqual(first);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ taskId: h.ids.a, state: 'ready', attempt: 1 });
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({
        state: 'ready',
        attempt: 1,
        claimedBy: null,
      });
      const record = metadata().coordination!.outcomes[0]!;
      expect(record).toMatchObject({
        taskId: h.ids.a,
        attempt: 0,
        assignmentId: assignment.assignmentId,
        outcome: 'failed',
        evidenceDigest: input.evidenceDigest,
        note,
      });
      expect(metadata().coordination!.assignments[0]).toMatchObject({ state: 'completed' });
      expect(h.store.getCrewMember(tenant, assignment.memberId)).toMatchObject({
        state: 'finished',
      });
      expect(metadata().coordination!.invitations[0]).toMatchObject({ state: 'retired' });
      expect(retryInvitations()).toMatchObject([{ kind: 'work', taskId: h.ids.a, attempt: 1 }]);
      expect(retryInvitations()).toHaveLength(1);
      expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
      expect(h.store.getTask(tenant, h.ids.integration)?.state).toBe('blocked');
      expect(await h.inbox('b', 'reviewer')).toEqual([]);
      expect(await h.request('outcome', input, tokens.contributor)).toEqual(first);
      expect(
        (await h.request('outcome', { ...input, note: 'lint failed' }, tokens.contributor)).status,
      ).toBe(409);
      expect(
        (await h.request('outcome', { ...input, requestId: 'second-report' }, tokens.contributor))
          .status,
      ).toBe(409);
      await status();
      const invitations = await h.inbox('a', 'worker');
      expect(invitations).toHaveLength(1);
      expect(invitations[0]).toMatchObject({ taskId: h.ids.a, attempt: 1 });
      expect(retryInvitations()).toHaveLength(1);
      const retried = await h.claim('a', invitations[0]!, 'retry-claim');
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ taskId: h.ids.a, attempt: 1 });
      expect(await h.request('outcome', input, tokens.contributor)).toEqual(first);
      expect(metadata().coordination!.outcomes).toEqual([record]);
      expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 0)).toEqual(git);
      expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 1)).toBeUndefined();
      expect(
        h.services.missionControl
          .getBoard(tenant, h.runId, new Set(['scope']))
          .tasks.find((task) => task.taskId === h.ids.a)?.failureReason,
      ).toBeUndefined();
    },
  );

  it.each([1, 3])(
    'rolls back outcome, ownership, publication, attention and replay at cap %s',
    async (cap) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: cap } });
      const assignment = await claimInitial();
      const input = failure(assignment);
      const before = {
        metadata: metadata(),
        records: h.store.listCrewRecords(tenant, h.runId),
        task: h.store.getTask(tenant, h.ids.a),
        member: h.store.getCrewMember(tenant, assignment.memberId),
      };
      const write = vi.spyOn(h.store, 'putSharedRun').mockImplementationOnce(() => {
        throw new Error('retry write failed');
      });
      expect((await h.request('outcome', input, tokens.contributor)).status).toBe(500);
      write.mockRestore();
      expect(metadata()).toEqual(before.metadata);
      expect(h.store.listCrewRecords(tenant, h.runId)).toEqual(before.records);
      expect(h.store.getTask(tenant, h.ids.a)).toEqual(before.task);
      expect(h.store.getCrewMember(tenant, assignment.memberId)).toEqual(before.member);
      expect(
        h.store.getSharedRequest(tenant, 'contributor', 'outcome', input.requestId),
      ).toBeUndefined();
      expect((await h.request('outcome', input, tokens.contributor)).body).toMatchObject({
        state: cap === 1 ? 'needs_decision' : 'ready',
        attempt: cap === 1 ? 0 : 1,
      });
      expect(retryInvitations()).toHaveLength(cap === 1 ? 0 : 1);
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toHaveLength(cap === 1 ? 0 : 1);
    },
  );

  it('checks current assignment authority before accepting failures or replaying retry receipts', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const assignment = await claimInitial();
    const input = failure(assignment);
    const before = metadata();
    for (const patch of [
      { token: 'wrong-token' },
      { processInstanceId: 'stale-process' },
      { generation: assignment.generation + 1 },
      { attempt: 1 },
    ]) {
      expect(
        (await h.request('outcome', { ...input, ...patch }, tokens.contributor)).status,
      ).not.toBe(200);
      expect(metadata()).toEqual(before);
    }
    expect((await h.request('outcome', input, tokens.other)).status).not.toBe(200);
    expect((await h.request('outcome', input, tokens.contributor)).status).toBe(200);
    h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
    expect((await h.request('outcome', input, tokens.contributor)).status).not.toBe(200);
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ attempt: 1, state: 'ready' });
    expect(metadata().coordination!.outcomes).toHaveLength(1);
  });

  it.each([1, 2, 3])(
    'honors reviewIterationCap=%s and persists operator attention at exhaustion',
    async (cap) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: cap } });
      const first = await claimInitial();
      let input = failure(first);
      let result = await h.request('outcome', input, tokens.contributor);
      expect(result.status).toBe(200);
      if (cap > 1) {
        expect(result.body).toMatchObject({ state: 'ready', attempt: 1 });
        const retried = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'last-attempt');
        expect(retried.status).toBe(200);
        input = failure(retried.body as unknown as Assignment, 'tests failed', 'failed-retry');
        result = await h.request('outcome', input, tokens.contributor);
        expect(result.status).toBe(200);
      }
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({
        state: 'needs_human',
        attempt: cap === 1 ? 0 : 1,
        claimedBy: null,
      });
      expect(result.body).toMatchObject({
        state: 'needs_decision',
        attempt: cap === 1 ? 0 : 1,
        blocker: {
          classification: 'execution_failure',
          affectedTaskIds: [h.ids.a],
          evidenceDigest: input.evidenceDigest,
          reason: expect.stringMatching(/operator|attempt|cap|limit/i),
        },
      });
      const attention = h.store
        .listCrewRecords(tenant, h.runId)
        .filter((record) => record.payload.sharedWorkerFailure === true);
      expect(attention).toHaveLength(1);
      expect(
        h.services.missionControl
          .getBoard(tenant, h.runId, new Set(['scope']))
          .tasks.find((task) => task.taskId === h.ids.a)?.failureReason,
      ).toBe(attention[0]!.payload.reason);
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toEqual([]);
      expect(await h.inbox('b', 'worker')).toEqual([]);
      expect((await status()).tasks).toContainEqual(
        expect.objectContaining({
          taskId: h.ids.a,
          state: result.body.state,
          attempt: result.body.attempt,
          blocker: result.body.blocker,
        }),
      );
      expect(await h.request('outcome', input, tokens.contributor)).toEqual(result);
      expect(
        h.store
          .listCrewRecords(tenant, h.runId)
          .filter((record) => record.payload.sharedWorkerFailure === true),
      ).toEqual(attention);
    },
  );

  it('leaves a retry blocked when its prerequisites are no longer accepted', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const assignment = await claimInitial();
    const task = h.store.getTask(tenant, h.ids.a)!;
    h.store.updateTask({ ...task, dependsOn: [h.ids.b] });
    const result = await h.request('outcome', failure(assignment), tokens.contributor);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ state: 'blocked', attempt: 1 });
    expect(h.store.getTask(tenant, h.ids.a)?.claimedBy).toBeNull();
    expect(retryInvitations()).toEqual([]);
    expect(
      (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
    ).toEqual([]);
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
  });

  it.each(['in_scope_prerequisite', 'owner_decision', 'authority_decision'] as const)(
    'preserves an authorized %s blocker and released-worker change request',
    async (classification) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const assignment = await claimInitial();
      const input = failure(assignment);
      const blocker = {
        classification,
        reason: 'Existing task needs an explicit prerequisite decision',
        affectedTaskIds: [h.ids.a],
        evidenceDigest: input.evidenceDigest,
      };
      const result = await h.request('outcome', { ...input, blocker }, tokens.contributor);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ state: 'needs_decision', attempt: 0, blocker });
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({
        state: 'needs_human',
        claimedBy: null,
        attempt: 0,
      });
      expect(metadata().coordination!.outcomes[0]?.blocker).toEqual(blocker);
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toEqual([]);
      const change = await h.request(
        'change_request',
        {
          ...envelope('structured-change'),
          runId: h.runId,
          blocker,
        },
        tokens.contributor,
      );
      expect(change.status).toBe(200);
      expect(change.body).toMatchObject({ state: 'pending', affectedTaskIds: [h.ids.a] });
      expect(h.store.getTask(tenant, h.ids.a)?.state).toBe(
        classification === 'in_scope_prerequisite' ? 'blocked' : 'needs_human',
      );
    },
  );

  it.each(['none', 'other_failure', 'preexisting', 'new_owner_triage'] as const)(
    'clears resolved prerequisite failure triage while preserving %s outstanding triage',
    async (otherTriage) => {
      h = await coordinationHarness(kind, true, { inProcess: true });
      const claimed = await h.claim('a', (await h.inbox('a', 'planner'))[0]!, 'amending-planner');
      expect(claimed.status).toBe(200);
      const planner = claimed.body as unknown as Assignment;
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({ ...run, state: 'executing' });
      const saved = metadata();
      saved.planningState = 'planned';
      if (otherTriage === 'preexisting') saved.waitReason = 'waiting_on_operator_triage';
      h.store.putSharedRun(saved);
      const reconcile = projectStructuredStatus();
      let otherFailure: { taskId: string; input: ReturnType<typeof failure> } | undefined;
      if (otherTriage === 'other_failure') {
        const otherTaskId = h.publishFixtureWork('unresolved');
        const other = await h.claim(
          'b',
          (await h.inbox('b', 'worker')).find((i) => i.taskId === otherTaskId)!,
          'unresolved-worker',
        );
        expect(other.status).toBe(200);
        const otherInput = failure(
          other.body as unknown as Assignment,
          'sandbox restricted the command',
          'unresolved-failure',
        );
        expect((await h.request('outcome', otherInput, tokens.other)).status).toBe(200);
        otherFailure = { taskId: otherTaskId, input: otherInput };
      }
      const taskId = h.publishFixtureWork('structured-child');
      const workerClaim = await h.claim(
        'b',
        (await h.inbox('b', 'worker')).find((i) => i.taskId === taskId)!,
        'structured-worker',
      );
      expect(workerClaim.status).toBe(200);
      const worker = workerClaim.body as unknown as Assignment;
      const input = failure(worker);
      const blocker = {
        classification: 'in_scope_prerequisite',
        reason: 'Add the missing bounded prerequisite',
        affectedTaskIds: [taskId],
        evidenceDigest: input.evidenceDigest,
      };
      expect((await h.request('outcome', { ...input, blocker }, tokens.other)).status).toBe(200);
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      if (otherTriage === 'new_owner_triage') {
        const attention = metadata();
        attention.ownerNeeded = true;
        attention.reconciliation = {
          ...attention.reconciliation,
          decisions: { 'operator-action': 'New repository access conflict' },
        };
        h.store.putSharedRun(attention);
      }
      const outcomes = metadata().coordination!.outcomes;
      const requested = await h.request(
        'change_request',
        {
          ...envelope('request-prerequisite'),
          runId: h.runId,
          blocker,
        },
        tokens.other,
      );
      expect(requested.status).toBe(200);
      const amendmentInput = {
        ...envelope('resolve-prerequisite'),
        runId: h.runId,
        sessionId: planner.sessionId,
        generation: planner.generation,
        planningAttempt: planner.planningAttempt,
        assignmentId: planner.assignmentId,
        processInstanceId: planner.processInstanceId,
        token: planner.token,
        designReviewReceiptId: planner.designAuthorization!.receiptId,
        designManifestDigest: planner.designAuthorization!.manifestDigest,
        expectedDesignRegistryRevision: planner.designAuthorization!.registryRevision,
        expectedRevision: h.store.getCrewRevision(tenant, h.runId),
        changeRequestId: requested.body.requestId,
        newTasks: [
          {
            key: 'prerequisite',
            title: 'Prerequisite',
            description: 'Resolve bounded prerequisite',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
        ],
        addDependencies: [{ taskId, dependsOn: ['prerequisite'] }],
      };
      const amended = await h.request('change_amend', amendmentInput, tokens.contributor);
      expect(amended.status, JSON.stringify(amended.body)).toBe(200);
      const expectedWait = otherTriage === 'none' ? 'none' : 'waiting_on_operator_triage';
      expect(amended.body.waitReason).toBe(expectedWait);
      expect(h.store.getTask(tenant, taskId)).toMatchObject({ attempt: 1, state: 'blocked' });
      const ready = (await h.inbox('b', 'worker')).filter((i) => i.kind === 'work_available');
      expect(ready).toHaveLength(1);
      const dashboard = await reconcile();
      expect((await status()).waitReason).toBe(expectedWait);
      expect(metadata().coordination!.outcomes).toEqual(outcomes);
      if (otherTriage === 'none') {
        expect(dashboard).not.toContain(
          'Delivery is waiting on GitHub integration verification or PR support',
        );
      }
      if (kind === 'sqlite') expect((await reopenedStatus()).waitReason).toBe(expectedWait);
      if (otherFailure) {
        const requestedOther = await h.request(
          'change_request',
          {
            ...envelope('request-other-prerequisite'),
            runId: h.runId,
            blocker: {
              ...blocker,
              affectedTaskIds: [otherFailure.taskId],
              evidenceDigest: otherFailure.input.evidenceDigest,
            },
          },
          tokens.other,
        );
        expect(requestedOther.status).toBe(200);
        const amendedOther = await h.request(
          'change_amend',
          {
            ...amendmentInput,
            ...envelope('resolve-other-prerequisite'),
            expectedRevision: h.store.getCrewRevision(tenant, h.runId),
            changeRequestId: requestedOther.body.requestId,
            newTasks: [{ ...amendmentInput.newTasks[0], key: 'other-prerequisite' }],
            addDependencies: [{ taskId: otherFailure.taskId, dependsOn: ['other-prerequisite'] }],
          },
          tokens.contributor,
        );
        expect(amendedOther.status, JSON.stringify(amendedOther.body)).toBe(200);
        expect(amendedOther.body.waitReason).toBe('none');
        await reconcile();
        expect((await status()).waitReason).toBe('none');
        if (kind === 'sqlite') expect((await reopenedStatus()).waitReason).toBe('none');
      }
    },
  );

  it.each(['tests failed', 'sandbox restricted the command'])(
    'keeps the declined structured blocker ahead of the persisted %s failure reason',
    async (note) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 1 } });
      const reconcile = projectStructuredStatus();
      const assignment = await claimInitial();
      const input = failure(assignment, note);
      const failed = await h.request('outcome', input, tokens.contributor);
      expect(failed.status).toBe(200);
      expect(failed.body.blocker).toMatchObject({ classification: 'execution_failure' });
      const originalOutcome = metadata().coordination!.outcomes;
      const blocker = {
        classification: 'authority_decision',
        reason: 'Owner must authorize the changed repository boundary',
        affectedTaskIds: [h.ids.a],
        evidenceDigest: input.evidenceDigest,
      };
      const requested = await h.request(
        'change_request',
        {
          ...envelope('request-authority'),
          runId: h.runId,
          blocker,
        },
        tokens.contributor,
      );
      expect(requested.status).toBe(200);
      expect((await status()).tasks).toContainEqual(
        expect.objectContaining({ taskId: h.ids.a, blocker }),
      );
      const declined = await h.request('change_decide', {
        ...envelope('decline-authority'),
        runId: h.runId,
        changeRequestId: requested.body.requestId,
        expectedRevision: h.store.getCrewRevision(tenant, h.runId),
        decision: 'declined',
        reason: 'Boundary expansion is not authorized',
      });
      expect(declined.status).toBe(200);
      const expected = expect.objectContaining({
        taskId: h.ids.a,
        state: 'needs_decision',
        blocker,
      });
      expect((await status()).tasks).toContainEqual(expected);
      await reconcile();
      expect((await status()).tasks).toContainEqual(expected);
      expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('needs_human');
      expect(metadata().coordination!.outcomes).toEqual(originalOutcome);
      if (kind === 'sqlite') expect((await reopenedStatus()).tasks).toContainEqual(expected);
    },
  );

  it.each(['tests failed', 'Provider reported incomplete work'])(
    'keeps the current %s failure visible after retrying a declined earlier request',
    async (note) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 1 } });
      const reconcile = projectStructuredStatus();
      const first = failure(await claimInitial());
      expect((await h.request('outcome', first, tokens.contributor)).status).toBe(200);
      const originalOutcomes = metadata().coordination!.outcomes;
      const blocker = {
        classification: 'authority_decision',
        reason: 'Owner must authorize the changed repository boundary',
        affectedTaskIds: [h.ids.a],
        evidenceDigest: first.evidenceDigest,
      };
      const requested = await h.request(
        'change_request',
        { ...envelope('request-authority'), runId: h.runId, blocker },
        tokens.contributor,
      );
      expect(requested.status).toBe(200);
      const declined = await h.request('change_decide', {
        ...envelope('decline-authority'),
        runId: h.runId,
        changeRequestId: requested.body.requestId,
        expectedRevision: h.store.getCrewRevision(tenant, h.runId),
        decision: 'declined',
        reason: 'Boundary expansion is not authorized',
      });
      expect(declined.status).toBe(200);
      expect((await status()).tasks).toContainEqual(
        expect.objectContaining({ taskId: h.ids.a, blocker }),
      );

      const operator = new FactoryOperatorService(h.services);
      expect(
        await operator.execute(
          'factory_task_retry',
          tokens.operator,
          { runId: h.runId, taskId: h.ids.a, guidance: 'Work within the existing boundary' },
          'retry-declined-request',
        ),
      ).toMatchObject({ state: 'ready', attempt: 1 });
      const claimed = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'retry-claim');
      expect(claimed.status).toBe(200);
      expect(claimed.body.attempt).toBe(1);
      // Reusing the same failure evidence must not revive the earlier declined request.
      const input = failure(claimed.body as unknown as Assignment, note, 'failed-retry');
      const failed = await h.request('outcome', input, tokens.contributor);
      expect(failed.status).toBe(200);
      const expected = expect.objectContaining({
        taskId: h.ids.a,
        state: 'needs_decision',
        attempt: 1,
        evidenceDigest: input.evidenceDigest,
        blocker: {
          classification: 'execution_failure',
          reason: `Worker retry exhausted after attempt 1: ${note}; operator attention required`,
          affectedTaskIds: [h.ids.a],
          evidenceDigest: input.evidenceDigest,
        },
      });
      expect((await status()).tasks).toContainEqual(expected);
      expect(failed.body).toEqual(expected);
      await reconcile();
      expect((await status()).tasks).toContainEqual(expected);
      expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({
        attempt: 1,
        state: 'needs_human',
        claimedBy: null,
      });
      expect(metadata().coordination!.outcomes).toEqual([
        ...originalOutcomes,
        expect.objectContaining({ attempt: 1, evidenceDigest: input.evidenceDigest }),
      ]);
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toEqual([]);
      if (kind === 'sqlite') expect((await reopenedStatus()).tasks).toContainEqual(expected);
    },
  );

  it('keeps distinct-member review independent after a successful retry', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const scope = await h.request('scope_put', {
      ...scopeInput('member-review'),
      expectedRevision: 1,
      reviewIndependence: 'distinct_member',
    });
    expect(scope.status).toBe(200);
    const first = await claimInitial();
    expect((await h.request('outcome', failure(first), tokens.contributor)).status).toBe(200);
    const retry = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'successful-retry');
    expect(retry.status).toBe(200);
    const worker = retry.body as unknown as Assignment;
    expect(
      (
        await h.request(
          'outcome',
          await h.outcomeInput(worker, 'retry-completed'),
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
    const invitation = (await h.inbox('a', 'reviewer'))[0]!;
    expect(invitation).toMatchObject({ taskId: h.ids.a, attempt: 1 });
    const claimed = await h.claim('a', invitation, 'independent-review');
    expect(claimed.status).toBe(200);
    const reviewer = claimed.body as unknown as Assignment;
    const reviewInput = await h.reviewInput(reviewer);
    expect(
      (
        await h.request(
          'review',
          {
            ...reviewInput,
            requestId: 'producer-self-review',
            assignmentId: worker.assignmentId,
            token: worker.token,
            processInstanceId: worker.processInstanceId,
          },
          tokens.contributor,
        )
      ).status,
    ).toBe(409);
    expect(reviewer.memberId).not.toBe(worker.memberId);
    expect(
      (await h.request('review', await h.reviewInput(reviewer), tokens.contributor)).body,
    ).toMatchObject({ state: 'accepted', attempt: 1 });
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('ready');
    expect(
      metadata().coordination!.outcomes.map((outcome) => [outcome.attempt, outcome.outcome]),
    ).toEqual([
      [0, 'failed'],
      [1, 'completed'],
    ]);
    expect(metadata().coordination!.reviewBindings).toMatchObject([
      { attempt: 1, reviewerMemberId: reviewer.memberId },
    ]);
  });

  it('delivers historical child results but rejects child-bound changes after automatic retry', async () => {
    h = await coordinationHarness(kind, true, { inProcess: true });
    const session = h.store.getSharedSession(tenant, String(h.a.sessionId))!;
    h.store.putSharedSession({ ...session, protocolCapabilities: [CHILD_RESULTS_PROTOCOL_V1] });
    const plannerClaim = await h.claim('a', (await h.inbox('a', 'planner'))[0]!, 'planner');
    expect(plannerClaim.status).toBe(200);
    const planner = plannerClaim.body as unknown as Assignment;
    const run = h.store.getCrewRun(tenant, h.runId)!;
    h.store.updateCrewRun({ ...run, state: 'executing' });
    h.store.putSharedRun({ ...metadata(), planningState: 'planned' });
    const taskId = h.publishFixtureWork('child');
    const childClaim = await h.claim('b', (await h.inbox('b', 'worker'))[0]!, 'child');
    expect(childClaim.status).toBe(200);
    const child = childClaim.body as unknown as Assignment;
    const input = failure(child);
    expect((await h.request('outcome', input, tokens.other)).body).toMatchObject({
      attempt: 1,
      state: 'ready',
    });
    const notices = await h.inbox('a', 'planner');
    const notice = notices.find((entry) => entry.kind === 'child_results_ready')!;
    expect(notice).toMatchObject({ taskId, attempt: 0 });
    const before = h.store.getTask(tenant, taskId);
    const result = await h.request(
      'change_request',
      {
        ...envelope('historical-child-change'),
        runId: h.runId,
        blocker: {
          classification: 'in_scope_prerequisite',
          reason: 'Add prerequisite',
          affectedTaskIds: [taskId],
          evidenceDigest: input.evidenceDigest,
        },
        childResult: {
          sessionId: planner.sessionId,
          generation: planner.generation,
          planningAttempt: planner.planningAttempt,
          planningAssignmentId: planner.assignmentId,
          noticeMessageId: notice.messageId,
          taskId,
          attempt: 0,
          assignmentId: child.assignmentId,
          evidenceDigest: input.evidenceDigest,
        },
      },
      tokens.contributor,
    );
    expect(result.status).toBe(409);
    expect(h.store.getTask(tenant, taskId)).toEqual(before);
    expect(metadata().coordination!.childResultNotices).toHaveLength(1);
    expect(metadata().coordination!.outcomes).toMatchObject([
      { taskId, attempt: 0, outcome: 'failed' },
    ]);
  });

  it.each(['tests failed', 'sandbox restricted the command'])(
    'retains operator attention for %s through refresh, reconciliation and SQLite reopen',
    async (note) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      const run = h.store.getCrewRun(tenant, h.runId)!;
      h.store.updateCrewRun({
        ...run,
        config: { ...run.config, reviewIterationCap: note === 'tests failed' ? 1 : 3 },
      });
      const assignment = await claimInitial();
      const git = {
        tenantId: tenant,
        crewRunId: h.runId,
        taskId: h.ids.a,
        attempt: 0,
        baseSha: 'a'.repeat(40),
        reviewedSha: null,
        integratedSha: 'c'.repeat(40),
        rescueRef: `refs/postbox/rescue/${h.runId}/${h.ids.a}/0`,
        updatedAt: h.clock.now().toISOString(),
      };
      h.store.upsertTaskAttemptGit(git);
      const input = failure(assignment, note);
      const result = await h.request('outcome', input, tokens.contributor);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        state: 'needs_decision',
        attempt: 0,
        blocker: {
          classification: 'execution_failure',
          reason: expect.stringMatching(/operator attention/i),
        },
      });
      const reason = (result.body.blocker as { reason: string }).reason;
      const outcomes = metadata().coordination!.outcomes;
      const saved = metadata();
      saved.projection = { parentIssueNumber: 1, tasks: {}, intents: [] };
      h.store.putSharedRun(saved);
      let comment = { id: 'dashboard-comment', appCreator: true, body: '' };
      Object.assign(h.shared, {
        github: {
          getIssue: async () => ({
            id: '30',
            number: 1,
            title: run.brief,
            body: '',
            labels: ['crew'],
            state: 'open',
            pullRequest: false,
            appCreator: false,
          }),
          comments: async () => (comment.body ? [comment] : []),
          getComment: async () => comment,
          writeComment: async (
            _scope: unknown,
            _number: number,
            body: string,
            _id: unknown,
            authorize: () => void,
          ) => {
            authorize();
            comment = { ...comment, body };
            return comment;
          },
        },
      });
      expect(
        (await h.request('reconcile', { ...envelope('failure-reconcile'), runId: h.runId })).status,
      ).toBe(200);
      expect(comment.body).toContain('needs_decision');
      expect((await status()).tasks).toContainEqual(
        expect.objectContaining({
          taskId: h.ids.a,
          state: 'needs_decision',
          blocker: expect.objectContaining({ reason }),
        }),
      );
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      expect(metadata().coordination!.outcomes).toEqual(outcomes);
      expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 0)).toEqual(git);
      expect(
        h.services.missionControl
          .getBoard(tenant, h.runId, new Set(['scope']))
          .tasks.find((task) => task.taskId === h.ids.a)?.failureReason,
      ).toBe(reason);
      if (kind === 'sqlite') {
        const reopened = new SqliteStore(h.dbPath);
        const services = buildServices(h.services.config, reopened, h.clock, h.spawner);
        const app = buildApp(services);
        await app.ready();
        try {
          const response = await app.inject({
            method: 'POST',
            url: '/v1/shared/status',
            headers: { authorization: 'Bearer ' + tokens.operator },
            payload: { contractVersion: '1.0', correlationId: 'reopened-status', runId: h.runId },
          });
          expect(response.statusCode).toBe(200);
          expect(response.json().tasks).toContainEqual(
            expect.objectContaining({
              taskId: h.ids.a,
              state: 'needs_decision',
              blocker: expect.objectContaining({ reason }),
            }),
          );
          expect(reopened.getTask(tenant, h.ids.a)).toMatchObject({
            state: 'needs_human',
            attempt: 0,
            claimedBy: null,
          });
          expect(reopened.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toEqual(outcomes);
          expect(reopened.getTaskAttemptGit(tenant, h.runId, h.ids.a, 0)).toEqual(git);
          expect(
            services.missionControl
              .getBoard(tenant, h.runId, new Set(['scope']))
              .tasks.find((task) => task.taskId === h.ids.a)?.failureReason,
          ).toBe(reason);
          const replay = await app.inject({
            method: 'POST',
            url: '/v1/shared/outcomes',
            headers: { authorization: 'Bearer ' + tokens.contributor },
            payload: input,
          });
          expect({ status: replay.statusCode, body: replay.json() }).toEqual(result);
        } finally {
          await app.close();
          reopened.close();
        }
      }
    },
  );
});
