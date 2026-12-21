import { afterEach, describe, expect, it } from 'vitest';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  envelope,
  grantInput,
  hash,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

let h: GitHubHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const policyDigest = hash('synthetic-evidence-only-policy-v1');
const syntheticPolicy = {
  enabled: true,
  policyVersion: 'policy-v1',
  policyDigest,
  allowedCategories: ['measurement', 'reproduction'] as const,
  requiredChecks: ['synthetic.measure.v1'],
};

const artifactOrigin = 'https://artifacts.example';

function evidenceDeclaration(overrides: Record<string, unknown> = {}) {
  return {
    category: 'measurement',
    policyVersion: syntheticPolicy.policyVersion,
    policyDigest: syntheticPolicy.policyDigest,
    requiredChecks: ['synthetic.measure.v1'],
    ...overrides,
  };
}

async function setupScopeAndRun(
  kind: 'memory' | 'sqlite',
  options: {
    policy?: Record<string, unknown>;
    issueTitle?: string;
    issueBody?: string;
    issueLabels?: string[];
  } = {},
) {
  const harness = await githubHarness(kind);
  Object.assign(harness.shared, { artifactOrigins: [artifactOrigin] });
  if (options.issueTitle) harness.issues[0]!.title = options.issueTitle;
  if (options.issueBody) harness.issues[0]!.body = options.issueBody;
  if (options.issueLabels) {
    harness.issues[0]!.labels = options.issueLabels.map((name) => ({ name }));
  }

  const put = await harness.request('scope_put', {
    ...scopeInput(),
    ...(options.policy ? { evidenceOnlyPolicy: options.policy } : {}),
  });
  if (put.status !== 200) {
    throw new Error(`scope_put failed: ${JSON.stringify(put)}`);
  }

  const admitted = await harness.admit();
  if (admitted.status !== 200) {
    throw new Error(`admit failed: ${JSON.stringify(admitted)}`);
  }

  const extraWorkspaces = [
    { ...workspace, id: 'workspace-control' },
    { ...workspace, id: 'workspace-2' },
  ];
  harness.shared.credentials[1]!.workspaces.push(...extraWorkspaces);
  harness.shared.credentials[1]!.maxConcurrent = 3;
  await harness.request(
    'grant_put',
    { ...grantInput(), workspaces: [workspace, ...extraWorkspaces], maxConcurrent: 3 },
    tokens.contributor,
  );
  await harness.request(
    'grant_put',
    {
      ...grantInput('grant-b'),
      poolId: 'pool-b',
      roles: ['worker', 'reviewer'],
      workspaces: [{ ...workspace, id: 'workspace-b' }],
    },
    tokens.other,
  );
  const workerSession = (
    await harness.request(
      'host_register',
      {
        ...registerInput(),
        workspaceIds: [workspace.id, 'workspace-control', 'workspace-2'],
        maxConcurrent: 3,
      },
      tokens.contributor,
    )
  ).body as { sessionId: string; generation: number };
  const reviewerSession = (
    await harness.request(
      'host_register',
      {
        ...registerInput('register-b'),
        hostId: 'host-b',
        agentId: 'agent-b',
        roles: ['worker', 'reviewer'],
        workspaceIds: ['workspace-b'],
      },
      tokens.other,
    )
  ).body as { sessionId: string; generation: number };

  const inbox = (
    await harness.request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'planner-inbox',
        scopeId: 'scope',
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        role: 'planner',
        limit: 100,
        waitMs: 0,
      },
      tokens.contributor,
    )
  ).body as { deliveries: Array<Record<string, unknown>> };
  const planInvite = inbox.deliveries[0]!;
  const planClaim = (
    await harness.request(
      'claim',
      {
        ...envelope('plan-claim'),
        runId: planInvite.runId,
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        kind: 'planning',
        processInstanceId: 'planner-proc',
        invitationMessageId: planInvite.messageId,
        expectedPlanningAttempt: planInvite.planningAttempt,
        designReviewReceiptId: 'design',
      },
      tokens.contributor,
    )
  ).body as Record<string, unknown>;
  const runId = String(admitted.body.runId);
  const status = (
    await harness.request('status', {
      contractVersion: '1.0',
      correlationId: 'status-plan',
      runId,
    })
  ).body as { revision: number };
  const design = planClaim.designAuthorization as {
    manifestDigest: string;
    receiptId: string;
    registryRevision: number;
  };

  async function submitPlan(tasks: Array<Record<string, unknown>>, requestId = 'plan-submit') {
    return harness.request(
      'plan',
      {
        ...envelope(requestId),
        runId,
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        assignmentId: planClaim.assignmentId,
        token: planClaim.token,
        processInstanceId: planClaim.processInstanceId,
        planningAttempt: planClaim.planningAttempt,
        expectedRevision: status.revision,
        designManifestDigest: design.manifestDigest,
        designReviewReceiptId: design.receiptId,
        expectedDesignRegistryRevision: design.registryRevision,
        tasks,
      },
      tokens.contributor,
    );
  }

  async function getInbox(
    session: { sessionId: string; generation: number },
    role: 'worker' | 'reviewer',
    bearer: string,
    corrId: string,
  ) {
    const res = await harness.request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: corrId,
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        role,
        limit: 100,
        waitMs: 0,
      },
      bearer,
    );
    return (res.body as { deliveries: Array<Record<string, unknown>> }).deliveries;
  }

  async function claimWork(taskId?: string, reqId = 'work-claim') {
    const deliveries = await getInbox(
      workerSession,
      'worker',
      tokens.contributor,
      reqId + '-inbox',
    );
    const invite = deliveries.find(
      (d) => d.kind === 'work_available' && (!taskId || d.taskId === taskId),
    );
    if (!invite) throw new Error(`no work invitation found for ${taskId ?? 'any'}`);
    const claimed = await harness.request(
      'claim',
      {
        ...envelope(reqId),
        runId,
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        kind: 'work',
        taskId: invite.taskId,
        expectedAttempt: invite.attempt,
        processInstanceId: `worker-proc-${reqId}`,
        invitationMessageId: invite.messageId,
      },
      tokens.contributor,
    );
    return claimed;
  }

  return {
    harness,
    put,
    runId,
    planClaim,
    workerSession,
    reviewerSession,
    submitPlan,
    getInbox,
    claimWork,
  };
}

describe.each(['memory', 'sqlite'] as const)(
  '%s trusted evidence-only policy declaration (A4)',
  (kind) => {
    it('worker cannot self-select evidence-only to escape a missing diff and ordinary zero-diff still fails', async () => {
      const setup = await setupScopeAndRun(kind, { policy: syntheticPolicy });
      h = setup.harness;
      expect(setup.put.status).toBe(200);
      expect(setup.put.body.evidenceOnlyPolicy).toEqual(syntheticPolicy);

      const planned = await setup.submitPlan([
        {
          key: 'src-task',
          title: 'Ordinary source task',
          description: 'Produce a real source change',
          dependsOn: [],
          substantial: false,
          integration: true,
          role: 'worker',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
        },
      ]);
      expect(planned.status).toBe(200);

      const claimed = await setup.claimWork();
      expect(claimed.status).toBe(200);
      const assignment = claimed.body as Record<string, unknown>;
      const taskId = String(assignment.taskId);
      const evDigest = hash('evidence-only-bytes');
      const srcDigest = hash('source-bytes');

      const selfSelect = await h.request(
        'outcome',
        {
          ...envelope('outcome-self-select'),
          runId: setup.runId,
          sessionId: assignment.sessionId,
          generation: assignment.generation,
          taskId,
          assignmentId: assignment.assignmentId,
          attempt: assignment.attempt,
          token: assignment.token,
          processInstanceId: assignment.processInstanceId,
          outcome: 'completed',
          sourceDigest: srcDigest,
          evidenceDigest: evDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
          artifacts: [
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/ev.json`,
              digest: evDigest,
              shareWithTaskIds: [taskId],
            },
          ],
          deliveryMode: 'evidence_only',
          evidenceOnlyDeclaration: evidenceDeclaration(),
        },
        tokens.contributor,
      );
      expect(selfSelect.status).toBe(400);
      expect(selfSelect.body.code).toBe('BAD_REQUEST');

      const missingSource = await h.request(
        'outcome',
        {
          ...envelope('outcome-zero-diff'),
          runId: setup.runId,
          sessionId: assignment.sessionId,
          generation: assignment.generation,
          taskId,
          assignmentId: assignment.assignmentId,
          attempt: assignment.attempt,
          token: assignment.token,
          processInstanceId: assignment.processInstanceId,
          outcome: 'completed',
          sourceDigest: srcDigest,
          evidenceDigest: evDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
          artifacts: [
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/ev.json`,
              digest: evDigest,
              shareWithTaskIds: [taskId],
            },
          ],
        },
        tokens.contributor,
      );
      expect(missingSource.status).toBe(403);

      const mismatchedSource = await h.request(
        'outcome',
        {
          ...envelope('outcome-bad-digest'),
          runId: setup.runId,
          sessionId: assignment.sessionId,
          generation: assignment.generation,
          taskId,
          assignmentId: assignment.assignmentId,
          attempt: assignment.attempt,
          token: assignment.token,
          processInstanceId: assignment.processInstanceId,
          outcome: 'completed',
          sourceDigest: srcDigest,
          evidenceDigest: evDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
          artifacts: [
            {
              kind: 'source',
              uri: `${artifactOrigin}/src.json`,
              digest: hash('different-source'),
              shareWithTaskIds: [taskId],
            },
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/ev.json`,
              digest: evDigest,
              shareWithTaskIds: [taskId],
            },
          ],
        },
        tokens.contributor,
      );
      expect(mismatchedSource.status).toBe(403);
      expect(h.store.getTask(tenant, taskId)?.state).toBe('claimed');
    });

    it('legacy scope rejects evidence_only and issue text/labels never grant evidence-only mode', async () => {
      const setup = await setupScopeAndRun(kind, {
        issueTitle: 'evidence-only measurement reproduction task',
        issueBody: 'Please treat this issue as evidence_only measurement without a diff',
        issueLabels: ['crew', 'evidence-only', 'measurement', 'reproduction'],
      });
      h = setup.harness;
      expect(setup.put.status).toBe(200);
      expect(setup.put.body).not.toHaveProperty('evidenceOnlyPolicy');
      expect(h.store.getSharedRun(tenant, setup.runId)?.evidenceOnlyPolicy).toBeUndefined();

      const rejected = await setup.submitPlan(
        [
          {
            key: 'measure',
            title: 'evidence_only measurement reproduction',
            description: 'Measure only, no code diff, evidence_only',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration(),
          },
        ],
        'plan-legacy-reject',
      );
      expect(rejected.status).toBe(403);

      // Even after the scope later enables evidenceOnlyPolicy, the already-admitted legacy run stays locked!
      const scopeEdit = await h.request('scope_put', {
        ...scopeInput('scope-retro'),
        expectedRevision: 1,
        evidenceOnlyPolicy: syntheticPolicy,
      });
      expect(scopeEdit.status).toBe(200);

      const stillRejected = await setup.submitPlan(
        [
          {
            key: 'measure-after-edit',
            title: 'Attempt after retroactive scope edit',
            description: 'Should remain rejected by pinned absence of policy',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration(),
          },
        ],
        'plan-retroactive-reject',
      );
      expect(stillRejected.status).toBe(403);

      // Default source task still plans and preserves clean legacy task view
      const ok = await setup.submitPlan(
        [
          {
            key: 'source-ok',
            title: 'Ordinary measurement script',
            description: 'Ordinary source task even though text says measurement / evidence_only',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
        ],
        'plan-source-ok',
      );
      expect(ok.status).toBe(200);
      const taskView = (ok.body.tasks as Array<Record<string, unknown>>)[0]!;
      expect(taskView).not.toHaveProperty('deliveryMode');
      expect(taskView).not.toHaveProperty('evidenceOnlyDeclaration');
    });

    it('rejects unapproved category, mismatched policy pin, dropped required check, and disabled fulfillment in plan and change_amend', async () => {
      const setup = await setupScopeAndRun(kind, {
        policy: {
          ...syntheticPolicy,
          allowedCategories: ['measurement'],
        },
      });
      h = setup.harness;
      expect(setup.put.status).toBe(200);

      const unapprovedCategory = await setup.submitPlan(
        [
          {
            key: 'repro',
            title: 'Repro task',
            description: 'Try disallowed category',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({ category: 'reproduction' }),
          },
        ],
        'plan-bad-cat',
      );
      expect(unapprovedCategory.status).toBe(403);

      const wrongVersion = await setup.submitPlan(
        [
          {
            key: 'ver',
            title: 'Version mismatch',
            description: 'Wrong version',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({ policyVersion: 'policy-v0' }),
          },
        ],
        'plan-bad-ver',
      );
      expect(wrongVersion.status).toBe(403);

      const wrongDigest = await setup.submitPlan(
        [
          {
            key: 'dig',
            title: 'Digest mismatch',
            description: 'Wrong digest',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({ policyDigest: '0'.repeat(64) }),
          },
        ],
        'plan-bad-digest',
      );
      expect(wrongDigest.status).toBe(403);

      const droppedCheck = await setup.submitPlan(
        [
          {
            key: 'drop',
            title: 'Dropped check',
            description: 'Omit policy required check',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({
              requiredChecks: ['synthetic.extra.v1'],
            }),
          },
        ],
        'plan-drop-check',
      );
      expect(droppedCheck.status).toBe(403);

      // Valid plan with extra opaque check added alongside policy-required check
      const validPlan = await setup.submitPlan(
        [
          {
            key: 'measure-1',
            title: 'Synthetic measurement',
            description: 'Approved measurement declaration',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({
              requiredChecks: ['synthetic.measure.v1', 'synthetic.extra.v1'],
            }),
          },
          {
            key: 'source-1',
            title: 'Ordinary source task',
            description: 'Depends on nothing, runs ordinary source delivery',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
          {
            key: 'integrate-1',
            title: 'Integration task',
            description: 'Stays blocked until dependencies are accepted',
            dependsOn: ['measure-1', 'source-1'],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
        ],
        'plan-valid',
      );
      expect(validPlan.status).toBe(200);
      const tasks = validPlan.body.tasks as Array<Record<string, unknown>>;
      const measureView = tasks.find((t) => t.key === 'measure-1')!;
      const sourceView = tasks.find((t) => t.key === 'source-1')!;
      expect(measureView.deliveryMode).toBe('evidence_only');
      expect(measureView.evidenceOnlyDeclaration).toEqual(
        evidenceDeclaration({
          requiredChecks: ['synthetic.measure.v1', 'synthetic.extra.v1'],
        }),
      );
      expect(sourceView).not.toHaveProperty('deliveryMode');
      expect(sourceView).not.toHaveProperty('evidenceOnlyDeclaration');

      // Persisted run metadata retains pinned policy and declaration in both memory and sqlite
      const persistedRun = h.store.getSharedRun(tenant, setup.runId)!;
      expect(persistedRun.evidenceOnlyPolicy).toEqual({
        ...syntheticPolicy,
        allowedCategories: ['measurement'],
      });
      const measureTaskId = String(measureView.taskId);
      const sourceTaskId = String(sourceView.taskId);
      expect(persistedRun.taskLabels[measureTaskId]?.deliveryMode).toBe('evidence_only');

      // Approved evidence-only declaration stays visible and pinned, while executable
      // work invitations/claims are withheld until A5/C2 (no usable work lease or advancement).
      expect(h.store.getTask(tenant, measureTaskId)?.state).toBe('blocked');
      const initialWorkerInbox = await setup.getInbox(
        setup.workerSession,
        'worker',
        tokens.contributor,
        'no-evidence-work-invite',
      );
      expect(
        initialWorkerInbox.filter((d) => d.kind === 'work_available' && d.taskId === measureTaskId),
      ).toEqual([]);
      expect(
        persistedRun.coordination!.invitations.filter(
          (i) => i.taskId === measureTaskId && i.kind === 'work' && i.state !== 'retired',
        ),
      ).toEqual([]);
      await expect(setup.claimWork(measureTaskId, 'measure-claim-denied')).rejects.toThrow(
        /no work invitation found/,
      );
      expect(
        persistedRun.coordination!.assignments.filter((a) => a.taskId === measureTaskId),
      ).toEqual([]);

      // Defense-in-depth: even if a persisted active work invitation exists for an
      // evidence_only task, claim refuses it with FORBIDDEN and creates no lease.
      const syntheticInviteId = 'synthetic-evidence-invite-' + kind;
      const runForSeed = h.store.getSharedRun(tenant, setup.runId)!;
      runForSeed.coordination!.invitations.push({
        messageId: syntheticInviteId,
        mailboxActorId: setup.harness.store.getSharedScope(tenant, 'scope')!.mailboxes!.worker!,
        kind: 'work',
        state: 'active',
        eligibilityGeneration: ++runForSeed.coordination!.invitationGeneration,
        taskId: measureTaskId,
        attempt: 0,
      });
      h.store.putSharedRun(runForSeed);
      const forgedClaim = await h.request(
        'claim',
        {
          ...envelope('measure-claim-forged'),
          runId: setup.runId,
          sessionId: setup.workerSession.sessionId,
          generation: setup.workerSession.generation,
          kind: 'work',
          taskId: measureTaskId,
          expectedAttempt: 0,
          processInstanceId: 'worker-proc-forged',
          invitationMessageId: syntheticInviteId,
        },
        tokens.contributor,
      );
      expect(forgedClaim.status).toBe(403);
      expect(h.store.getTask(tenant, measureTaskId)?.state).toBe('blocked');
      expect(
        h.store
          .getSharedRun(tenant, setup.runId)!
          .coordination!.assignments.filter((a) => a.taskId === measureTaskId),
      ).toEqual([]);
      // Leave the synthetic invite active so refreshReady during review retires it.

      const evDigest = hash('measurement-evidence');
      const srcDigest = hash('source-v0');

      // Defense-in-depth on outcome: completing an evidence_only task fails closed with 403
      // even if an active assignment were present (no advancement, no review invitation).
      const syntheticAssignId = 'synthetic-evidence-assign-' + kind;
      const syntheticToken = 'E'.repeat(43);
      const runForOutcome = h.store.getSharedRun(tenant, setup.runId)!;
      const nowIso = h.clock.now().toISOString();
      const futureIso = new Date(h.clock.now().getTime() + 60_000).toISOString();
      runForOutcome.coordination!.assignments.push({
        assignmentId: syntheticAssignId,
        kind: 'work',
        runId: setup.runId,
        scopeId: 'scope',
        taskId: measureTaskId,
        attempt: 0,
        credentialId: 'contributor',
        userId: 'user-a',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: setup.workerSession.sessionId,
        generation: setup.workerSession.generation,
        memberId: 'synthetic-member',
        workspaceId: workspace.id,
        tokenHash: hash(syntheticToken),
        processInstanceId: 'worker-proc-synthetic',
        leaseRevision: 0,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: futureIso,
        renewBy: futureIso,
        noProgressDeadlineAt: futureIso,
        continuousDeadlineAt: futureIso,
        state: 'active',
        requiredChecks: ['test'],
        createdAt: nowIso,
        updatedAt: nowIso,
        invitationMessageId: syntheticInviteId,
      });
      h.store.putSharedRun(runForOutcome);
      const oldMeasureState = h.store.getTask(tenant, measureTaskId)!;
      h.store.updateTask({ ...oldMeasureState, state: 'claimed', claimedBy: 'synthetic-member' });
      const blockedCompletion = await h.request(
        'outcome',
        {
          ...envelope('measure-complete-blocked'),
          runId: setup.runId,
          sessionId: setup.workerSession.sessionId,
          generation: setup.workerSession.generation,
          taskId: measureTaskId,
          assignmentId: syntheticAssignId,
          attempt: 0,
          token: syntheticToken,
          processInstanceId: 'worker-proc-synthetic',
          outcome: 'completed',
          sourceDigest: srcDigest,
          evidenceDigest: evDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
          artifacts: [
            {
              kind: 'source',
              uri: `${artifactOrigin}/src.json`,
              digest: srcDigest,
              shareWithTaskIds: [measureTaskId],
            },
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/ev.json`,
              digest: evDigest,
              shareWithTaskIds: [measureTaskId],
            },
          ],
        },
        tokens.contributor,
      );
      expect(blockedCompletion.status).toBe(403);
      expect(h.store.getSharedRun(tenant, setup.runId)?.coordination?.outcomes).toHaveLength(0);
      // Restore clean non-claimed blocked state before continuing source-1 E2E flow.
      const cleanRun = h.store.getSharedRun(tenant, setup.runId)!;
      cleanRun.coordination!.assignments = cleanRun.coordination!.assignments.filter(
        (a) => a.assignmentId !== syntheticAssignId,
      );
      h.store.putSharedRun(cleanRun);
      h.store.updateTask({ ...oldMeasureState, state: 'blocked', claimedBy: null });

      // Ordinary source task on the SAME opted-in scope works end-to-end:
      // claim -> complete -> independent review -> fencing -> review cap (3).
      const completeSourceAttempt = async (attemptIdx: number) => {
        const claimed = await setup.claimWork(sourceTaskId, `source-claim-${attemptIdx}`);
        expect(claimed.status).toBe(200);
        const assign = claimed.body as Record<string, unknown>;
        expect(assign).not.toHaveProperty('deliveryMode');
        expect(assign).not.toHaveProperty('evidenceOnlyDeclaration');
        const digestForAttempt = hash(`source-v${attemptIdx}`);
        const evForAttempt = hash(`ev-v${attemptIdx}`);
        const done = await setup.harness.request(
          'outcome',
          {
            ...envelope(`source-complete-${attemptIdx}`),
            runId: setup.runId,
            sessionId: assign.sessionId,
            generation: assign.generation,
            taskId: sourceTaskId,
            assignmentId: assign.assignmentId,
            attempt: assign.attempt,
            token: assign.token,
            processInstanceId: assign.processInstanceId,
            outcome: 'completed',
            sourceDigest: digestForAttempt,
            evidenceDigest: evForAttempt,
            checks: [{ name: 'test', status: 'pass', evidenceDigest: evForAttempt }],
            artifacts: [
              {
                kind: 'source',
                uri: `${artifactOrigin}/src-${attemptIdx}.json`,
                digest: digestForAttempt,
                shareWithTaskIds: [sourceTaskId],
              },
              {
                kind: 'evidence',
                uri: `${artifactOrigin}/ev-${attemptIdx}.json`,
                digest: evForAttempt,
                shareWithTaskIds: [sourceTaskId],
              },
            ],
          },
          tokens.contributor,
        );
        expect(done.status).toBe(200);
        expect(done.body.state).toBe('awaiting_review');
        return { assign, sourceDigest: digestForAttempt };
      };

      const reviewSourceAttempt = async (
        attemptIdx: number,
        sourceDigest: string,
        decision: 'SHIP' | 'NEEDS_WORK',
      ) => {
        const invites = await setup.getInbox(
          setup.reviewerSession,
          'reviewer',
          tokens.other,
          `indep-review-inbox-${attemptIdx}`,
        );
        const invite = invites.find(
          (d) =>
            d.kind === 'review_available' && d.taskId === sourceTaskId && d.attempt === attemptIdx,
        );
        expect(invite).toBeDefined();
        // Same user cannot claim the independent review invitation.
        const selfClaim = await setup.harness.request(
          'claim',
          {
            ...envelope(`self-review-claim-${attemptIdx}`),
            runId: setup.runId,
            sessionId: setup.workerSession.sessionId,
            generation: setup.workerSession.generation,
            kind: 'review',
            taskId: sourceTaskId,
            expectedAttempt: attemptIdx,
            expectedSourceDigest: sourceDigest,
            processInstanceId: `self-review-proc-${attemptIdx}`,
            invitationMessageId: invite!.messageId,
          },
          tokens.contributor,
        );
        expect(selfClaim.status).toBe(403);

        const revClaim = await setup.harness.request(
          'claim',
          {
            ...envelope(`review-claim-${attemptIdx}`),
            runId: setup.runId,
            sessionId: setup.reviewerSession.sessionId,
            generation: setup.reviewerSession.generation,
            kind: 'review',
            taskId: sourceTaskId,
            expectedAttempt: attemptIdx,
            expectedSourceDigest: sourceDigest,
            processInstanceId: `review-proc-${attemptIdx}`,
            invitationMessageId: invite!.messageId,
          },
          tokens.other,
        );
        expect(revClaim.status).toBe(200);
        const revAssign = revClaim.body as Record<string, unknown>;
        const verdict = await setup.harness.request(
          'review',
          {
            ...envelope(`review-submit-${attemptIdx}`),
            runId: setup.runId,
            sessionId: revAssign.sessionId,
            generation: revAssign.generation,
            taskId: sourceTaskId,
            assignmentId: revAssign.assignmentId,
            attempt: attemptIdx,
            token: revAssign.token,
            processInstanceId: revAssign.processInstanceId,
            sourceDigest,
            evidenceDigest: hash(`review-ev-${attemptIdx}`),
            decision,
            feedback: `Attempt ${attemptIdx} verdict: ${decision}`,
          },
          tokens.other,
        );
        expect(verdict.status).toBe(200);
        return { revAssign, verdict };
      };

      const a0 = await completeSourceAttempt(0);

      // Independent reviewer rejects attempt 0 -> refreshReady retires the seeded
      // evidence_only work invite, and fenced old worker & old review lease cannot replay.
      const r0 = await reviewSourceAttempt(0, a0.sourceDigest, 'NEEDS_WORK');
      const afterRefresh = h.store.getSharedRun(tenant, setup.runId)!;
      expect(
        afterRefresh.coordination!.invitations.find((i) => i.messageId === syntheticInviteId)
          ?.state,
      ).toBe('retired');
      expect(h.store.getTask(tenant, measureTaskId)?.state).toBe('blocked');
      expect(h.store.getTask(tenant, sourceTaskId)).toMatchObject({ attempt: 1, state: 'ready' });
      const staleWorkerOutcome = await h.request(
        'outcome',
        {
          ...envelope('stale-worker-attempt-0'),
          runId: setup.runId,
          sessionId: a0.assign.sessionId,
          generation: a0.assign.generation,
          taskId: sourceTaskId,
          assignmentId: a0.assign.assignmentId,
          attempt: 0,
          token: a0.assign.token,
          processInstanceId: a0.assign.processInstanceId,
          outcome: 'failed',
          note: 'late stale result',
          evidenceDigest: hash('stale-worker-ev'),
        },
        tokens.contributor,
      );
      expect([403, 409]).toContain(staleWorkerOutcome.status);
      const staleReviewSubmit = await h.request(
        'review',
        {
          ...envelope('stale-review-attempt-0'),
          runId: setup.runId,
          sessionId: r0.revAssign.sessionId,
          generation: r0.revAssign.generation,
          taskId: sourceTaskId,
          assignmentId: r0.revAssign.assignmentId,
          attempt: 0,
          token: r0.revAssign.token,
          processInstanceId: r0.revAssign.processInstanceId,
          sourceDigest: a0.sourceDigest,
          evidenceDigest: hash('stale-rev-ev'),
          decision: 'SHIP',
          feedback: 'late stale ship',
        },
        tokens.other,
      );
      expect([403, 409]).toContain(staleReviewSubmit.status);

      // Attempts 1 and 2 hit reviewIterationCap=3 -> task transitions to needs_human.
      const a1 = await completeSourceAttempt(1);
      await reviewSourceAttempt(1, a1.sourceDigest, 'NEEDS_WORK');
      expect(h.store.getTask(tenant, sourceTaskId)).toMatchObject({ attempt: 2, state: 'ready' });

      const a2 = await completeSourceAttempt(2);
      await reviewSourceAttempt(2, a2.sourceDigest, 'NEEDS_WORK');
      expect(h.store.getTask(tenant, sourceTaskId)).toMatchObject({
        attempt: 3,
        state: 'needs_human',
      });
      expect(h.store.getTask(tenant, measureTaskId)?.state).toBe('blocked');
      expect(
        h.store.getTask(tenant, String(tasks.find((t) => t.key === 'integrate-1')!.taskId))?.state,
      ).toBe('blocked');
    });

    it('supports policy-approved reproduction declarations and independent source SHIP on the same opted-in scope', async () => {
      const setup = await setupScopeAndRun(kind, {
        policy: {
          ...syntheticPolicy,
          allowedCategories: ['reproduction'],
        },
      });
      h = setup.harness;

      const planned = await setup.submitPlan(
        [
          {
            key: 'repro-1',
            title: 'Synthetic reproduction',
            description: 'Policy-approved reproduction declaration',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: evidenceDeclaration({ category: 'reproduction' }),
          },
          {
            key: 'source-ship',
            title: 'Ordinary source task to ship',
            description: 'Independent SHIP on opted-in scope',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
          {
            key: 'integrate-repro',
            title: 'Integration task',
            description: 'Stays blocked behind unfulfilled reproduction declaration',
            dependsOn: ['repro-1', 'source-ship'],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
        ],
        'plan-repro-approved',
      );
      expect(planned.status).toBe(200);
      const tasks = planned.body.tasks as Array<Record<string, unknown>>;
      const reproView = tasks.find((t) => t.key === 'repro-1')!;
      const sourceShipId = String(tasks.find((t) => t.key === 'source-ship')!.taskId);
      const reproId = String(reproView.taskId);
      const integrateId = String(tasks.find((t) => t.key === 'integrate-repro')!.taskId);
      expect(reproView.deliveryMode).toBe('evidence_only');
      expect(reproView.evidenceOnlyDeclaration).toEqual(
        evidenceDeclaration({ category: 'reproduction' }),
      );
      expect(h.store.getTask(tenant, reproId)?.state).toBe('blocked');
      await expect(setup.claimWork(reproId, 'repro-claim-denied')).rejects.toThrow(
        /no work invitation found/,
      );

      // Complete and independently SHIP the ordinary source task on the same opted-in scope.
      const srcClaim = await setup.claimWork(sourceShipId, 'ship-source-claim');
      expect(srcClaim.status).toBe(200);
      const srcAssign = srcClaim.body as Record<string, unknown>;
      const srcDigest = hash('ship-source-digest');
      const evDigest = hash('ship-source-evidence');
      const srcDone = await h.request(
        'outcome',
        {
          ...envelope('ship-source-complete'),
          runId: setup.runId,
          sessionId: srcAssign.sessionId,
          generation: srcAssign.generation,
          taskId: sourceShipId,
          assignmentId: srcAssign.assignmentId,
          attempt: 0,
          token: srcAssign.token,
          processInstanceId: srcAssign.processInstanceId,
          outcome: 'completed',
          sourceDigest: srcDigest,
          evidenceDigest: evDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
          artifacts: [
            {
              kind: 'source',
              uri: `${artifactOrigin}/ship-src.json`,
              digest: srcDigest,
              shareWithTaskIds: [sourceShipId],
            },
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/ship-ev.json`,
              digest: evDigest,
              shareWithTaskIds: [sourceShipId],
            },
          ],
        },
        tokens.contributor,
      );
      expect(srcDone.status).toBe(200);
      const revInvites = await setup.getInbox(
        setup.reviewerSession,
        'reviewer',
        tokens.other,
        'ship-rev-inbox',
      );
      const revInvite = revInvites.find(
        (d) => d.kind === 'review_available' && d.taskId === sourceShipId,
      )!;
      expect(revInvite).toBeDefined();
      const revClaim = await h.request(
        'claim',
        {
          ...envelope('ship-rev-claim'),
          runId: setup.runId,
          sessionId: setup.reviewerSession.sessionId,
          generation: setup.reviewerSession.generation,
          kind: 'review',
          taskId: sourceShipId,
          expectedAttempt: 0,
          expectedSourceDigest: srcDigest,
          processInstanceId: 'ship-rev-proc',
          invitationMessageId: revInvite.messageId,
        },
        tokens.other,
      );
      expect(revClaim.status).toBe(200);
      const revAssign = revClaim.body as Record<string, unknown>;
      const shipped = await h.request(
        'review',
        {
          ...envelope('ship-rev-submit'),
          runId: setup.runId,
          sessionId: revAssign.sessionId,
          generation: revAssign.generation,
          taskId: sourceShipId,
          assignmentId: revAssign.assignmentId,
          attempt: 0,
          token: revAssign.token,
          processInstanceId: revAssign.processInstanceId,
          sourceDigest: srcDigest,
          evidenceDigest: hash('ship-verdict-ev'),
          decision: 'SHIP',
          feedback: 'Approved independently on opted-in scope',
        },
        tokens.other,
      );
      expect(shipped.status).toBe(200);
      expect(shipped.body.state).toBe('accepted');
      // Reproduction declaration remains blocked with no work lease; integration remains blocked.
      expect(h.store.getTask(tenant, reproId)?.state).toBe('blocked');
      expect(h.store.getTask(tenant, integrateId)?.state).toBe('blocked');
    });

    it('enforces pinned policy in change_amend (allows approved, rejects unapproved) even after scope edits', async () => {
      const setup = await setupScopeAndRun(kind, {
        policy: {
          ...syntheticPolicy,
          allowedCategories: ['measurement'],
        },
      });
      h = setup.harness;

      const planned = await setup.submitPlan(
        [
          {
            key: 'base',
            title: 'Base source task',
            description: 'Initial base task',
            dependsOn: [],
            substantial: false,
            integration: true,
            role: 'worker',
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
          },
        ],
        'plan-amend-base',
      );
      expect(planned.status).toBe(200);
      const baseTaskId = String((planned.body.tasks as Array<Record<string, unknown>>)[0]!.taskId);

      // Tamper with scope policy AFTER run admission/planning
      const tamperedScope = await h.request('scope_put', {
        ...scopeInput('scope-tamper'),
        expectedRevision: 1,
        evidenceOnlyPolicy: {
          ...syntheticPolicy,
          enabled: false,
        },
      });
      expect(tamperedScope.status).toBe(200);

      const cr = await h.request(
        'change_request',
        {
          ...envelope('cr-amend'),
          runId: setup.runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Need prerequisite check',
            affectedTaskIds: [baseTaskId],
            evidenceDigest: hash('cr-ev'),
          },
        },
        tokens.operator,
      );
      expect(cr.status).toBe(200);
      const changeRequestId = String(cr.body.requestId);
      const statusNow = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status-amend',
          runId: setup.runId,
        })
      ).body as { revision: number };
      const design = setup.planClaim.designAuthorization as {
        manifestDigest: string;
        receiptId: string;
        registryRevision: number;
      };

      const badAmend = await h.request(
        'change_amend',
        {
          ...envelope('amend-bad-cat'),
          runId: setup.runId,
          changeRequestId,
          sessionId: setup.planClaim.sessionId,
          generation: setup.planClaim.generation,
          assignmentId: setup.planClaim.assignmentId,
          token: setup.planClaim.token,
          processInstanceId: setup.planClaim.processInstanceId,
          planningAttempt: setup.planClaim.planningAttempt,
          expectedRevision: statusNow.revision,
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          newTasks: [
            {
              key: 'bad-repro',
              title: 'Disallowed repro',
              description: 'Not in pinned allowedCategories',
              dependsOn: [],
              substantial: false,
              integration: false,
              role: 'worker',
              capabilities: ['typescript'],
              reviewCapabilities: ['typescript'],
              deliveryMode: 'evidence_only',
              evidenceOnlyDeclaration: evidenceDeclaration({ category: 'reproduction' }),
            },
          ],
          addDependencies: [{ taskId: baseTaskId, dependsOn: ['bad-repro'] }],
        },
        tokens.contributor,
      );
      expect(badAmend.status).toBe(403);

      const goodAmend = await h.request(
        'change_amend',
        {
          ...envelope('amend-good'),
          runId: setup.runId,
          changeRequestId,
          sessionId: setup.planClaim.sessionId,
          generation: setup.planClaim.generation,
          assignmentId: setup.planClaim.assignmentId,
          token: setup.planClaim.token,
          processInstanceId: setup.planClaim.processInstanceId,
          planningAttempt: setup.planClaim.planningAttempt,
          expectedRevision: statusNow.revision,
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          newTasks: [
            {
              key: 'approved-measure',
              title: 'Approved measurement prereq',
              description: 'Matches pinned policy even after scope was disabled',
              dependsOn: [],
              substantial: false,
              integration: false,
              role: 'worker',
              capabilities: ['typescript'],
              reviewCapabilities: ['typescript'],
              deliveryMode: 'evidence_only',
              evidenceOnlyDeclaration: evidenceDeclaration({ category: 'measurement' }),
            },
          ],
          addDependencies: [{ taskId: baseTaskId, dependsOn: ['approved-measure'] }],
        },
        tokens.contributor,
      );
      expect(goodAmend.status).toBe(200);
      const amended = (goodAmend.body.tasks as Array<Record<string, unknown>>).find(
        (t) => t.key === 'approved-measure',
      )!;
      expect(amended.deliveryMode).toBe('evidence_only');
      expect(amended.evidenceOnlyDeclaration).toEqual(
        evidenceDeclaration({ category: 'measurement' }),
      );
      const amendedTaskId = String(amended.taskId);
      expect(h.store.getTask(tenant, amendedTaskId)?.state).toBe('blocked');
      expect(
        h.store
          .getSharedRun(tenant, setup.runId)!
          .coordination!.invitations.filter(
            (i) => i.taskId === amendedTaskId && i.kind === 'work' && i.state !== 'retired',
          ),
      ).toEqual([]);
      await expect(setup.claimWork(amendedTaskId, 'amended-claim-denied')).rejects.toThrow(
        /no work invitation found/,
      );
    });
  },
);
