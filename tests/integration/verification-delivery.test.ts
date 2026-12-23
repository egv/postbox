import { createHash, generateKeyPairSync, sign as ed25519Sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/http/app';
import { loadConfig } from '../../src/config/config';
import { buildServices } from '../../src/services/container';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { canonicalCrewPayload } from '../../src/store/store';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { PoolInvitesService } from '../../src/services/pool-invites';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import {
  POSTBOX_C3_WORK_CHECKS_PREFIX,
  POSTBOX_C3_WORK_CHECKS_Z_PREFIX,
  parseC3WorkChecksContext,
  SHARED_REPO_PATHS_ENV,
  buildVerificationAttestationPayload,
  computeVerificationEvidenceDigest,
  computeVerificationReprobeReceiptDigest,
} from '../../src/services/shared';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedVerificationJobGeneration,
  type SharedVerificationJobRecord,
  type SharedWaitingCandidateRecord,
  type VerificationCheckResult,
} from '../../src/domain/shared';
import { type PlacementConfig } from '../../src/domain/placement-rules';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  envelope,
  grantInput,
  hash,
  paths as sharedPaths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

let h: GitHubHarness | undefined;
let savedRepoPathsEnv: string | undefined;
const c3TempDirs: string[] = [];

afterEach(async () => {
  if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
  else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
  savedRepoPathsEnv = undefined;
  await h?.close();
  h = undefined;
  while (c3TempDirs.length > 0) {
    const dir = c3TempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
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

// ---------------------------------------------------------------------------
// C3 — Worker delivery recovery on preserved immutable candidate
// ---------------------------------------------------------------------------

const C3_SHA256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
function makeC3ApprovedManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { mode: 'synthetic', checkId };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: ['typescript'],
    resourceBounds: {
      timeoutMs: 10_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 32,
      maxOutputBytes: 16_384,
    },
    isolation: {
      network: 'none' as const,
      readOnlyInput: true as const,
      scratchMode: 'disposable_outside_checkout' as const,
      noGitMetadata: true as const,
      noHostCredentials: true as const,
      sandboxBoundary: C3_SANDBOX_ID,
    },
    expectedEvidence: [{ kind: 'synthetic_output', requiredDigests: ['log'] }],
    probeRef: 'synthetic-probe:v1',
    executorRef: C3_EXECUTOR_REF,
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}
const C3_CHECK_ID = 'synthetic.worker.check';
const C3_SECOND_CHECK_ID = 'synthetic.worker.extra';
const C3_EXECUTOR_REF = 'synthetic-executor:v1';
const C3_SANDBOX_ID = 'sandbox-boundary-1';
const C3_MANIFEST_1 = makeC3ApprovedManifest(C3_CHECK_ID);
const C3_MANIFEST_2 = makeC3ApprovedManifest(C3_SECOND_CHECK_ID);
const C3_MANIFESTS: Record<string, ApprovedProfileManifest> = {
  [C3_CHECK_ID]: C3_MANIFEST_1,
  [C3_SECOND_CHECK_ID]: C3_MANIFEST_2,
};

function c3Git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'C3 Test',
      GIT_AUTHOR_EMAIL: 'c3@example.invalid',
      GIT_COMMITTER_NAME: 'C3 Test',
      GIT_COMMITTER_EMAIL: 'c3@example.invalid',
    },
  }).trim();
}

function c3MakeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'postbox-c3-git-'));
  c3TempDirs.push(root);
  const workDir = join(root, 'work');
  const bareDir = join(root, 'bare.git');
  const bundleDir = join(root, 'vbundles');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(bundleDir, { mode: 0o700, recursive: true });

  c3Git(workDir, ['init', '-b', 'main']);
  writeFileSync(join(workDir, 'README.md'), 'base\n');
  c3Git(workDir, ['add', '.']);
  c3Git(workDir, ['commit', '-m', 'base']);
  const baseSha = c3Git(workDir, ['rev-parse', 'HEAD']);
  c3Git(workDir, ['clone', '--bare', workDir, bareDir]);
  c3Git(workDir, ['remote', 'add', 'origin', bareDir]);

  function makeCandidateCommit(files: Record<string, string>, message = 'candidate') {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(workDir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    c3Git(workDir, ['add', '.']);
    c3Git(workDir, ['commit', '-m', message]);
    const commitSha = c3Git(workDir, ['rev-parse', 'HEAD']);
    const treeSha = c3Git(workDir, ['rev-parse', `${commitSha}^{tree}`]);
    const changed = c3Git(workDir, [
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--no-renames',
      '--name-only',
      baseSha,
      commitSha,
    ])
      .split('\n')
      .filter(Boolean)
      .sort();
    const manifestFiles = changed.map((rel) => {
      const bytes = execFileSync('git', ['show', `${commitSha}:${rel}`], { cwd: workDir });
      return {
        path: rel,
        digest: C3_SHA256(bytes),
        mode: 'file' as const,
      };
    });
    const sourceDigest = C3_SHA256(
      canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: baseSha,
        files: manifestFiles,
      }),
    );
    const bundleFiles = Object.entries(files).map(([rel, content]) => ({
      path: rel,
      mode: 'file' as const,
      bytes: Buffer.from(content, 'utf8').toString('base64'),
    }));
    return { commitSha, treeSha, sourceDigest, bundleFiles, manifestFiles };
  }

  function makeTamperedCommitOnDifferentTree(rel: string, content: string) {
    c3Git(workDir, ['checkout', '-B', 'tampered', baseSha]);
    mkdirSync(join(workDir, rel, '..'), { recursive: true });
    writeFileSync(join(workDir, rel), content);
    c3Git(workDir, ['add', '.']);
    c3Git(workDir, ['commit', '-m', 'tampered']);
    const commitSha = c3Git(workDir, ['rev-parse', 'HEAD']);
    const treeSha = c3Git(workDir, ['rev-parse', `${commitSha}^{tree}`]);
    return { commitSha, treeSha };
  }

  function pushSha(commitSha: string, branch = 'postbox/task-1-a0') {
    c3Git(workDir, ['push', '--force', 'origin', `${commitSha}:refs/heads/${branch}`]);
  }

  return {
    root,
    workDir,
    bareDir,
    bundleDir,
    baseSha,
    makeCandidateCommit,
    makeTamperedCommitOnDifferentTree,
    pushSha,
  };
}

function c3VerificationPolicy(
  options: { includePathRule?: boolean; omitInputsDigest?: boolean } = {},
): PlacementConfig {
  return {
    policyVersion: '1.0.0',
    checks: {
      [C3_CHECK_ID]: {
        profileVersion: C3_MANIFEST_1.profileVersion,
        profileDigest: C3_MANIFEST_1.profileDigest,
        ...(options.omitInputsDigest ? {} : { inputsDigest: C3_MANIFEST_1.inputsDigest }),
        requiredCapabilities: ['typescript'],
      },
      [C3_SECOND_CHECK_ID]: {
        profileVersion: C3_MANIFEST_2.profileVersion,
        profileDigest: C3_MANIFEST_2.profileDigest,
        ...(options.omitInputsDigest ? {} : { inputsDigest: C3_MANIFEST_2.inputsDigest }),
        requiredCapabilities: ['typescript'],
      },
    },
    rules: [
      {
        id: 'c3-work',
        match: { labels: ['c3'], roles: ['dev'] },
        requireChecks: [C3_CHECK_ID],
      },
      ...(options.includePathRule === false
        ? []
        : [
            {
              id: 'c3-extra-path',
              match: { paths: ['src/extra.ts'], roles: ['dev' as const] },
              requireChecks: [C3_SECOND_CHECK_ID],
            },
          ]),
    ],
  };
}

function c3SignReport(params: {
  keyId: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  job: SharedVerificationJobRecord;
  generation: SharedVerificationJobGeneration;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  leaseToken: string;
  claimNonce: string;
  bundleDigest: string;
  nowMs: number;
  outcome: 'pass' | 'assertion_failure';
  reason: string;
  requestId: string;
}) {
  const evidence = [
    {
      kind: 'synthetic_output',
      digests: { log: C3_SHA256(`log-${params.job.jobId}-${params.outcome}`) },
    },
  ];
  const evidenceBundleDigest = computeVerificationEvidenceDigest(evidence);
  const result = {
    target: params.job.target,
    stage: params.job.stage,
    checkId: params.job.checkId,
    profileVersion: params.job.profileVersion,
    profileDigest: params.job.profileDigest,
    policyDigest: params.job.policyDigest,
    inputDigest: params.job.inputDigest,
    assignmentGeneration: params.generation.generation,
    requiredChecksDigest: params.job.requiredChecksDigest,
    evidenceDigest: evidenceBundleDigest,
    outcome: params.outcome,
    reason: params.reason,
  } as VerificationCheckResult;
  const reprobeCore = {
    probeDigest: C3_SHA256(`reprobe-${params.job.jobId}-${params.nowMs}`),
    probedAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 120_000).toISOString(),
    profileDigest: params.job.profileDigest,
    inputsDigest: params.job.inputsDigest,
    status: 'ready' as const,
    outcome: 'pass' as const,
    reason: 'verified_pass' as const,
    trusted: true,
  };
  const reprobe = {
    ...reprobeCore,
    receiptDigest: computeVerificationReprobeReceiptDigest(reprobeCore),
  };
  const issuedAt = new Date(params.nowMs).toISOString();
  const payload = buildVerificationAttestationPayload({
    jobId: params.job.jobId,
    generation: params.generation.generation,
    leaseId: params.generation.leaseId,
    nonce: params.claimNonce,
    result,
    inputsDigest: params.job.inputsDigest,
    inputBundleDigest: params.bundleDigest,
    reprobe,
    executorRef: C3_EXECUTOR_REF,
    sandboxBoundaryId: C3_SANDBOX_ID,
    environmentId: params.generation.environmentId,
    evidenceBundleDigest,
    issuedAt,
  });
  const canonicalBytes = Buffer.from(canonicalCrewPayload(payload), 'utf8');
  const attestation = {
    keyId: params.keyId,
    algorithm: 'ed25519' as const,
    nonce: params.claimNonce,
    issuedAt,
    executorRef: C3_EXECUTOR_REF,
    sandboxBoundaryId: C3_SANDBOX_ID,
    environmentId: params.generation.environmentId,
    inputBundleDigest: params.bundleDigest,
    reprobeReceiptDigest: reprobe.receiptDigest,
    evidenceBundleDigest,
    attestationDigest: C3_SHA256(canonicalBytes),
    signature: ed25519Sign(null, canonicalBytes, params.privateKey).toString('base64'),
  };
  return {
    ...envelope(params.requestId),
    runId: params.job.runId,
    sessionId: params.sessionId,
    sessionGeneration: params.sessionGeneration,
    processInstanceId: params.processInstanceId,
    jobId: params.job.jobId,
    generation: params.generation.generation,
    leaseId: params.generation.leaseId,
    token: params.leaseToken,
    result,
    reprobe,
    attestation,
    evidence,
  };
}

function c3Readiness(nowMs: number, checkIds: string[] = [C3_CHECK_ID, C3_SECOND_CHECK_ID]) {
  return checkIds.map((checkId) => {
    const manifest = C3_MANIFESTS[checkId]!;
    return {
      scopeId: 'scope',
      checkId,
      profileVersion: manifest.profileVersion,
      profileDigest: manifest.profileDigest,
      inputsDigest: manifest.inputsDigest,
      requiredCapabilities: ['typescript'],
      probedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 120_000).toISOString(),
      probeDigest: C3_SHA256(`probe-${checkId}-${nowMs}`),
    };
  });
}

async function setupC3Fixture(
  kind: 'memory' | 'sqlite',
  options: {
    optedIn?: boolean;
    includePathRule?: boolean;
    omitInputsDigest?: boolean;
    omitApprovedManifests?: boolean;
    hostAReadiness?: 'default' | 'empty';
    hostBReadiness?: 'default' | 'empty';
    hostBCheckIds?: string[];
    policyOverride?: PlacementConfig;
    omitHostAProtocol?: boolean;
  } = {},
) {
  const optedIn = options.optedIn !== false;
  const repo = c3MakeRepo();
  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo.bareDir}`;

  const harness = await githubHarness(kind);
  h = harness;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const verifierKeyId = 'c3-verifier-key-b';
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  Object.assign(harness.shared, {
    artifactOrigins: [artifactOrigin],
    approvedProfileManifests: options.omitApprovedManifests ? [] : [C3_MANIFEST_1, C3_MANIFEST_2],
    verifierKeys: [
      {
        keyId: verifierKeyId,
        publicKey: publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-b',
        hostId: 'host-b',
        allowedProfileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
        allowedSandboxBoundaryIds: [C3_SANDBOX_ID],
        expiresAt: new Date(harness.clock.now().getTime() + 86_400_000).toISOString(),
        revokedAt: null,
      },
    ],
  });

  // Grant upload rights to host A (tokens.contributor / pool) and read+execute rights to host B (tokens.other / pool-b)
  const uploadGrant = {
    enabled: true,
    stages: ['work'],
    checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
    profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
    allowBundleRead: false,
    allowBundleUpload: true,
  };
  const verifierGrant = {
    enabled: true,
    stages: ['work'],
    checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
    profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
    allowBundleRead: true,
    allowBundleUpload: false,
  };
  Object.assign(harness.shared.credentials[1]!, { verificationGrant: uploadGrant });
  Object.assign(harness.shared.credentials[2]!, { verificationGrant: verifierGrant });
  harness.shared.credentials[1]!.workspaces.push({ ...workspace, id: 'workspace-2' });
  harness.shared.credentials[1]!.maxConcurrent = 2;

  harness.issues[0]!.labels = [{ name: 'crew' }, { name: 'c3' }];

  const poolInvites = new PoolInvitesService({
    coordinatorUrl: 'http://127.0.0.1:4100',
    binaryBaseUrl: 'http://127.0.0.1:4100',
    clock: harness.clock,
    store: harness.store,
    bus: harness.services.bus,
    wakeup: harness.services.wakeup,
    shared: harness.shared,
    artifactDirectory: repo.bundleDir,
    verificationBundleRepoPath: () => repo.bareDir,
    verifyGitHubIdentity: async () => null,
  });

  const put = await harness.request('scope_put', {
    ...scopeInput(),
    ...(optedIn
      ? {
          verificationPolicy:
            options.policyOverride ??
            c3VerificationPolicy({
              includePathRule: options.includePathRule,
              omitInputsDigest: options.omitInputsDigest,
            }),
        }
      : {}),
  });
  expect(put.status).toBe(200);

  const admitted = await harness.admit();
  expect(admitted.status).toBe(200);
  const runId = String(admitted.body.runId);

  // Pin run git state to repo.baseSha
  harness.store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: runId,
    baseBranch: 'main',
    baseSha: repo.baseSha,
    integrationBranch: `postbox/run-${runId}`,
    integrationSha: repo.baseSha,
    updatedAt: harness.clock.now().toISOString(),
  });

  await harness.request(
    'grant_put',
    {
      ...grantInput(),
      workspaces: [workspace, { ...workspace, id: 'workspace-2' }],
      maxConcurrent: 2,
      ...(optedIn ? { verificationGrant: uploadGrant } : {}),
    },
    tokens.contributor,
  );
  await harness.request(
    'grant_put',
    {
      ...grantInput('grant-b'),
      poolId: 'pool-b',
      roles: ['worker', 'reviewer'],
      workspaces: [{ ...workspace, id: 'workspace-b' }],
      ...(optedIn ? { verificationGrant: verifierGrant } : {}),
    },
    tokens.other,
  );

  const nowMs = harness.clock.now().getTime();
  // Host A has NO verification readiness for the required worker checks (missing facility on A),
  // but opts into verification-jobs-v1.
  const hostAReg = await harness.request(
    'host_register',
    {
      ...registerInput(),
      workspaceIds: [workspace.id, 'workspace-2'],
      maxConcurrent: 2,
      ...(optedIn
        ? {
            ...(options.omitHostAProtocol
              ? {}
              : { protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1] }),
            readiness: options.hostAReadiness === 'empty' ? [] : c3Readiness(nowMs),
          }
        : {}),
    },
    tokens.contributor,
  );
  expect(hostAReg.status).toBe(200);
  const hostASession = hostAReg.body as { sessionId: string; generation: number };

  const hostBReg = await harness.request(
    'host_register',
    {
      ...registerInput('register-b'),
      hostId: 'host-b',
      agentId: 'agent-b',
      roles: ['worker', 'reviewer'],
      workspaceIds: ['workspace-b'],
      ...(optedIn
        ? {
            protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
            readiness:
              options.hostBReadiness === 'empty' ? [] : c3Readiness(nowMs, options.hostBCheckIds),
          }
        : {}),
    },
    tokens.other,
  );
  expect(hostBReg.status).toBe(200);
  const hostBSession = hostBReg.body as { sessionId: string; generation: number };

  const planInbox = (
    await harness.request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'c3-plan-inbox',
        scopeId: 'scope',
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        role: 'planner',
        limit: 100,
        waitMs: 0,
      },
      tokens.contributor,
    )
  ).body as { deliveries: Array<Record<string, unknown>> };
  const planInvite = planInbox.deliveries[0]!;
  const planClaim = (
    await harness.request(
      'claim',
      {
        ...envelope('c3-plan-claim'),
        runId,
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        kind: 'planning',
        processInstanceId: 'planner-proc',
        invitationMessageId: planInvite.messageId,
        expectedPlanningAttempt: planInvite.planningAttempt,
        designReviewReceiptId: 'design',
      },
      tokens.contributor,
    )
  ).body as Record<string, unknown>;
  const statusNow = (
    await harness.request('status', { contractVersion: '1.0', correlationId: 'c3-st', runId })
  ).body as { revision: number };
  const design = planClaim.designAuthorization as {
    manifestDigest: string;
    receiptId: string;
    registryRevision: number;
  };
  const planRes = await harness.request(
    'plan',
    {
      ...envelope('c3-plan'),
      runId,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      assignmentId: planClaim.assignmentId,
      token: planClaim.token,
      processInstanceId: planClaim.processInstanceId,
      planningAttempt: planClaim.planningAttempt,
      expectedRevision: statusNow.revision,
      designManifestDigest: design.manifestDigest,
      designReviewReceiptId: design.receiptId,
      expectedDesignRegistryRevision: design.registryRevision,
      tasks: [
        {
          key: 'impl',
          title: 'Implement C3 feature',
          description: 'Synthetic C3 task',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
        },
      ],
    },
    tokens.contributor,
  );
  expect(planRes.status).toBe(200);
  const taskId = String((planRes.body.tasks as Array<Record<string, unknown>>)[0]!.taskId);

  async function claimWork(
    session: { sessionId: string; generation: number },
    bearer: string,
    requestId: string,
    processInstanceId = 'worker-proc-a',
  ) {
    const inboxRes = await harness.request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: `inbox-${requestId}`,
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        role: 'worker',
        limit: 100,
        waitMs: 0,
      },
      bearer,
    );
    const deliveries = (inboxRes.body as { deliveries: Array<Record<string, unknown>> }).deliveries;
    const inv = deliveries.find((d) => d.kind === 'work_available' && d.taskId === taskId);
    if (!inv) return { status: 404, body: { error: 'no work invitation found' }, inv: undefined };
    const claimRes = await harness.request(
      'claim',
      {
        ...envelope(requestId),
        runId,
        sessionId: session.sessionId,
        generation: session.generation,
        kind: 'work',
        taskId,
        expectedAttempt: inv.attempt,
        processInstanceId,
        invitationMessageId: inv.messageId,
      },
      bearer,
    );
    return { ...claimRes, inv };
  }

  async function uploadBundle(
    assignment: Record<string, unknown>,
    candidate: ReturnType<typeof repo.makeCandidateCommit>,
    overrides: Record<string, unknown> = {},
  ) {
    return poolInvites.uploadVerificationBundle(tokens.contributor, {
      scopeId: 'scope',
      runId,
      taskId,
      attempt: assignment.attempt,
      sessionId: assignment.sessionId,
      generation: assignment.generation,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      baseSha: repo.baseSha,
      commitSha: candidate.commitSha,
      treeSha: candidate.treeSha,
      sourceDigest: candidate.sourceDigest,
      files: candidate.bundleFiles,
      deletions: [],
      ...overrides,
    });
  }

  async function callVerificationHttp(endpoint: string, body: unknown, token: string) {
    const response = await harness.app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      payload: JSON.stringify(body),
    });
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  }

  async function verifyAllWorkJobsOnHostB(
    expectedTransferKey: string,
    bundleDigest: string,
    outcome: 'pass' | 'assertion_failure',
    reason: string,
  ) {
    const vinbox = await callVerificationHttp(
      '/v1/shared/verification/inbox',
      {
        ...envelope('c3-vinbox-b'),
        scopeId: 'scope',
        runId,
        sessionId: hostBSession.sessionId,
        sessionGeneration: hostBSession.generation,
      },
      tokens.other,
    );
    if (vinbox.status !== 200)
      throw new Error('vinbox failed: ' + vinbox.status + ' ' + JSON.stringify(vinbox.body));
    expect(vinbox.status).toBe(200);
    const items = (vinbox.body as { items: Array<Record<string, unknown>> }).items;
    expect(items.length).toBeGreaterThan(0);
    const reports: Array<Record<string, unknown>> = [];
    for (const item of items) {
      const claimRes = await callVerificationHttp(
        '/v1/shared/verification/claim',
        {
          ...envelope(`c3-vclaim-${String(item.checkId)}`),
          runId,
          scopeId: 'scope',
          sessionId: hostBSession.sessionId,
          sessionGeneration: hostBSession.generation,
          processInstanceId: 'verifier-proc-b',
          jobId: item.jobId,
          expectedEligibilityGeneration: item.eligibilityGeneration,
        },
        tokens.other,
      );
      expect(claimRes.status).toBe(200);
      const vclaim = claimRes.body as Record<string, unknown>;
      expect(vclaim.transferKey).toBe(expectedTransferKey);

      const job = harness.store
        .getSharedRun(tenant, runId)!
        .coordination!.verificationJobs!.find((j) => j.jobId === String(item.jobId))!;
      const gen = job.generations.find((g) => g.generation === Number(vclaim.generation))!;

      const reportPayload = c3SignReport({
        keyId: verifierKeyId,
        privateKey,
        job,
        generation: gen,
        sessionId: hostBSession.sessionId,
        sessionGeneration: hostBSession.generation,
        processInstanceId: 'verifier-proc-b',
        leaseToken: String(vclaim.token),
        claimNonce: String(vclaim.claimNonce),
        bundleDigest,
        nowMs: harness.clock.now().getTime(),
        outcome,
        reason,
        requestId: `c3-vreport-${String(item.checkId)}`,
      });
      const repRes = await callVerificationHttp(
        '/v1/shared/verification/report',
        reportPayload,
        tokens.other,
      );
      expect(repRes.status).toBe(200);
      reports.push(repRes.body as Record<string, unknown>);
    }
    return reports;
  }

  return {
    harness,
    repo,
    poolInvites,
    runId,
    taskId,
    hostASession,
    hostBSession,
    verifierKeyId,
    privateKey,
    callVerificationHttp,
    claimWork,
    uploadBundle,
    verifyAllWorkJobsOnHostB,
  };
}

describe.each(['memory', 'sqlite'] as const)('C3 worker delivery recovery on %s', (kind) => {
  it('defers on missing host A facility, verifies on host B, resumes original assignment without new edits/commits, completes to pending independent review (NOT SHIP)', async () => {
    const fx = await setupC3Fixture(kind);
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-work-claim-1');
    expect(initialClaim.status).toBe(200);
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const originalAssignmentId = String(assignmentA.assignmentId);
    const originalToken = String(assignmentA.token);
    const originalMemberId = String(assignmentA.memberId);

    // Candidate includes src/extra.ts so path-based monotonic rule adds C3_SECOND_CHECK_ID
    const candidate = fx.repo.makeCandidateCommit({
      'src/feature.ts': 'export const c3 = 1;\n',
      'src/extra.ts': 'export const extra = 2;\n',
    });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    // Phase 1: host A defers verification (lost-response replay also verified!)
    const deferPayload = {
      ...envelope('c3-defer-1'),
      runId: fx.runId,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      taskId: fx.taskId,
      assignmentId: originalAssignmentId,
      attempt: 0,
      token: originalToken,
      processInstanceId: String(assignmentA.processInstanceId),
      outcome: 'deferred_verification',
      baseSha: fx.repo.baseSha,
      commitSha: candidate.commitSha,
      treeSha: candidate.treeSha,
      sourceDigest: candidate.sourceDigest,
      evidenceDigest: uploaded.bundleDigest,
      transferKey: uploaded.transferKey,
      unavailableCheckIds: [C3_CHECK_ID],
    };
    const deferRes = await fx.harness.request('outcome', deferPayload, tokens.contributor);
    expect(deferRes.status).toBe(200);
    const deferReplay = await fx.harness.request('outcome', deferPayload, tokens.contributor);
    expect(deferReplay.status).toBe(200);
    expect(deferReplay.body).toEqual(deferRes.body);

    const afterDefer = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    const deferredAssignment = afterDefer.coordination!.assignments.find(
      (a) => a.assignmentId === originalAssignmentId,
    )!;
    expect(deferredAssignment.state).toBe('waiting_verification');
    expect(afterDefer.waitReason).toBe('waiting_on_verification_checks');
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('blocked');
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.attempt).toBe(0);
    expect(afterDefer.coordination!.outcomes).toHaveLength(0);
    expect(afterDefer.coordination!.invitations.filter((i) => i.kind === 'review')).toHaveLength(0);

    const waiting = (
      afterDefer.coordination as { waitingCandidates?: SharedWaitingCandidateRecord[] }
    ).waitingCandidates!;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({
      originalAssignmentId,
      originalProducerMemberId: originalMemberId,
      taskId: fx.taskId,
      workAttempt: 0,
      baseSha: fx.repo.baseSha,
      commitSha: candidate.commitSha,
      treeSha: candidate.treeSha,
      sourceDigest: candidate.sourceDigest,
      transferKey: uploaded.transferKey,
      resumeState: 'waiting_checks',
    });
    // Both base-pinned and path-triggered work checks must be created monotonically
    expect(waiting[0]!.verificationJobIds).toHaveLength(2);

    // Old lease token is revoked immediately
    const lateRenew = await fx.harness.request(
      'lease_renew',
      {
        ...envelope('c3-late-renew'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        kind: 'work',
        assignmentId: originalAssignmentId,
        taskId: fx.taskId,
        attempt: 0,
        token: originalToken,
        processInstanceId: String(assignmentA.processInstanceId),
        expectedLeaseRevision: 0,
        renewSequence: 1,
        progressSequence: 0,
        processState: 'running',
      },
      tokens.contributor,
    );
    expect(lateRenew.status).toBe(409);

    // Waiting assignment is NOT swept to suspect or quarantined even past lease expiry
    fx.harness.clock.advanceMs(65_000);
    fx.harness.services.shared!.webhooks.runOnce();
    // Re-register host A & host B after the 65s clock advance (proves reconnect-safe resume too)
    const hbMs = fx.harness.clock.now().getTime();
    const reRegA = await fx.harness.request(
      'host_register',
      {
        ...registerInput('register-a-2'),
        workspaceIds: [workspace.id, 'workspace-2'],
        maxConcurrent: 2,
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: c3Readiness(hbMs),
      },
      tokens.contributor,
    );
    expect(reRegA.status).toBe(200);
    Object.assign(fx.hostASession, reRegA.body);
    const reRegB = await fx.harness.request(
      'host_register',
      {
        ...registerInput('register-b-2'),
        hostId: 'host-b',
        agentId: 'agent-b',
        roles: ['worker', 'reviewer'],
        workspaceIds: ['workspace-b'],
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: c3Readiness(hbMs),
      },
      tokens.other,
    );
    expect(reRegB.status).toBe(200);
    Object.assign(fx.hostBSession, reRegB.body);
    const afterSweep = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    expect(
      afterSweep.coordination!.assignments.find((a) => a.assignmentId === originalAssignmentId)
        ?.state,
    ).toBe('waiting_verification');
    expect(
      afterSweep.coordination!.quarantines.some((q) => q.assignmentId === originalAssignmentId),
    ).toBe(false);

    // Phase 2: Alternate host B completes both work side jobs against the exact bundle
    const reports = await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    expect(reports).toHaveLength(2);

    // NO synthesized outcome, completion, or review invitation yet!
    const afterChecks = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    const wcAfterPass = (
      afterChecks.coordination as { waitingCandidates?: SharedWaitingCandidateRecord[] }
    ).waitingCandidates![0]!;
    expect(wcAfterPass.resumeState).toBe('checks_passed');
    expect(afterChecks.coordination!.outcomes).toHaveLength(0);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('blocked');
    expect(afterChecks.coordination!.invitations.filter((i) => i.kind === 'review')).toHaveLength(
      0,
    );

    // Non-original host B cannot claim producer-resume invitation
    const hostBResumeAttempt = await fx.claimWork(
      fx.hostBSession,
      tokens.other,
      'c3-wrong-producer',
      'worker-proc-b',
    );
    expect(hostBResumeAttempt.status).toBe(404);

    // Phase 3: Original host A resumes SAME assignmentId with fresh token (idempotent claim replay!)
    const resumeInbox = await fx.harness.request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'c3-resume-inbox-a',
        scopeId: 'scope',
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        role: 'worker',
        limit: 100,
        waitMs: 0,
      },
      tokens.contributor,
    );
    const resumeInv = (
      resumeInbox.body as { deliveries: Array<Record<string, unknown>> }
    ).deliveries.find((d) => d.kind === 'work_available' && d.taskId === fx.taskId)!;
    expect(resumeInv).toBeDefined();

    const resumeClaimPayload = {
      ...envelope('c3-resume-claim-a'),
      runId: fx.runId,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      kind: 'work',
      taskId: fx.taskId,
      expectedAttempt: 0,
      processInstanceId: 'worker-proc-a-resumed',
      invitationMessageId: resumeInv.messageId,
    };
    const resumedClaim = await fx.harness.request('claim', resumeClaimPayload, tokens.contributor);
    expect(resumedClaim.status).toBe(200);
    const resumedReplay = await fx.harness.request('claim', resumeClaimPayload, tokens.contributor);
    expect(resumedReplay.status).toBe(200);
    expect(resumedReplay.body).toEqual(resumedClaim.body);

    const resumed = resumedClaim.body as Record<string, unknown>;
    expect(resumed.assignmentId).toBe(originalAssignmentId);
    expect(resumed.memberId).toBe(originalMemberId);
    expect(resumed.leaseRevision).toBe(1);
    expect(resumed.token).not.toBe(originalToken);

    // Push exact preserved candidate commit & run record_attempt (commit ancestry + tree + sourceDigest gate)
    fx.repo.pushSha(candidate.commitSha);
    const recorded = await fx.poolInvites.gitState(tokens.contributor, {
      ...envelope('c3-record-attempt'),
      scopeId: 'scope',
      runId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      assignmentId: originalAssignmentId,
      token: resumed.token,
      processInstanceId: resumed.processInstanceId,
      action: 'record_attempt',
      baseSha: fx.repo.baseSha,
      reviewedSha: candidate.commitSha,
      sourceDigest: candidate.sourceDigest,
    });
    expect(recorded.run?.baseSha).toBe(fx.repo.baseSha);

    // Complete original delivery with exact same SHA/tree/sourceDigest/workAttempt/producer
    const evidenceDigest = C3_SHA256('c3-final-evidence');
    const doneRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-complete-1'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: originalAssignmentId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        outcome: 'completed',
        sourceDigest: candidate.sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            kind: 'source',
            uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
            digest: candidate.sourceDigest,
            shareWithTaskIds: [fx.taskId],
          },
          {
            kind: 'evidence',
            uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
            digest: evidenceDigest,
            shareWithTaskIds: [fx.taskId],
          },
        ],
        verificationResults: reports.map((r) => r.acceptedResult),
      },
      tokens.contributor,
    );
    expect(doneRes.status).toBe(200);

    const finalRun = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('completed');
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.attempt).toBe(0);
    expect(finalRun.coordination!.outcomes).toHaveLength(1);
    expect(finalRun.coordination!.outcomes[0]!.assignmentId).toBe(originalAssignmentId);
    expect(finalRun.coordination!.outcomes[0]!.sourceDigest).toBe(candidate.sourceDigest);
    expect(finalRun.coordination!.reviewBindings).toHaveLength(0);
    const reviewInv = finalRun.coordination!.invitations.find(
      (i) => i.kind === 'review' && i.taskId === fx.taskId && i.state === 'active',
    );
    expect(reviewInv).toBeDefined();
    expect(reviewInv!.sourceDigest).toBe(candidate.sourceDigest);
  });

  it('keeps trusted assertion_failure on healthy alternate host B as genuine failure/rework (never retried as infra or converted to completion)', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-af-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({
      'src/feature.ts': 'export const broken = true;\n',
    });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-af-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);

    const reports = await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'assertion_failure',
      'assertion_failed',
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]!.state).toBe('assertion_failed');

    const afterFail = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    const wc = (afterFail.coordination as { waitingCandidates?: SharedWaitingCandidateRecord[] })
      .waitingCandidates![0]!;
    expect(wc.resumeState).toBe('checks_failed');
    expect(wc.failedJobIds).toHaveLength(1);
    expect(afterFail.coordination!.verificationJobs![0]!.recovery.replacementsUsed).toBe(0);

    // Host A resumes SAME assignmentId
    const resumeClaim = await fx.claimWork(
      fx.hostASession,
      tokens.contributor,
      'c3-af-resume',
      'worker-proc-a-af-resumed',
    );
    expect(resumeClaim.status).toBe(200);
    const resumed = resumeClaim.body as Record<string, unknown>;
    expect(resumed.assignmentId).toBe(assignmentA.assignmentId);

    // record_attempt and outcome: completed MUST be rejected for checks_failed!
    fx.repo.pushSha(candidate.commitSha);
    await expect(
      fx.poolInvites.gitState(tokens.contributor, {
        ...envelope('c3-af-record-attempt'),
        scopeId: 'scope',
        runId: fx.runId,
        taskId: fx.taskId,
        attempt: 0,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: resumed.assignmentId,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        action: 'record_attempt',
        baseSha: fx.repo.baseSha,
        reviewedSha: candidate.commitSha,
        sourceDigest: candidate.sourceDigest,
      }),
    ).rejects.toThrow();

    const fakePassEvidence = C3_SHA256('forged-pass');
    const forgedComplete = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-af-forged-complete'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: resumed.assignmentId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        outcome: 'completed',
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: fakePassEvidence,
        checks: [{ name: 'test', status: 'pass', evidenceDigest: fakePassEvidence }],
        artifacts: [
          {
            kind: 'source',
            uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
            digest: candidate.sourceDigest,
            shareWithTaskIds: [fx.taskId],
          },
          {
            kind: 'evidence',
            uri: `${artifactOrigin}/evidence/${fakePassEvidence}`,
            digest: fakePassEvidence,
            shareWithTaskIds: [fx.taskId],
          },
        ],
      },
      tokens.contributor,
    );
    expect(forgedComplete.status).toBeGreaterThanOrEqual(400);

    // Genuine failure outcome succeeds and preserves trusted assertion_failure evidence
    const failRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-af-fail-outcome'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: resumed.assignmentId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        outcome: 'failed',
        sourceDigest: candidate.sourceDigest,
        note: 'trusted assertion failure on alternate verifier host B',
        evidenceDigest: String(
          (reports[0]!.acceptedResult as Record<string, unknown>).evidenceDigest,
        ),
        verificationResults: [reports[0]!.acceptedResult],
      },
      tokens.contributor,
    );
    expect(failRes.status).toBe(200);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('failed');
    expect(
      fx.harness.store
        .getSharedRun(tenant, fx.runId)!
        .coordination!.invitations.filter((i) => i.kind === 'review'),
    ).toHaveLength(0);
  });

  it('rejects tampered SHA/tree/sourceDigest on resume push record_attempt and cannot complete original delivery', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-tamper-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const ok = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-tamper-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);

    await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const resumeClaim = await fx.claimWork(
      fx.hostASession,
      tokens.contributor,
      'c3-tamper-resume',
      'worker-proc-a-tamper',
    );
    expect(resumeClaim.status).toBe(200);
    const resumed = resumeClaim.body as Record<string, unknown>;

    // Push a tampered commit with different tree contents
    const tampered = fx.repo.makeTamperedCommitOnDifferentTree(
      'src/feature.ts',
      'export const evil = 999;\n',
    );
    fx.repo.pushSha(tampered.commitSha);

    // Tampered commit SHA rejected by record_attempt
    await expect(
      fx.poolInvites.gitState(tokens.contributor, {
        ...envelope('c3-tamper-record-sha'),
        scopeId: 'scope',
        runId: fx.runId,
        taskId: fx.taskId,
        attempt: 0,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: resumed.assignmentId,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        action: 'record_attempt',
        baseSha: fx.repo.baseSha,
        reviewedSha: tampered.commitSha,
        sourceDigest: candidate.sourceDigest,
      }),
    ).rejects.toThrow();

    // Even claiming the original commitSha when coordinator bare repo only has tampered commit fails closed
    await expect(
      fx.poolInvites.gitState(tokens.contributor, {
        ...envelope('c3-tamper-record-missing'),
        scopeId: 'scope',
        runId: fx.runId,
        taskId: fx.taskId,
        attempt: 0,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: resumed.assignmentId,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        action: 'record_attempt',
        baseSha: fx.repo.baseSha,
        reviewedSha: candidate.commitSha,
        sourceDigest: candidate.sourceDigest,
      }),
    ).rejects.toThrow();

    // outcome: completed also fails closed without verified taskAttemptGit matching candidate
    const evidenceDigest = C3_SHA256('tamper-evidence');
    const blockedComplete = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-tamper-complete'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: resumed.assignmentId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        outcome: 'completed',
        sourceDigest: candidate.sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            kind: 'source',
            uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
            digest: candidate.sourceDigest,
            shareWithTaskIds: [fx.taskId],
          },
          {
            kind: 'evidence',
            uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
            digest: evidenceDigest,
            shareWithTaskIds: [fx.taskId],
          },
        ],
      },
      tokens.contributor,
    );
    expect(blockedComplete.status).toBeGreaterThanOrEqual(400);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).not.toBe('completed');
  });

  it('keeps legacy non-opt-in worker delivery unchanged and rejects deferred_verification', async () => {
    const fx = await setupC3Fixture(kind, { optedIn: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-legacy-claim');
    expect(initialClaim.status).toBe(200);
    const assignmentA = initialClaim.body as Record<string, unknown>;

    // Legacy scope rejects deferred_verification
    const deferRejected = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-legacy-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: '1'.repeat(64),
        evidenceDigest: '2'.repeat(64),
        transferKey: 'legacy-key',
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRejected.status).toBe(403);

    // Normal legacy completion succeeds unchanged
    const sourceDigest = '3'.repeat(64);
    const evidenceDigest = '4'.repeat(64);
    const okRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-legacy-complete'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'completed',
        sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            kind: 'source',
            uri: `${artifactOrigin}/source/${sourceDigest}`,
            digest: sourceDigest,
            shareWithTaskIds: [fx.taskId],
          },
          {
            kind: 'evidence',
            uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
            digest: evidenceDigest,
            shareWithTaskIds: [fx.taskId],
          },
        ],
      },
      tokens.contributor,
    );
    expect(okRes.status).toBe(200);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('completed');
  });

  it('F1: rejects completion when only an unpushed pre-deferral TaskAttemptGit row exists and replays exact completed outcome', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f1-claim');
    expect(initialClaim.status).toBe(200);
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const f1 = 1;\n' });

    // Early unpushed record_attempt before deferral must fail closed when coordinator repo authority is configured
    await expect(
      fx.poolInvites.gitState(tokens.contributor, {
        ...envelope('c3-f1-early-record'),
        scopeId: 'scope',
        runId: fx.runId,
        taskId: fx.taskId,
        attempt: 0,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: assignmentA.assignmentId,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        action: 'record_attempt',
        baseSha: fx.repo.baseSha,
        reviewedSha: candidate.commitSha,
        sourceDigest: candidate.sourceDigest,
      }),
    ).rejects.toThrow();

    // Push synthetic commit and call REAL pre-deferral record_attempt before upload/deferral.
    fx.repo.pushSha(candidate.commitSha);
    await fx.poolInvites.gitState(tokens.contributor, {
      ...envelope('c3-f1-pre-defer-record'),
      scopeId: 'scope',
      runId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      assignmentId: assignmentA.assignmentId,
      token: assignmentA.token,
      processInstanceId: assignmentA.processInstanceId,
      action: 'record_attempt',
      baseSha: fx.repo.baseSha,
      reviewedSha: candidate.commitSha,
      sourceDigest: candidate.sourceDigest,
    });

    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f1-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);

    const reports = await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const resumedClaim = await fx.claimWork(
      fx.hostASession,
      tokens.contributor,
      'c3-f1-resume',
      'worker-proc-f1-resumed',
    );
    expect(resumedClaim.status).toBe(200);
    const resumed = resumedClaim.body as Record<string, unknown>;

    const evidenceDigest = C3_SHA256('f1-evidence');
    const completePayload = {
      ...envelope('c3-f1-complete'),
      runId: fx.runId,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      taskId: fx.taskId,
      assignmentId: resumed.assignmentId,
      attempt: 0,
      token: resumed.token,
      processInstanceId: resumed.processInstanceId,
      outcome: 'completed',
      sourceDigest: candidate.sourceDigest,
      evidenceDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest }],
      artifacts: [
        {
          kind: 'source',
          uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
          digest: candidate.sourceDigest,
          shareWithTaskIds: [fx.taskId],
        },
        {
          kind: 'evidence',
          uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
          digest: evidenceDigest,
          shareWithTaskIds: [fx.taskId],
        },
      ],
      verificationResults: reports.map((r) => r.acceptedResult),
    };
    const unpushedComplete = await fx.harness.request(
      'outcome',
      completePayload,
      tokens.contributor,
    );
    expect(unpushedComplete.status).toBeGreaterThanOrEqual(400);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).not.toBe('completed');

    // R3: pre-deferral record_attempt alone MUST NOT satisfy completion after resume.
    const noResumedRecord = await fx.harness.request(
      'outcome',
      completePayload,
      tokens.contributor,
    );
    expect(noResumedRecord.status).toBe(409);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).not.toBe('completed');

    // Validated resumed record_attempt binds the candidate; completion succeeds and exact replay matches.
    await fx.poolInvites.gitState(tokens.contributor, {
      ...envelope('c3-f1-resumed-record'),
      scopeId: 'scope',
      runId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      assignmentId: resumed.assignmentId,
      token: resumed.token,
      processInstanceId: resumed.processInstanceId,
      action: 'record_attempt',
      baseSha: fx.repo.baseSha,
      reviewedSha: candidate.commitSha,
      sourceDigest: candidate.sourceDigest,
    });
    const okComplete = await fx.harness.request('outcome', completePayload, tokens.contributor);
    expect(okComplete.status).toBe(200);
    const replayComplete = await fx.harness.request('outcome', completePayload, tokens.contributor);
    expect(replayComplete.status).toBe(200);
    expect(replayComplete.body).toEqual(okComplete.body);
  });

  it('F2: independently re-derives mandatory checks and validates accepted receipts/attestations/retained evidence on both gates', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f2-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const f2 = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f2-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
    const reports = await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const resumed = (
      await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f2-resume', 'worker-proc-f2-res')
    ).body as Record<string, unknown>;
    fx.repo.pushSha(candidate.commitSha);

    const evidenceDigest = C3_SHA256('f2-evidence');
    const makeRecordAttempt = (reqId: string) =>
      fx.poolInvites.gitState(tokens.contributor, {
        ...envelope(reqId),
        scopeId: 'scope',
        runId: fx.runId,
        taskId: fx.taskId,
        attempt: 0,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: resumed.assignmentId,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        action: 'record_attempt',
        baseSha: fx.repo.baseSha,
        reviewedSha: candidate.commitSha,
        sourceDigest: candidate.sourceDigest,
      });
    const makeComplete = (reqId: string) =>
      fx.harness.request(
        'outcome',
        {
          ...envelope(reqId),
          runId: fx.runId,
          sessionId: fx.hostASession.sessionId,
          generation: fx.hostASession.generation,
          taskId: fx.taskId,
          assignmentId: resumed.assignmentId,
          attempt: 0,
          token: resumed.token,
          processInstanceId: resumed.processInstanceId,
          outcome: 'completed',
          sourceDigest: candidate.sourceDigest,
          evidenceDigest,
          checks: [{ name: 'test', status: 'pass', evidenceDigest }],
          artifacts: [
            {
              kind: 'source',
              uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
              digest: candidate.sourceDigest,
              shareWithTaskIds: [fx.taskId],
            },
            {
              kind: 'evidence',
              uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
              digest: evidenceDigest,
              shareWithTaskIds: [fx.taskId],
            },
          ],
          verificationResults: reports.map((r) => r.acceptedResult),
        },
        tokens.contributor,
      );

    // (a) Expanding taskLabels[taskId].workChecks without changing policyDigest MUST fail BOTH gates
    const savedRun = structuredClone(fx.harness.store.getSharedRun(tenant, fx.runId)!);
    const expandedRun = structuredClone(savedRun);
    expandedRun.taskLabels[fx.taskId]!.workChecks = [C3_CHECK_ID, C3_SECOND_CHECK_ID];
    fx.harness.store.putSharedRun(expandedRun);
    await expect(makeRecordAttempt('c3-f2-ra-expanded')).rejects.toThrow();

    // Restore workChecks, record_attempt succeeds, then expand again -> outcome: completed MUST reject
    fx.harness.store.putSharedRun(structuredClone(savedRun));
    await makeRecordAttempt('c3-f2-ra-ok');
    fx.harness.store.putSharedRun(structuredClone(expandedRun));
    expect((await makeComplete('c3-f2-comp-expanded')).status).toBe(409);

    // (b) Stripping/staling accepted proofs (including R4 latestGeneration drift & missing signature/attestationDigest) MUST reject BOTH gates
    for (const mutateLabel of [
      'no-attestation',
      'no-evidence-ref',
      'no-result',
      'no-retained',
      'stale-latest-gen',
      'no-att-signature',
      'no-att-digest',
    ] as const) {
      const tampered = structuredClone(savedRun);
      const job = tampered.coordination!.verificationJobs![0]!;
      if (mutateLabel === 'no-attestation') delete job.acceptedAttestation;
      if (mutateLabel === 'no-evidence-ref') delete job.acceptedEvidenceRef;
      if (mutateLabel === 'no-result') delete job.acceptedResult;
      if (mutateLabel === 'no-retained') tampered.coordination!.verificationEvidence = [];
      if (mutateLabel === 'stale-latest-gen')
        job.latestGeneration = (job.acceptedGeneration ?? 1) + 1;
      if (mutateLabel === 'no-att-signature')
        delete (job.acceptedAttestation as { signature?: string }).signature;
      if (mutateLabel === 'no-att-digest')
        delete (job.acceptedAttestation as { attestationDigest?: string }).attestationDigest;
      fx.harness.store.putSharedRun(tampered);
      await expect(makeRecordAttempt(`c3-f2-ra-${mutateLabel}`)).rejects.toThrow();
      expect((await makeComplete(`c3-f2-comp-${mutateLabel}`)).status).toBe(409);
    }

    // (c) R3: Conflicting existing TaskAttemptGit reviewedSha MUST be rejected by record_attempt instead of overwritten
    fx.harness.store.putSharedRun(structuredClone(savedRun));
    const conflictingSha = '1'.repeat(40);
    fx.harness.store.upsertTaskAttemptGit({
      tenantId: tenant,
      crewRunId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      baseSha: fx.repo.baseSha,
      reviewedSha: conflictingSha,
      integratedSha: null,
      rescueRef: null,
      updatedAt: fx.harness.clock.now().toISOString(),
    });
    await expect(makeRecordAttempt('c3-f2-ra-conflict-sha')).rejects.toThrow();
    expect(fx.harness.store.getTaskAttemptGit(tenant, fx.runId, fx.taskId, 0)?.reviewedSha).toBe(
      conflictingSha,
    );
    expect((await makeComplete('c3-f2-comp-conflict-sha')).status).toBe(409);

    // Restore exact attempt git pin + valid run state -> resumed record_attempt & completion succeed
    fx.harness.store.upsertTaskAttemptGit({
      tenantId: tenant,
      crewRunId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      baseSha: fx.repo.baseSha,
      reviewedSha: candidate.commitSha,
      integratedSha: null,
      rescueRef: null,
      updatedAt: fx.harness.clock.now().toISOString(),
    });
    await makeRecordAttempt('c3-f2-ra-final');
    expect((await makeComplete('c3-f2-comp-ok')).status).toBe(200);
  });

  it('F4: enables split eligibility for opted-in work only when healthy alternate verifier exists and requires verification-jobs-v1 on resume', async () => {
    // Without healthy alternate verifier B, host A with empty readiness MUST get 404
    const fxNoB = await setupC3Fixture(kind, {
      includePathRule: false,
      hostAReadiness: 'empty',
      hostBReadiness: 'empty',
    });
    const denied = await fxNoB.claimWork(fxNoB.hostASession, tokens.contributor, 'c3-f4-no-b');
    expect(denied.status).toBe(404);
    await fxNoB.harness.close();
    h = undefined;

    // With healthy alternate verifier B, host A with empty readiness CAN claim initial work
    const fx = await setupC3Fixture(kind, {
      includePathRule: false,
      hostAReadiness: 'empty',
      hostBReadiness: 'default',
    });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f4-split');
    expect(initialClaim.status).toBe(200);
    const assignmentA = initialClaim.body as Record<string, unknown>;
    expect(String(assignmentA.context)).toContain(POSTBOX_C3_WORK_CHECKS_PREFIX);

    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const f4 = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f4-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
    await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );

    // Re-register host A WITHOUT verification-jobs-v1 -> resume invitation MUST NOT be eligible
    fx.harness.clock.advanceMs(1_000);
    const hbMs = fx.harness.clock.now().getTime();
    const downgradeA = await fx.harness.request(
      'host_register',
      {
        ...registerInput('c3-f4-downgrade'),
        workspaceIds: [workspace.id, 'workspace-2'],
        maxConcurrent: 2,
        readiness: c3Readiness(hbMs),
      },
      tokens.contributor,
    );
    expect(downgradeA.status).toBe(200);
    const downgradedSession = downgradeA.body as { sessionId: string; generation: number };
    const blockedResume = await fx.claimWork(
      downgradedSession,
      tokens.contributor,
      'c3-f4-downgraded-resume',
    );
    expect(blockedResume.status).toBe(404);

    // Re-register host A WITH verification-jobs-v1 -> resume succeeds
    const upgradeA = await fx.harness.request(
      'host_register',
      {
        ...registerInput('c3-f4-upgrade'),
        workspaceIds: [workspace.id, 'workspace-2'],
        maxConcurrent: 2,
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: [],
      },
      tokens.contributor,
    );
    expect(upgradeA.status).toBe(200);
    const upgradedSession = upgradeA.body as { sessionId: string; generation: number };
    const okResume = await fx.claimWork(
      upgradedSession,
      tokens.contributor,
      'c3-f4-upgraded-resume',
      'worker-proc-f4-res',
    );
    expect(okResume.status).toBe(200);
    expect((okResume.body as Record<string, unknown>).assignmentId).toBe(assignmentA.assignmentId);
  });

  it('F5: reconcile keeps deferred/checks_passed task blocked without ordinary work invitations and rejects fresh re-deferral after resume', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f5-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const f5 = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f5-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);

    // Reconcile immediately after deferral must NOT flip blocked task back to ready or emit ordinary work invite
    await fx.harness.request(
      'reconcile',
      { ...envelope('c3-f5-reconcile-1'), runId: fx.runId },
      tokens.operator,
    );
    const runAfterRec1 = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('blocked');
    expect(
      runAfterRec1.coordination!.invitations.filter(
        (i) => i.kind === 'work' && !i.waitingCandidateId && i.state !== 'retired',
      ),
    ).toHaveLength(0);

    await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    await fx.harness.request(
      'reconcile',
      { ...envelope('c3-f5-reconcile-2'), runId: fx.runId },
      tokens.operator,
    );
    const runAfterRec2 = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('blocked');
    expect(
      runAfterRec2.coordination!.invitations.filter(
        (i) => i.kind === 'work' && !i.waitingCandidateId && i.state !== 'retired',
      ),
    ).toHaveLength(0);
    expect(
      runAfterRec2.coordination!.invitations.filter(
        (i) => i.kind === 'work' && Boolean(i.waitingCandidateId) && i.state === 'active',
      ),
    ).toHaveLength(1);

    // Resumed producer attempting a fresh re-deferral MUST be rejected with 409
    const resumed = (
      await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f5-resume', 'worker-proc-f5-res')
    ).body as Record<string, unknown>;
    const reDefer = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f5-re-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: resumed.assignmentId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(reDefer.status).toBe(409);
  });

  it('F6: creates verification jobs atomically with waiting candidate and rejects conflicting evidenceDigest', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: true });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f6-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({
      'src/feature.ts': 'export const f6 = 1;\n',
      'src/extra.ts': 'export const extra6 = 2;\n',
    });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);

    // Conflicting evidenceDigest MUST return 409 and create 0 jobs
    const badDigest = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f6-bad-digest'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: '0'.repeat(64),
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(badDigest.status).toBe(409);
    expect(
      fx.harness.store.getSharedRun(tenant, fx.runId)!.coordination!.verificationJobs ?? [],
    ).toHaveLength(0);

    // Inject one-shot failure on store.updateTask -> MUST roll back all jobs (0 orphans!)
    const originalUpdateTask = fx.harness.store.updateTask.bind(fx.harness.store);
    let injected = true;
    fx.harness.store.updateTask = (task) => {
      if (injected && task.id === fx.taskId && task.state === 'blocked') {
        injected = false;
        throw new Error('injected updateTask failure');
      }
      return originalUpdateTask(task);
    };
    const failedDefer = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f6-atomic-fail'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    fx.harness.store.updateTask = originalUpdateTask;
    expect(failedDefer.status).toBeGreaterThanOrEqual(500);
    expect(fx.harness.store.getTask(tenant, fx.taskId)?.state).toBe('claimed');
    expect(
      fx.harness.store.getSharedRun(tenant, fx.runId)!.coordination!.verificationJobs ?? [],
    ).toHaveLength(0);
  });

  it('R2: rejects publish-capable resume claim when verifier key expires, retained evidence is removed, or workChecks grow before resume', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r2-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const r2 = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    expect(
      (
        await fx.harness.request(
          'outcome',
          {
            ...envelope('c3-r2-defer'),
            runId: fx.runId,
            sessionId: fx.hostASession.sessionId,
            generation: fx.hostASession.generation,
            taskId: fx.taskId,
            assignmentId: assignmentA.assignmentId,
            attempt: 0,
            token: assignmentA.token,
            processInstanceId: assignmentA.processInstanceId,
            outcome: 'deferred_verification',
            baseSha: fx.repo.baseSha,
            commitSha: candidate.commitSha,
            treeSha: candidate.treeSha,
            sourceDigest: candidate.sourceDigest,
            evidenceDigest: uploaded.bundleDigest,
            transferKey: uploaded.transferKey,
            unavailableCheckIds: [C3_CHECK_ID],
          },
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const savedRun = structuredClone(fx.harness.store.getSharedRun(tenant, fx.runId)!);

    // (a) Remove retained evidence before resume -> resume claim MUST reject
    const noEv = structuredClone(savedRun);
    noEv.coordination!.verificationEvidence = [];
    fx.harness.store.putSharedRun(noEv);
    expect(
      (await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r2-no-ev', 'proc-r2-1')).status,
    ).toBeGreaterThanOrEqual(400);

    // (b) Grow workChecks before resume -> resume claim MUST reject
    const grown = structuredClone(savedRun);
    grown.taskLabels[fx.taskId]!.workChecks = [C3_CHECK_ID, C3_SECOND_CHECK_ID];
    fx.harness.store.putSharedRun(grown);
    expect(
      (await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r2-grown', 'proc-r2-2')).status,
    ).toBeGreaterThanOrEqual(400);

    // (c) Expire verifier key before resume -> resume claim MUST reject
    fx.harness.store.putSharedRun(structuredClone(savedRun));
    const vKeys = (fx.harness.shared as unknown as { verifierKeys: Array<{ expiresAt: string }> })
      .verifierKeys;
    const savedExpiry = vKeys[0]!.expiresAt;
    vKeys[0]!.expiresAt = new Date(fx.harness.clock.now().getTime() - 1000).toISOString();
    expect(
      (await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r2-exp', 'proc-r2-3')).status,
    ).toBeGreaterThanOrEqual(400);

    // Restore -> resume claim succeeds
    vKeys[0]!.expiresAt = savedExpiry;
    expect(
      (await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r2-ok', 'proc-r2-4')).status,
    ).toBe(200);
  });

  it('R7: losslessly encodes 20 distinct accepted verification proofs inside the 8192-char resume context', async () => {
    const manyChecks = Array.from({ length: 20 }, (_, i) => `c3.many.check-${i}`);
    const manyManifests = manyChecks.map((id) => makeC3ApprovedManifest(id));
    const manyDigests = manyManifests.map((m) => m.profileDigest);
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const sharedObj = fx.harness.shared as unknown as {
      approvedProfileManifests: ApprovedProfileManifest[];
      verifierKeys: Array<{ allowedProfileDigests: string[] }>;
      credentials: Array<{ verificationGrant?: { checkIds: string[]; profileDigests: string[] } }>;
    };
    sharedObj.approvedProfileManifests = [...manyManifests];
    sharedObj.verifierKeys[0]!.allowedProfileDigests = [...manyDigests];
    for (const poolId of [fx.harness.shared.credentials[1]!.poolId!, 'pool-b']) {
      const g = fx.harness.store.getSharedGrant(tenant, 'scope', poolId);
      if (g?.verificationGrant) {
        fx.harness.store.putSharedGrant({
          ...g,
          verificationGrant: {
            ...g.verificationGrant,
            checkIds: [...manyChecks],
            profileDigests: [...manyDigests],
          },
        });
      }
    }
    for (const cred of sharedObj.credentials) {
      if (cred.verificationGrant) {
        cred.verificationGrant.checkIds = [...manyChecks];
        cred.verificationGrant.profileDigests = [...manyDigests];
      }
    }
    const { deriveEffectiveVerificationPolicy } = await import('../../src/domain/placement-rules');
    const manyPolicyConfig = {
      policyVersion: '1.0.0',
      checks: Object.fromEntries(
        manyManifests.map((m) => [
          m.checkId,
          {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: ['typescript'],
          },
        ]),
      ),
      rules: [
        {
          id: 'c3-many',
          match: { labels: ['c3'], roles: ['dev'] as Array<'dev'> },
          requireChecks: manyChecks,
        },
      ],
    };
    const scopeRec = fx.harness.store.getSharedScope(tenant, 'scope')!;
    fx.harness.store.putSharedScope({ ...scopeRec, verificationPolicy: manyPolicyConfig });
    const runRec = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    const pinnedMany = deriveEffectiveVerificationPolicy(manyPolicyConfig, { issueLabels: ['c3'] });
    runRec.effectiveVerificationPolicy = pinnedMany;
    runRec.taskLabels[fx.taskId]!.workChecks = [...manyChecks];
    fx.harness.store.putSharedRun(runRec);

    const nowMs = fx.harness.clock.now().getTime();
    fx.harness.clock.advanceMs(1000);
    const reRegB = await fx.harness.request(
      'host_register',
      {
        ...registerInput('r7-reg-b'),
        hostId: 'host-b',
        agentId: 'agent-b',
        roles: ['worker', 'reviewer'],
        workspaceIds: ['workspace-b'],
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: manyManifests.map((m) => ({
          scopeId: 'scope',
          checkId: m.checkId,
          profileVersion: m.profileVersion,
          profileDigest: m.profileDigest,
          inputsDigest: m.inputsDigest,
          requiredCapabilities: ['typescript'],
          probedAt: new Date(nowMs + 1000).toISOString(),
          expiresAt: new Date(nowMs + 121_000).toISOString(),
          probeDigest: C3_SHA256(`r7-probe-${m.checkId}`),
        })),
      },
      tokens.other,
    );
    expect(reRegB.status).toBe(200);
    fx.hostBSession.sessionId = String(reRegB.body.sessionId);
    fx.hostBSession.generation = Number(reRegB.body.generation);

    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-r7-claim');
    expect(initialClaim.status).toBe(200);
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const r7 = 20;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-r7-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: manyChecks,
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
    await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const resumedClaim = await fx.claimWork(
      fx.hostASession,
      tokens.contributor,
      'c3-r7-resume',
      'worker-proc-r7-resumed',
    );
    expect(resumedClaim.status).toBe(200);
    const ctx = 'context' in resumedClaim.body ? String(resumedClaim.body.context ?? '') : '';
    expect(ctx.length).toBeLessThanOrEqual(8192);
    const { parseC3ResumeContext } = await import('../../src/services/shared');
    const parsed = parseC3ResumeContext(ctx);
    expect(parsed).not.toBeNull();
    expect(parsed!.acceptedCheckProofs).toHaveLength(20);
    expect(new Set(parsed!.acceptedCheckProofs!.map((p) => p.checkId))).toEqual(
      new Set(manyChecks),
    );
  });

  it('F7: resolves omitted optional policy inputsDigest from approvedProfileManifests and fails closed when missing', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: true, omitInputsDigest: true });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f7-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({
      'src/feature.ts': 'export const f7 = 1;\n',
      'src/extra.ts': 'export const extra7 = 2;\n',
    });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f7-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
    const jobs = fx.harness.store.getSharedRun(tenant, fx.runId)!.coordination!.verificationJobs!;
    expect(jobs).toHaveLength(2);
    expect(jobs.find((j) => j.checkId === C3_CHECK_ID)?.inputsDigest).toBe(
      C3_MANIFEST_1.inputsDigest,
    );
    expect(jobs.find((j) => j.checkId === C3_SECOND_CHECK_ID)?.inputsDigest).toBe(
      C3_MANIFEST_2.inputsDigest,
    );

    const vinbox = await fx.callVerificationHttp(
      '/v1/shared/verification/inbox',
      {
        ...envelope('c3-f7-vinbox'),
        scopeId: 'scope',
        runId: fx.runId,
        sessionId: fx.hostBSession.sessionId,
        sessionGeneration: fx.hostBSession.generation,
      },
      tokens.other,
    );
    expect(vinbox.status).toBe(200);
    expect((vinbox.body as { items: unknown[] }).items).toHaveLength(2);
    await fx.harness.close();
    h = undefined;

    // Missing approved manifest with omitted inputsDigest MUST fail closed with 0 jobs created
    const fxMissing = await setupC3Fixture(kind, {
      includePathRule: false,
      omitInputsDigest: true,
      omitApprovedManifests: true,
      hostAReadiness: 'default',
    });
    const claimMissing = await fxMissing.claimWork(
      fxMissing.hostASession,
      tokens.contributor,
      'c3-f7-miss-claim',
    );
    const asgnMissing = claimMissing.body as Record<string, unknown>;
    const candMissing = fxMissing.repo.makeCandidateCommit({
      'src/feature.ts': 'export const f7m = 1;\n',
    });
    const upMissing = await fxMissing.uploadBundle(asgnMissing, candMissing);
    const deferMissing = await fxMissing.harness.request(
      'outcome',
      {
        ...envelope('c3-f7-miss-defer'),
        runId: fxMissing.runId,
        sessionId: fxMissing.hostASession.sessionId,
        generation: fxMissing.hostASession.generation,
        taskId: fxMissing.taskId,
        assignmentId: asgnMissing.assignmentId,
        attempt: 0,
        token: asgnMissing.token,
        processInstanceId: asgnMissing.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fxMissing.repo.baseSha,
        commitSha: candMissing.commitSha,
        treeSha: candMissing.treeSha,
        sourceDigest: candMissing.sourceDigest,
        evidenceDigest: upMissing.bundleDigest,
        transferKey: upMissing.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferMissing.status).toBe(409);
    expect(
      fxMissing.harness.store.getSharedRun(tenant, fxMissing.runId)!.coordination!
        .verificationJobs ?? [],
    ).toHaveLength(0);
  });

  it('F5 attempt4: genuine lease_renew after resumed record_attempt preserves completion and exact replay while rejecting wrong incarnation', async () => {
    const fx = await setupC3Fixture(kind, { includePathRule: false });
    const initialClaim = await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f5-claim');
    const assignmentA = initialClaim.body as Record<string, unknown>;
    const candidate = fx.repo.makeCandidateCommit({ 'src/feature.ts': 'export const f5 = 1;\n' });
    const uploaded = await fx.uploadBundle(assignmentA, candidate);
    const deferRes = await fx.harness.request(
      'outcome',
      {
        ...envelope('c3-f5-defer'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        taskId: fx.taskId,
        assignmentId: assignmentA.assignmentId,
        attempt: 0,
        token: assignmentA.token,
        processInstanceId: assignmentA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: fx.repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
    const reports = await fx.verifyAllWorkJobsOnHostB(
      uploaded.transferKey,
      uploaded.bundleDigest,
      'pass',
      'verified_pass',
    );
    const resumed = (
      await fx.claimWork(fx.hostASession, tokens.contributor, 'c3-f5-resume', 'worker-proc-f5-res')
    ).body as Record<string, unknown>;
    fx.repo.pushSha(candidate.commitSha);
    await fx.poolInvites.gitState(tokens.contributor, {
      ...envelope('c3-f5-record'),
      scopeId: 'scope',
      runId: fx.runId,
      taskId: fx.taskId,
      attempt: 0,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      assignmentId: resumed.assignmentId,
      token: resumed.token,
      processInstanceId: resumed.processInstanceId,
      action: 'record_attempt',
      baseSha: fx.repo.baseSha,
      reviewedSha: candidate.commitSha,
      sourceDigest: candidate.sourceDigest,
    });
    const renewRes = await fx.harness.request(
      'lease_renew',
      {
        ...envelope('c3-f5-renew'),
        runId: fx.runId,
        sessionId: fx.hostASession.sessionId,
        generation: fx.hostASession.generation,
        assignmentId: resumed.assignmentId,
        kind: 'work',
        taskId: fx.taskId,
        attempt: 0,
        token: resumed.token,
        processInstanceId: resumed.processInstanceId,
        expectedLeaseRevision: resumed.leaseRevision,
        renewSequence: 1,
        progressSequence: 0,
        processState: 'running',
      },
      tokens.contributor,
    );
    expect(renewRes.status).toBe(200);
    expect((renewRes.body as { leaseRevision: number }).leaseRevision).toBe(
      Number(resumed.leaseRevision) + 1,
    );

    const evidenceDigest = C3_SHA256('f5-evidence');
    const completePayload = {
      ...envelope('c3-f5-complete'),
      runId: fx.runId,
      sessionId: fx.hostASession.sessionId,
      generation: fx.hostASession.generation,
      taskId: fx.taskId,
      assignmentId: resumed.assignmentId,
      attempt: 0,
      token: resumed.token,
      processInstanceId: resumed.processInstanceId,
      outcome: 'completed',
      sourceDigest: candidate.sourceDigest,
      evidenceDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest }],
      artifacts: [
        {
          kind: 'source',
          uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
          digest: candidate.sourceDigest,
          shareWithTaskIds: [fx.taskId],
        },
        {
          kind: 'evidence',
          uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
          digest: evidenceDigest,
          shareWithTaskIds: [fx.taskId],
        },
      ],
      verificationResults: reports.map((r) => r.acceptedResult),
    };

    // Negative: different recordedResumeIncarnationId MUST fail closed with 409
    const saved = fx.harness.store.getSharedRun(tenant, fx.runId)!;
    const tampered = structuredClone(saved);
    (
      tampered.coordination!.waitingCandidates![0] as unknown as {
        recordedResumeIncarnationId?: string;
      }
    ).recordedResumeIncarnationId = 'wrong-incarnation-id';
    fx.harness.store.putSharedRun(tampered);
    const wrongInc = await fx.harness.request(
      'outcome',
      { ...completePayload, ...envelope('c3-f5-wrong-inc') },
      tokens.contributor,
    );
    expect(wrongInc.status).toBe(409);

    // Restore saved state and complete across renewal + exact retry across a second renewal
    fx.harness.store.putSharedRun(structuredClone(saved));
    const ok = await fx.harness.request('outcome', completePayload, tokens.contributor);
    expect(ok.status).toBe(200);
    const replay = await fx.harness.request('outcome', completePayload, tokens.contributor);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(ok.body);
  });
});

it('C3 SQLite restart durability (F8): closes store/app, reopens brand-new coordinator, verifies jobs, replays lost claim response, and completes delivery', async () => {
  const repo = c3MakeRepo();
  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo.bareDir}`;
  const dbDir = mkdtempSync(join(tmpdir(), 'postbox-c3-restart-'));
  c3TempDirs.push(dbDir);
  const dbPath = join(dbDir, 'coordinator.db');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const verifierKeyId = 'c3-restart-key-b';
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const clock = new FakeClock();
  const makeSharedCfg = () => ({
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    artifactOrigins: [artifactOrigin],
    approvedProfileManifests: [C3_MANIFEST_1, C3_MANIFEST_2],
    verifierKeys: [
      {
        keyId: verifierKeyId,
        publicKey: publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-b',
        hostId: 'host-b',
        allowedProfileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
        allowedSandboxBoundaryIds: [C3_SANDBOX_ID],
        expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString(),
        revokedAt: null,
      },
    ],
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1' as const,
        tokenHash: hash(tokens.operator),
        userId: 'operator',
        poolId: null,
        scopeIds: ['scope'],
        permissions: ['operator' as const, 'audit' as const],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['planner' as const, 'worker' as const, 'reviewer' as const],
        capabilities: ['typescript'],
        workspaces: [],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        id: 'contributor',
        audience: 'shared-v1' as const,
        tokenHash: hash(tokens.contributor),
        userId: 'user-a',
        poolId: 'pool-a',
        scopeIds: ['scope'],
        permissions: ['contribute' as const, 'plan' as const],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['planner' as const, 'worker' as const, 'reviewer' as const],
        capabilities: ['typescript'],
        workspaces: [workspace, { ...workspace, id: 'workspace-2' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: {
          enabled: true,
          stages: ['work' as const],
          checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
          profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
          allowBundleRead: false,
          allowBundleUpload: true,
        },
      },
      {
        id: 'other',
        audience: 'shared-v1' as const,
        tokenHash: hash(tokens.other),
        userId: 'user-b',
        poolId: 'pool-b',
        scopeIds: ['scope'],
        permissions: ['contribute' as const],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['worker' as const, 'reviewer' as const],
        capabilities: ['typescript'],
        workspaces: [{ ...workspace, id: 'workspace-b' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: {
          enabled: true,
          stages: ['work' as const],
          checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
          profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
          allowBundleRead: true,
          allowBundleUpload: false,
        },
      },
    ],
    verifyRepository: async () => ({
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
    }),
  });
  const openCoordinator = () => {
    const store = new SqliteStore(dbPath);
    const shared = makeSharedCfg();
    const config = {
      ...loadConfig({ AUTH_MODE: 'local' }),
      listenerProfile: 'shared' as const,
      shared,
    };
    const services = buildServices(
      config,
      store,
      clock,
      new FakeSpawner(),
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const app = buildApp(services);
    const poolInvites = new PoolInvitesService({
      coordinatorUrl: 'http://127.0.0.1:4100',
      binaryBaseUrl: 'http://127.0.0.1:4100',
      clock,
      store,
      bus: services.bus,
      wakeup: services.wakeup,
      shared,
      artifactDirectory: repo.bundleDir,
      verificationBundleRepoPath: () => repo.bareDir,
      verifyGitHubIdentity: async () => null,
    });
    const post = async (url: string, body: unknown, token: string = tokens.operator) => {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        payload: JSON.stringify(body),
      });
      return { status: res.statusCode, body: res.json() as Record<string, unknown> };
    };
    return { store, services, app, poolInvites, post };
  };

  // Boot #1: admit, plan, claim on A, upload bundle, defer, then FULLY CLOSE store & app
  const c1 = openCoordinator();
  let runId = '';
  let taskId = '';
  let originalAssignmentId = '';
  let candidate!: ReturnType<typeof repo.makeCandidateCommit>;
  let uploaded!: Awaited<ReturnType<typeof c1.poolInvites.uploadVerificationBundle>>;
  let hostASession!: { sessionId: string; generation: number };
  let hostBSession!: { sessionId: string; generation: number };
  try {
    expect(
      (
        await c1.post(sharedPaths.scope_put!, {
          ...scopeInput(),
          verificationPolicy: c3VerificationPolicy({ includePathRule: false }),
        })
      ).status,
    ).toBe(200);
    const nowIso = clock.now().toISOString();
    const run = {
      id: 'run-c3-restart',
      tenantId: tenant,
      brief: 'C3 restart test',
      workingContext: { repoPath: repo.bareDir },
      config: { maxAttempts: 3 },
      state: 'executing' as const,
      summary: null,
      territory: [],
      territoryUpdated: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    c1.store.insertCrewRun(run as never);
    runId = run.id;
    c1.store.putSharedRun({
      tenantId: tenant,
      runId,
      scopeId: 'scope',
      issueNumber: 42,
      stage: 'planning',
      planningAttempt: 0,
      deliveryEnabled: true,
      qaStage: 'off',
      baseBranch: 'main',
      waitReason: 'none',
      projectionState: 'synced',
      memberIdentities: [],
      taskLabels: {},
      issueLabels: ['c3'],
      effectiveVerificationPolicy: (
        await import('../../src/domain/placement-rules')
      ).deriveEffectiveVerificationPolicy(c3VerificationPolicy({ includePathRule: false }), {
        issueLabels: ['c3'],
      }),
      coordination: {
        coordinatorActorId: 'coord',
        invitationGeneration: 1,
        invitations: [],
        assignments: [],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        replacementWorkspaces: {},
      },
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
    } as never);
    c1.store.upsertRunGitState({
      tenantId: tenant,
      crewRunId: runId,
      baseBranch: 'main',
      baseSha: repo.baseSha,
      integrationBranch: `postbox/run-${runId}`,
      integrationSha: repo.baseSha,
      updatedAt: clock.now().toISOString(),
    });
    const task = {
      id: 'task-c3-restart',
      tenantId: tenant,
      crewRunId: runId,
      key: 'impl',
      title: 'Durable task',
      description: 'Durable C3 task',
      state: 'ready' as const,
      attempt: 0,
      dependsOn: [],
      claimedBy: null,
      ownerActorId: null,
      threadId: null,
      worktreePath: null,
      branch: null,
      files: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    c1.store.insertTask(task);
    taskId = task.id;
    const meta = c1.store.getSharedRun(tenant, runId)!;
    meta.taskLabels[taskId] = {
      key: 'impl',
      title: 'Durable task',
      integration: false,
      capabilities: ['typescript'],
      reviewCapabilities: ['typescript'],
      workChecks: [C3_CHECK_ID],
    };
    const { sharedServiceAccess } = await import('../../src/services/shared-access');
    const asOperator = sharedServiceAccess(
      { tenantId: tenant, principalId: 'operator', kind: 'operator', issuer: 'local' } as never,
      'scope',
      'scope_put',
    );
    const wMailbox = asOperator(
      () =>
        c1.services.actors.register(tenant, {
          displayName: 'worker discovery',
          kind: 'agent',
        }).id,
    );
    const scope = c1.store.getSharedScope(tenant, 'scope')!;
    scope.mailboxes = { worker: wMailbox, reviewer: wMailbox };
    c1.store.putSharedScope(scope);
    const coordActor = asOperator(
      () =>
        c1.services.actors.register(tenant, {
          displayName: 'coord',
          kind: 'agent',
        }).id,
    );
    meta.coordination!.coordinatorActorId = coordActor;
    const sent = asOperator(() =>
      c1.services.bus.send(
        { tenantId: tenant, actorId: coordActor },
        {
          destKind: 'actor',
          dest: wMailbox,
          type: 'event',
          correlationId: 'c3-rst-inv',
          body: {
            scopeId: 'scope',
            runId,
            kind: 'work_available',
            summary: 'Durable task',
            createdAt: clock.now().toISOString(),
            taskId,
            attempt: 0,
            capabilities: ['typescript'],
          },
        },
      ),
    );
    meta.coordination!.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: wMailbox,
      kind: 'work',
      state: 'active',
      eligibilityGeneration: 1,
      taskId,
      attempt: 0,
    });
    c1.store.putSharedRun(meta);

    await c1.post(
      sharedPaths.grant_put!,
      {
        ...grantInput(),
        workspaces: [workspace, { ...workspace, id: 'workspace-2' }],
        maxConcurrent: 2,
        verificationGrant: {
          enabled: true,
          stages: ['work'],
          checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
          profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
          allowBundleRead: false,
          allowBundleUpload: true,
        },
      },
      tokens.contributor,
    );
    await c1.post(
      sharedPaths.grant_put!,
      {
        ...grantInput('grant-b'),
        poolId: 'pool-b',
        roles: ['worker', 'reviewer'],
        workspaces: [{ ...workspace, id: 'workspace-b' }],
        verificationGrant: {
          enabled: true,
          stages: ['work'],
          checkIds: [C3_CHECK_ID, C3_SECOND_CHECK_ID],
          profileDigests: [C3_MANIFEST_1.profileDigest, C3_MANIFEST_2.profileDigest],
          allowBundleRead: true,
          allowBundleUpload: false,
        },
      },
      tokens.other,
    );
    const nowMs = clock.now().getTime();
    const rA = await c1.post(
      sharedPaths.host_register!,
      {
        ...registerInput(),
        workspaceIds: [workspace.id, 'workspace-2'],
        maxConcurrent: 2,
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: [],
      },
      tokens.contributor,
    );
    const rB = await c1.post(
      sharedPaths.host_register!,
      {
        ...registerInput('register-b'),
        hostId: 'host-b',
        agentId: 'agent-b',
        roles: ['worker', 'reviewer'],
        workspaceIds: ['workspace-b'],
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: c3Readiness(nowMs),
      },
      tokens.other,
    );
    expect(rA.status).toBe(200);
    expect(rB.status).toBe(200);
    hostASession = rA.body as { sessionId: string; generation: number };
    hostBSession = rB.body as { sessionId: string; generation: number };

    const claimRes = await c1.post(
      sharedPaths.claim!,
      {
        ...envelope('c3-rst-claim'),
        runId,
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        kind: 'work',
        taskId,
        expectedAttempt: 0,
        processInstanceId: 'proc-rst-a',
        invitationMessageId: sent.messageId,
      },
      tokens.contributor,
    );
    expect(claimRes.status).toBe(200);
    const asgnA = claimRes.body;
    originalAssignmentId = String(asgnA.assignmentId);

    candidate = repo.makeCandidateCommit({ 'src/feature.ts': 'export const durable = true;\n' });
    uploaded = await c1.poolInvites.uploadVerificationBundle(tokens.contributor, {
      scopeId: 'scope',
      runId,
      taskId,
      attempt: 0,
      sessionId: asgnA.sessionId,
      generation: asgnA.generation,
      assignmentId: asgnA.assignmentId,
      token: asgnA.token,
      processInstanceId: asgnA.processInstanceId,
      baseSha: repo.baseSha,
      commitSha: candidate.commitSha,
      treeSha: candidate.treeSha,
      sourceDigest: candidate.sourceDigest,
      files: candidate.bundleFiles,
      deletions: [],
    });
    const deferRes = await c1.post(
      sharedPaths.outcome!,
      {
        ...envelope('c3-rst-defer'),
        runId,
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        taskId,
        assignmentId: asgnA.assignmentId,
        attempt: 0,
        token: asgnA.token,
        processInstanceId: asgnA.processInstanceId,
        outcome: 'deferred_verification',
        baseSha: repo.baseSha,
        commitSha: candidate.commitSha,
        treeSha: candidate.treeSha,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: uploaded.bundleDigest,
        transferKey: uploaded.transferKey,
        unavailableCheckIds: [C3_CHECK_ID],
      },
      tokens.contributor,
    );
    expect(deferRes.status).toBe(200);
  } finally {
    await c1.app.close();
    c1.store.close();
  }

  // Boot #2: brand-new SqliteStore + services + app AFTER #1 is completely closed
  const c2 = openCoordinator();
  try {
    const persisted = c2.store.getSharedRun(tenant, runId)!;
    expect(persisted.coordination!.waitingCandidates).toHaveLength(1);
    expect(persisted.coordination!.waitingCandidates![0]!.resumeState).toBe('waiting_checks');
    expect(
      persisted.coordination!.assignments.find((a) => a.assignmentId === originalAssignmentId)
        ?.state,
    ).toBe('waiting_verification');

    // Host B verifies job on the restarted coordinator
    const vinbox = await c2.post(
      '/v1/shared/verification/inbox',
      {
        ...envelope('c3-rst-vinbox'),
        scopeId: 'scope',
        runId,
        sessionId: hostBSession.sessionId,
        sessionGeneration: hostBSession.generation,
      },
      tokens.other,
    );
    expect(vinbox.status).toBe(200);
    const items = (vinbox.body as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(1);
    const item = items[0]!;
    const vclaim = await c2.post(
      '/v1/shared/verification/claim',
      {
        ...envelope('c3-rst-vclaim'),
        runId,
        scopeId: 'scope',
        sessionId: hostBSession.sessionId,
        sessionGeneration: hostBSession.generation,
        processInstanceId: 'proc-rst-b',
        jobId: item.jobId,
        expectedEligibilityGeneration: item.eligibilityGeneration,
      },
      tokens.other,
    );
    expect(vclaim.status).toBe(200);
    const job = c2.store
      .getSharedRun(tenant, runId)!
      .coordination!.verificationJobs!.find((j) => j.jobId === String(item.jobId))!;
    const gen = job.generations.find((g) => g.generation === Number(vclaim.body.generation))!;
    const rep = await c2.post(
      '/v1/shared/verification/report',
      c3SignReport({
        keyId: verifierKeyId,
        privateKey,
        job,
        generation: gen,
        sessionId: hostBSession.sessionId,
        sessionGeneration: hostBSession.generation,
        processInstanceId: 'proc-rst-b',
        leaseToken: String(vclaim.body.token),
        claimNonce: String(vclaim.body.claimNonce),
        bundleDigest: uploaded.bundleDigest,
        nowMs: clock.now().getTime(),
        outcome: 'pass',
        reason: 'verified_pass',
        requestId: 'c3-rst-vreport',
      }),
      tokens.other,
    );
    expect(rep.status).toBe(200);

    // Host A claims resume on restarted coordinator and replays lost claim response
    const resumeInbox = await c2.post(
      sharedPaths.inbox!,
      {
        contractVersion: '1.0',
        correlationId: 'c3-rst-rinbox',
        scopeId: 'scope',
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        role: 'worker',
        limit: 100,
        waitMs: 0,
      },
      tokens.contributor,
    );
    const resumeInv = (
      resumeInbox.body as { deliveries: Array<Record<string, unknown>> }
    ).deliveries.find((d) => d.kind === 'work_available' && d.taskId === taskId)!;
    const resumePayload = {
      ...envelope('c3-rst-rclaim'),
      runId,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      kind: 'work',
      taskId,
      expectedAttempt: 0,
      processInstanceId: 'proc-rst-a-resumed',
      invitationMessageId: resumeInv.messageId,
    };
    const resumed1 = await c2.post(sharedPaths.claim!, resumePayload, tokens.contributor);
    expect(resumed1.status).toBe(200);
    const resumed2 = await c2.post(sharedPaths.claim!, resumePayload, tokens.contributor);
    expect(resumed2.status).toBe(200);
    expect(resumed2.body).toEqual(resumed1.body);

    repo.pushSha(candidate.commitSha);
    await c2.poolInvites.gitState(tokens.contributor, {
      ...envelope('c3-rst-ra'),
      scopeId: 'scope',
      runId,
      taskId,
      attempt: 0,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      assignmentId: resumed1.body.assignmentId,
      token: resumed1.body.token,
      processInstanceId: resumed1.body.processInstanceId,
      action: 'record_attempt',
      baseSha: repo.baseSha,
      reviewedSha: candidate.commitSha,
      sourceDigest: candidate.sourceDigest,
    });
    const evidenceDigest = C3_SHA256('c3-rst-ev');
    const done = await c2.post(
      sharedPaths.outcome!,
      {
        ...envelope('c3-rst-done'),
        runId,
        sessionId: hostASession.sessionId,
        generation: hostASession.generation,
        taskId,
        assignmentId: resumed1.body.assignmentId,
        attempt: 0,
        token: resumed1.body.token,
        processInstanceId: resumed1.body.processInstanceId,
        outcome: 'completed',
        sourceDigest: candidate.sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            kind: 'source',
            uri: `${artifactOrigin}/source/${candidate.sourceDigest}`,
            digest: candidate.sourceDigest,
            shareWithTaskIds: [taskId],
          },
          {
            kind: 'evidence',
            uri: `${artifactOrigin}/evidence/${evidenceDigest}`,
            digest: evidenceDigest,
            shareWithTaskIds: [taskId],
          },
        ],
        verificationResults: [rep.body.acceptedResult],
      },
      tokens.contributor,
    );
    expect(done.status).toBe(200);
    expect(c2.store.getTask(tenant, taskId)?.state).toBe('completed');
    expect(
      c2.store
        .getSharedRun(tenant, runId)!
        .coordination!.invitations.filter((i) => i.kind === 'review' && i.state === 'active'),
    ).toHaveLength(1);
  } finally {
    await c2.app.close();
    c2.store.close();
  }
});

describe.each(['memory', 'sqlite'] as const)(
  'C3 attempt8 — protocol negotiation and bounded header round-trip (%s)',
  (kind) => {
    it('P1a: gates path-only work rules on verification-jobs-v1 across inbox, direct claim, and re-register fence while keeping QA-only routing unchanged', async () => {
      const pathOnlyPolicy: PlacementConfig = {
        policyVersion: '1.0.0',
        checks: {
          [C3_CHECK_ID]: {
            profileVersion: C3_MANIFEST_1.profileVersion,
            profileDigest: C3_MANIFEST_1.profileDigest,
            inputsDigest: C3_MANIFEST_1.inputsDigest,
            requiredCapabilities: ['typescript'],
          },
        },
        rules: [
          {
            id: 'c3-path-only-work',
            match: { paths: ['src/feature.ts'], roles: ['dev'] },
            requireChecks: [C3_CHECK_ID],
          },
        ],
      };
      const fx = await setupC3Fixture(kind, {
        policyOverride: pathOnlyPolicy,
        hostBCheckIds: [C3_CHECK_ID],
        hostAReadiness: 'empty',
        omitHostAProtocol: true,
      });
      // Unnegotiated host A MUST NOT see path-only work invitation in inbox
      const inboxA = await fx.harness.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'a8-p1a-inbox-a',
          scopeId: 'scope',
          sessionId: fx.hostASession.sessionId,
          generation: fx.hostASession.generation,
          role: 'worker',
          limit: 20,
          waitMs: 0,
        },
        tokens.contributor,
      );
      expect(inboxA.status).toBe(200);
      expect(inboxA.body.deliveries).toEqual([]);

      // Direct claim attempt MUST reject cleanly with 403 and no orphan assignment or attempt burn
      const workInv = fx.harness.store
        .getSharedRun(tenant, fx.runId)!
        .coordination!.invitations.find((i) => i.kind === 'work')!;
      const claimA = await fx.harness.request(
        'claim',
        {
          ...envelope('a8-p1a-claim-a'),
          runId: fx.runId,
          sessionId: fx.hostASession.sessionId,
          generation: fx.hostASession.generation,
          kind: 'work',
          taskId: fx.taskId,
          expectedAttempt: 0,
          processInstanceId: 'worker-proc-a-unneg',
          invitationMessageId: workInv.messageId,
        },
        tokens.contributor,
      );
      expect(claimA.status).toBe(403);
      const taskAfter = fx.harness.store.getTask(tenant, fx.taskId)!;
      expect(taskAfter.state).toBe('ready');
      expect(taskAfter.attempt).toBe(0);
      const runAfter = fx.harness.store.getSharedRun(tenant, fx.runId)!;
      expect(runAfter.coordination!.assignments.filter((a) => a.kind === 'work')).toHaveLength(0);

      // Re-register host A WITH verification-jobs-v1 -> eligible and claim succeeds
      const upgradedReg = await fx.harness.request(
        'host_register',
        {
          ...registerInput('a8-p1a-reg-up'),
          workspaceIds: [workspace.id, 'workspace-2'],
          maxConcurrent: 2,
          protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
          readiness: [],
        },
        tokens.contributor,
      );
      expect(upgradedReg.status).toBe(200);
      const upgradedSession = upgradedReg.body as { sessionId: string; generation: number };
      const claimUp = await fx.claimWork(upgradedSession, tokens.contributor, 'a8-p1a-claim-up');
      expect(claimUp.status).toBe(200);
      expect(String((claimUp.body as Record<string, unknown>).context)).toContain(
        POSTBOX_C3_WORK_CHECKS_PREFIX,
      );

      // Re-register host A WITHOUT verification-jobs-v1 -> refresh/replay claim on claimed invitation MUST reject
      fx.harness.clock.advanceMs(1_000);
      const downMs = fx.harness.clock.now().getTime();
      const downgradedReg = await fx.harness.request(
        'host_register',
        {
          ...registerInput('a8-p1a-reg-down'),
          workspaceIds: [workspace.id, 'workspace-2'],
          maxConcurrent: 2,
          readiness: c3Readiness(downMs, [C3_CHECK_ID]),
        },
        tokens.contributor,
      );
      expect(downgradedReg.status).toBe(200);
      const downgradedSession = downgradedReg.body as { sessionId: string; generation: number };
      const claimDown = await fx.harness.request(
        'claim',
        {
          ...envelope('a8-p1a-claim-down'),
          runId: fx.runId,
          sessionId: downgradedSession.sessionId,
          generation: downgradedSession.generation,
          kind: 'work',
          taskId: fx.taskId,
          expectedAttempt: 0,
          processInstanceId: 'worker-proc-a-down',
          invitationMessageId: workInv.messageId,
        },
        tokens.contributor,
      );
      expect(claimDown.status).toBe(403);
    });

    it('P1a: QA-only path rule still allows unnegotiated worker to claim work without C3 work header', async () => {
      const qaOnlyPolicy: PlacementConfig = {
        policyVersion: '1.0.0',
        checks: {
          [C3_CHECK_ID]: {
            profileVersion: C3_MANIFEST_1.profileVersion,
            profileDigest: C3_MANIFEST_1.profileDigest,
            inputsDigest: C3_MANIFEST_1.inputsDigest,
            requiredCapabilities: ['typescript'],
          },
        },
        rules: [
          {
            id: 'c3-qa-only-path',
            match: { paths: ['src/feature.ts'], roles: ['qa'] },
            requireChecks: [C3_CHECK_ID],
          },
        ],
      };
      const fx = await setupC3Fixture(kind, {
        policyOverride: qaOnlyPolicy,
        hostBCheckIds: [C3_CHECK_ID],
        hostAReadiness: 'empty',
        omitHostAProtocol: true,
      });
      const claimA = await fx.claimWork(fx.hostASession, tokens.contributor, 'a8-p1a-qa-only');
      expect(claimA.status).toBe(200);
      expect(String((claimA.body as Record<string, unknown>).context)).not.toContain(
        POSTBOX_C3_WORK_CHECKS_PREFIX,
      );
      expect(String((claimA.body as Record<string, unknown>).context)).not.toContain(
        POSTBOX_C3_WORK_CHECKS_Z_PREFIX,
      );
    });

    it('P1b: rejects oversized 630-path work claim atomically with no orphan assignment or stuck lease, while 100-path compressed header succeeds', async () => {
      const oversizedPolicy: PlacementConfig = {
        policyVersion: '1.0.0',
        checks: {
          [C3_CHECK_ID]: {
            profileVersion: C3_MANIFEST_1.profileVersion,
            profileDigest: C3_MANIFEST_1.profileDigest,
            inputsDigest: C3_MANIFEST_1.inputsDigest,
            requiredCapabilities: ['typescript'],
          },
        },
        rules: [
          {
            id: 'c3-oversized-paths',
            match: {
              paths: [
                'tracked.txt',
                ...Array.from({ length: 630 }, (_, i) => 'src/' + 'x'.repeat(210) + i + '.ts'),
              ],
              roles: ['dev'],
            },
            requireChecks: [C3_CHECK_ID],
          },
        ],
      };
      const fxBig = await setupC3Fixture(kind, {
        policyOverride: oversizedPolicy,
        hostBCheckIds: [C3_CHECK_ID],
        hostAReadiness: 'empty',
      });
      const claimBig = await fxBig.claimWork(fxBig.hostASession, tokens.contributor, 'a8-p1b-big');
      expect(claimBig.status).toBeGreaterThanOrEqual(400);
      const runBig = fxBig.harness.store.getSharedRun(tenant, fxBig.runId)!;
      expect(runBig.coordination!.assignments.filter((a) => a.kind === 'work')).toHaveLength(0);
      expect(runBig.coordination!.invitations.find((i) => i.kind === 'work')!.state).toBe('active');
      expect(fxBig.harness.store.getTask(tenant, fxBig.taskId)!.state).toBe('ready');
      expect(fxBig.harness.store.getTask(tenant, fxBig.taskId)!.attempt).toBe(0);

      // Clean up before second fixture in same test
      await fxBig.harness.app.close();

      const compressedPolicy: PlacementConfig = {
        ...oversizedPolicy,
        rules: [
          {
            id: 'c3-compressed-paths',
            match: {
              paths: [
                'tracked.txt',
                ...Array.from({ length: 100 }, (_, i) => 'src/' + 'x'.repeat(210) + i + '.ts'),
              ],
              roles: ['dev'],
            },
            requireChecks: [C3_CHECK_ID],
          },
        ],
      };
      const fxSmall = await setupC3Fixture(kind, {
        policyOverride: compressedPolicy,
        hostBCheckIds: [C3_CHECK_ID],
        hostAReadiness: 'empty',
      });
      const claimSmall = await fxSmall.claimWork(
        fxSmall.hostASession,
        tokens.contributor,
        'a8-p1b-small',
      );
      expect(claimSmall.status).toBe(200);
      const ctx = String((claimSmall.body as Record<string, unknown>).context);
      expect(ctx.startsWith(POSTBOX_C3_WORK_CHECKS_Z_PREFIX)).toBe(true);
      expect(Buffer.byteLength(ctx, 'utf8')).toBeLessThanOrEqual(8192);
      const parsed = parseC3WorkChecksContext(ctx);
      expect(parsed).not.toBeNull();
      expect(parsed!.pathRules![0]!.paths).toHaveLength(101);
    });
  },
);
