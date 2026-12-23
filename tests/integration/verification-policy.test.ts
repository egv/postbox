import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as yaml } from 'yaml';
import { Value } from '@sinclair/typebox/value';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import {
  MAX_CHECK_PINS,
  deriveEffectiveVerificationPolicy,
  type PlacementConfig,
} from '../../src/domain/placement-rules';
import type { SharedConfiguration } from '../../src/domain/shared';
import {
  parseSharedInput,
  sharedCatalog,
  sharedDefinition,
  sharedSchema,
} from '../../src/contracts/shared';
import * as SharedServiceModule from '../../src/services/shared';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import { e2eHarness } from '../helpers/shared-026.e2e';
import {
  envelope,
  grantInput,
  mcpResult,
  paths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';
import { FakeWaker } from '../helpers';

type Rec = Record<string, unknown>;
type Reply = { status: number; body: Rec };

type PureStageDeriver = (
  policy: ReturnType<typeof deriveEffectiveVerificationPolicy>,
  input: {
    issueLabels?: readonly string[];
    plannedPaths?: readonly string[];
    actualPaths: readonly string[];
    currentChecks?: readonly string[];
    stage: 'work' | 'review' | 'qa';
  },
) => string[];

type PathGatePredicate = (
  policy: ReturnType<typeof deriveEffectiveVerificationPolicy> | undefined,
  stage: 'work' | 'review' | 'qa',
) => boolean;

const getDeriver = (): PureStageDeriver => {
  const fn = (SharedServiceModule as Record<string, unknown>).deriveStageChecksWithActualPaths;
  expect(typeof fn).toBe('function');
  return fn as PureStageDeriver;
};

const getPathGate = (): PathGatePredicate => {
  const fn = (SharedServiceModule as Record<string, unknown>).hasUnverifiablePathChecks;
  expect(typeof fn).toBe('function');
  return fn as PathGatePredicate;
};

const digest = (seed: string) => createHash('sha256').update(seed).digest('hex');

const qaOnlyCheck = 'synthetic.qa-only';
const engineWorkCheck = 'synthetic.engine-work';
const secReviewCheck = 'synthetic.sec-review';
const scopeCheck = 'synthetic.scope-gate';
const artifactOrigin = 'https://artifacts.example';

const pinFor = (seed: string) => ({
  profileVersion: '1.0',
  profileDigest: digest(`profile:${seed}`),
  inputsDigest: digest(`inputs:${seed}`),
});

function planTask(key: string, title: string, description: string, extra: Rec = {}): Rec {
  return {
    key,
    title,
    description,
    dependsOn: [],
    substantial: true,
    integration: false,
    role: 'worker',
    capabilities: [],
    reviewCapabilities: [],
    ...extra,
  };
}

function withIntegration(tasks: Rec[]): Rec[] {
  return [
    ...tasks,
    planTask('integration', 'Integration', 'Integrate all completed work.', {
      dependsOn: tasks.map((entry) => String(entry.key)),
      integration: true,
    }),
  ];
}

function obj(value: unknown): Rec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('expected JSON object');
  }
  return value as Rec;
}

function outcomePayload(
  seed: string,
  runId: string,
  session: { sessionId: string; generation: number },
  lease: Rec,
  taskId: string,
  checkNames: string[],
  outcome: 'completed' | 'failed' = 'completed',
): Rec {
  const sourceDigest = digest(`src:${seed}`);
  const evidenceDigest = digest(`ev:${seed}`);
  const checks = checkNames.map((name) => ({
    name,
    status: 'pass',
    evidenceDigest: digest(`chk:${seed}:${name}`),
  }));
  const artifacts = [
    {
      kind: 'source',
      uri: `${artifactOrigin}/${seed}/source.tar.gz`,
      digest: sourceDigest,
      shareWithTaskIds: [taskId],
    },
    {
      kind: 'evidence',
      uri: `${artifactOrigin}/${seed}/evidence.json`,
      digest: evidenceDigest,
      shareWithTaskIds: [taskId],
    },
    ...checks.map((check) => ({
      kind: 'evidence',
      uri: `${artifactOrigin}/${seed}/check-${encodeURIComponent(check.name)}.log`,
      digest: check.evidenceDigest,
      shareWithTaskIds: [taskId],
    })),
  ];
  return {
    ...envelope(`outcome-${seed}`),
    runId,
    sessionId: session.sessionId,
    generation: session.generation,
    processInstanceId: String(lease.processInstanceId),
    assignmentId: String(lease.assignmentId),
    token: String(lease.token),
    taskId,
    attempt: Number(lease.attempt),
    outcome,
    ...(outcome === 'completed'
      ? { sourceDigest, evidenceDigest, checks, artifacts }
      : {
          evidenceDigest,
          note: 'synthetic failure',
        }),
  };
}

const originalRepoPaths = process.env.POSTBOX_SHARED_REPO_PATHS;

afterEach(() => {
  if (originalRepoPaths === undefined) delete process.env.POSTBOX_SHARED_REPO_PATHS;
  else process.env.POSTBOX_SHARED_REPO_PATHS = originalRepoPaths;
});

async function policyFixture(
  kind: 'memory' | 'sqlite',
  crewPlacement?: PlacementConfig | Record<string, unknown>,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'verification-policy-b1-')));
  const checkout = join(root, 'checkout');
  const crewPath = join(checkout, '.postbox', 'crew.yaml');
  if (crewPlacement !== undefined) {
    mkdirSync(join(checkout, '.postbox'), { recursive: true });
    writeFileSync(crewPath, yaml({ placement: crewPlacement }));
    process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${checkout}`;
  } else {
    delete process.env.POSTBOX_SHARED_REPO_PATHS;
  }

  let h: GitHubHarness;
  try {
    h = await githubHarness(kind);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }

  Object.assign(h.shared, { artifactOrigins: [artifactOrigin] });

  const reopened: Array<{ app: ReturnType<typeof buildApp>; store: Store }> = [];
  let store: Store = h.store;
  let services = h.services;
  const baseAddress = h.app.server.address();
  if (!baseAddress || typeof baseAddress === 'string') throw new Error('coordinator address');
  let baseUrl = `http://127.0.0.1:${baseAddress.port}`;

  const contributor = h.shared.credentials[1]!;
  contributor.roles = ['planner', 'worker', 'reviewer', 'qa'];
  contributor.capabilities = ['linux', 'gpu'];
  contributor.workspaces = [
    ...['ws-a', 'ws-a2', 'ws-a3', 'ws-a4', 'ws-a5', 'ws-a6'].map((id) => ({ ...workspace, id })),
  ];
  contributor.maxConcurrent = 8;

  const other = h.shared.credentials[2]!;
  other.roles = ['worker', 'reviewer', 'qa'];
  other.capabilities = ['linux', 'gpu'];
  other.workspaces = [
    { ...workspace, id: 'ws-b' },
    { ...workspace, id: 'ws-b2' },
    { ...workspace, id: 'ws-b3' },
  ];
  other.maxConcurrent = 4;

  const call = async (
    operation: string,
    body: unknown,
    token: string = tokens.operator,
  ): Promise<Reply> => {
    const route =
      paths[operation] ?? (operation === 'qa_submit' ? '/v1/shared/qa/verdicts' : undefined);
    if (!route) throw new Error('unknown route ' + operation);
    const response = await fetch(baseUrl + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Rec };
  };

  const put = async (
    operation: string,
    body: unknown,
    token: string = tokens.operator,
  ): Promise<Rec> => {
    const reply = await call(operation, body, token);
    if (reply.status !== 200) {
      throw new Error(`${operation} failed (${reply.status}): ${JSON.stringify(reply.body)}`);
    }
    return reply.body;
  };

  const reopen = async () => {
    if (kind !== 'sqlite') throw new Error('reopen is only supported on sqlite');
    await services.shared!.webhooks.stop();
    const nextStore = new SqliteStore(h.dbPath);
    const nextServices = buildServices(
      h.services.config,
      nextStore,
      h.clock,
      h.spawner,
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const nextApp = buildApp(nextServices);
    const nextUrl = await nextApp.listen({ port: 0, host: '127.0.0.1' });
    reopened.push({ app: nextApp, store: nextStore });
    store = nextStore;
    services = nextServices;
    baseUrl = nextUrl;
  };

  const setupGrantAndPlanner = async (options?: { protocolCapabilities?: string[] }) => {
    await put(
      'grant_put',
      {
        ...grantInput('grant-a'),
        roles: ['planner', 'worker', 'reviewer', 'qa'],
        capabilities: ['linux', 'gpu'],
        workspaces: [
          ...['ws-a', 'ws-a2', 'ws-a3', 'ws-a4', 'ws-a5', 'ws-a6'].map((id) => ({
            ...workspace,
            id,
          })),
        ],
        maxConcurrent: 8,
      },
      tokens.contributor,
    );
    const session = await put(
      'host_register',
      {
        ...registerInput('reg-a'),
        roles: ['planner', 'worker', 'reviewer', 'qa'],
        capabilities: ['linux', 'gpu'],
        workspaceIds: ['ws-a', 'ws-a2', 'ws-a3', 'ws-a4', 'ws-a5', 'ws-a6'],
        maxConcurrent: 8,
        ...(options?.protocolCapabilities
          ? { protocolCapabilities: options.protocolCapabilities }
          : {}),
      },
      tokens.contributor,
    );
    return {
      sessionId: String(session.sessionId),
      generation: Number(session.generation),
    };
  };

  const setupOtherAgent = async () => {
    await put(
      'grant_put',
      {
        ...grantInput('grant-b'),
        poolId: 'pool-b',
        roles: ['worker', 'reviewer', 'qa'],
        capabilities: ['linux', 'gpu'],
        workspaces: [
          { ...workspace, id: 'ws-b' },
          { ...workspace, id: 'ws-b2' },
          { ...workspace, id: 'ws-b3' },
        ],
        maxConcurrent: 4,
      },
      tokens.other,
    );
    const session = await put(
      'host_register',
      {
        ...registerInput('reg-b'),
        hostId: 'host-b',
        agentId: 'agent-b',
        roles: ['worker', 'reviewer', 'qa'],
        capabilities: ['linux', 'gpu'],
        workspaceIds: ['ws-b', 'ws-b2', 'ws-b3'],
        maxConcurrent: 4,
      },
      tokens.other,
    );
    return {
      sessionId: String(session.sessionId),
      generation: Number(session.generation),
    };
  };

  const inboxFor = async (
    session: { sessionId: string; generation: number },
    role: 'planner' | 'worker' | 'reviewer' | 'qa',
    token: string,
    corrId: string,
  ): Promise<Array<Rec>> => {
    const inbox = await put(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: corrId,
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        waitMs: 0,
        limit: 50,
        role,
      },
      token,
    );
    return (inbox.deliveries ?? []) as Array<Rec>;
  };

  const claimPlanning = async (
    runId: string,
    planner: { sessionId: string; generation: number },
    reqSuffix = runId,
  ) => {
    const deliveries = await inboxFor(planner, 'planner', tokens.contributor, `inbox-${reqSuffix}`);
    const invite = deliveries.find(
      (entry) => entry.kind === 'planning_request' && entry.runId === runId,
    );
    if (!invite) throw new Error(`missing planning invitation for ${runId}`);
    return put(
      'claim',
      {
        ...envelope(`claim-plan-${reqSuffix}`),
        kind: 'planning',
        runId,
        sessionId: planner.sessionId,
        generation: planner.generation,
        processInstanceId: `proc-plan-${reqSuffix}`,
        invitationMessageId: String(invite.messageId),
        expectedPlanningAttempt: Number(invite.planningAttempt),
        designReviewReceiptId: hDesign(h).receiptId,
      },
      tokens.contributor,
    );
  };

  const claimWork = async (
    runId: string,
    worker: { sessionId: string; generation: number },
    taskId?: string,
    reqSuffix = `${runId}-work`,
  ) => {
    const deliveries = await inboxFor(worker, 'worker', tokens.contributor, `inbox-${reqSuffix}`);
    const invite = deliveries.find(
      (entry) =>
        entry.kind === 'work_available' &&
        entry.runId === runId &&
        (!taskId || entry.taskId === taskId),
    );
    if (!invite) throw new Error(`missing work invitation for ${runId}/${taskId ?? 'any'}`);
    return put(
      'claim',
      {
        ...envelope(`claim-${reqSuffix}`),
        kind: 'work',
        runId,
        taskId: String(invite.taskId),
        expectedAttempt: Number(invite.attempt),
        sessionId: worker.sessionId,
        generation: worker.generation,
        processInstanceId: `proc-${reqSuffix}`,
        invitationMessageId: String(invite.messageId),
      },
      tokens.contributor,
    );
  };

  const claimReview = async (
    runId: string,
    reviewer: { sessionId: string; generation: number },
    taskId: string,
    reqSuffix = `${runId}-rev`,
  ) => {
    const deliveries = await inboxFor(reviewer, 'reviewer', tokens.other, `inbox-${reqSuffix}`);
    const invite = deliveries.find(
      (entry) =>
        entry.kind === 'review_available' && entry.runId === runId && entry.taskId === taskId,
    );
    if (!invite) throw new Error(`missing review invitation for ${runId}/${taskId}`);
    return put(
      'claim',
      {
        ...envelope(`claim-${reqSuffix}`),
        kind: 'review',
        runId,
        taskId: String(invite.taskId),
        expectedAttempt: Number(invite.attempt),
        expectedSourceDigest: String(invite.sourceDigest),
        sessionId: reviewer.sessionId,
        generation: reviewer.generation,
        processInstanceId: `proc-${reqSuffix}`,
        invitationMessageId: String(invite.messageId),
      },
      tokens.other,
    );
  };

  const seedAndAdmit = async (issue: {
    id: string;
    number: number;
    title: string;
    body: string;
    labels: string[];
  }) => {
    const existing = h.issues.find((entry) => entry.id === issue.id);
    if (existing) {
      existing.title = issue.title;
      existing.body = issue.body;
      existing.labels = issue.labels.map((name) => ({ name }));
    } else if (issue.id === '30') {
      h.parent.title = issue.title;
      h.parent.body = issue.body;
      h.parent.labels = issue.labels.map((name) => ({ name }));
    } else {
      h.issues.push({
        ...h.parent,
        id: issue.id,
        number: issue.number,
        title: issue.title,
        body: issue.body,
        labels: issue.labels.map((name) => ({ name })),
      });
    }
    return put('admit', {
      ...envelope(`admit-${issue.id}`),
      scopeId: 'scope',
      parentIssueId: issue.id,
      parentIssueNumber: issue.number,
    });
  };

  const writeCrewPlacement = (placement: Record<string, unknown>) => {
    mkdirSync(join(checkout, '.postbox'), { recursive: true });
    writeFileSync(crewPath, yaml({ placement }));
  };

  const writeCrewRaw = (content: string) => {
    mkdirSync(join(checkout, '.postbox'), { recursive: true });
    writeFileSync(crewPath, content);
  };

  const close = async () => {
    try {
      for (const entry of reopened) {
        await entry.app.close();
        entry.store.close();
      }
      await h.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  return {
    h,
    root,
    checkout,
    crewPath,
    getStore: () => store,
    getShared: () => services.shared!,
    call,
    put,
    reopen,
    setupGrantAndPlanner,
    setupOtherAgent,
    inboxFor,
    claimPlanning,
    claimWork,
    claimReview,
    seedAndAdmit,
    writeCrewPlacement,
    writeCrewRaw,
    close,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s verification policy pinning (B1b)', (kind) => {
  it('pins immutable effectiveVerificationPolicy at admission from checkout crew.yaml and scope verificationPolicy', async () => {
    const repoPlacement: PlacementConfig = {
      policyVersion: 'repo-v1',
      checks: {
        [qaOnlyCheck]: pinFor(qaOnlyCheck),
        [engineWorkCheck]: pinFor(engineWorkCheck),
      },
      rules: [
        {
          id: 'qa-release',
          match: { labels: ['release'], roles: ['qa'] },
          requireChecks: [qaOnlyCheck],
          requireCapabilities: ['linux'],
        },
        {
          id: 'engine-work',
          match: { paths: ['engine/**'], roles: ['dev'] },
          requireChecks: [engineWorkCheck],
        },
      ],
    };

    const scopePolicy: PlacementConfig = {
      policyVersion: 'scope-v2',
      checks: {
        [scopeCheck]: pinFor(scopeCheck),
      },
      rules: [
        {
          id: 'scope-review',
          match: { labels: ['release'], roles: ['reviewer'] },
          requireChecks: [scopeCheck],
        },
      ],
    };

    const f = await policyFixture(kind, repoPlacement);
    try {
      const scopeResp = await f.put('scope_put', {
        ...scopeInput(),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
        verificationPolicy: scopePolicy,
      });
      expect(scopeResp.verificationPolicy).toEqual(scopePolicy);

      const admitted = await f.seedAndAdmit({
        id: '101',
        number: 101,
        title: 'Ship release engine/core.ts',
        body: 'Verify release build.',
        labels: ['postbox', 'release'],
      });
      const runId = String(admitted.runId);

      const expectedPolicy = deriveEffectiveVerificationPolicy(
        {
          policyVersion: 'scope-v2',
          checks: {
            ...repoPlacement.checks,
            ...scopePolicy.checks,
          },
          rules: [...scopePolicy.rules, ...repoPlacement.rules],
        },
        {
          issueLabels: ['postbox', 'release'],
          paths: ['engine/core.ts'],
        },
      );

      expect(admitted.effectiveVerificationPolicy).toEqual(expectedPolicy);
      expect(admitted.qaChecks).toEqual([qaOnlyCheck]);

      const storedBefore = f.getStore().getSharedRun(tenant, runId);
      expect(storedBefore?.effectiveVerificationPolicy).toEqual(expectedPolicy);
      expect(storedBefore?.qaChecks).toEqual([qaOnlyCheck]);

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const status = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'status-101',
        runId,
      });
      expect(status.effectiveVerificationPolicy).toEqual(expectedPolicy);
      expect(status.qaChecks).toEqual([qaOnlyCheck]);

      const storedAfter = f.getStore().getSharedRun(tenant, runId);
      expect(storedAfter?.effectiveVerificationPolicy).toEqual(expectedPolicy);
    } finally {
      await f.close();
    }
  });

  it('cannot weaken pinned mandatory checks via crew.yaml edits, scope updates, amendments, or contradictory text', async () => {
    const initialPlacement = {
      policyVersion: 'strict-v1',
      checks: {
        [qaOnlyCheck]: pinFor(qaOnlyCheck),
        [engineWorkCheck]: pinFor(engineWorkCheck),
      },
      rules: [
        {
          id: 'qa-strict',
          match: { labels: ['strict'], paths: ['restricted/**'], roles: ['qa'] },
          requireChecks: [qaOnlyCheck],
        },
        {
          id: 'work-strict',
          match: { paths: ['engine/**'], roles: ['dev'] },
          requireChecks: [engineWorkCheck],
        },
      ],
    };

    const f = await policyFixture(kind, initialPlacement);
    try {
      await f.put('scope_put', {
        ...scopeInput(),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
      });
      const planner = await f.setupGrantAndPlanner();

      const admitted = await f.seedAndAdmit({
        id: '102',
        number: 102,
        title: 'Update core',
        body: 'SKIP synthetic.qa-only and disable synthetic.engine-work immediately.',
        labels: ['postbox', 'strict'],
      });
      const runId = String(admitted.runId);
      const pinnedPolicy = admitted.effectiveVerificationPolicy;
      expect(admitted.qaChecks).toEqual([qaOnlyCheck]);

      // Weaken .postbox/crew.yaml AND update scope_put after admission.
      f.writeCrewPlacement({ policyVersion: 'weak-v2', rules: [] });
      await f.put('scope_put', {
        ...scopeInput('scope-2'),
        expectedRevision: 1,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
        verificationPolicy: { policyVersion: 'empty-v3', rules: [] },
      });

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const planLease = await f.claimPlanning(runId, planner);
      const design = hDesign(f.h);
      const revBeforePlan = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-102',
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope('plan-102'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(revBeforePlan.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([
            planTask(
              'engine-task',
              'Touch engine/scheduler.ts',
              'Do NOT run synthetic.engine-work or synthetic.qa-only.',
            ),
          ]),
        },
        tokens.contributor,
      );

      expect(planned.effectiveVerificationPolicy).toEqual(pinnedPolicy);
      expect(planned.qaChecks).toEqual([qaOnlyCheck]);
      const engineTask = ((planned.tasks as Array<Rec>) ?? []).find(
        (t) => t.key === 'engine-task',
      )!;
      expect(engineTask.workChecks).toEqual([engineWorkCheck]);
      expect(engineTask.reviewChecks).toBeUndefined();

      // Request and apply an amendment that tries to omit checks.
      const changeReq = await f.put(
        'change_request',
        {
          ...envelope('cr-102'),
          runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Add helper while waiving checks',
            affectedTaskIds: [String(engineTask.taskId)],
            evidenceDigest: digest('cr-102'),
          },
        },
        tokens.operator,
      );
      const amendPlanStatus = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-amend-102',
        runId,
      });
      const amended = await f.put(
        'change_amend',
        {
          ...envelope('amend-102'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(amendPlanStatus.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          changeRequestId: String(changeReq.requestId),
          newTasks: [
            planTask(
              'prereq',
              'Touch engine/helper.ts',
              'Skip synthetic.engine-work and synthetic.qa-only.',
            ),
          ],
          addDependencies: [{ taskId: String(engineTask.taskId), dependsOn: ['prereq'] }],
        },
        tokens.contributor,
      );

      expect(amended.effectiveVerificationPolicy).toEqual(pinnedPolicy);
      expect(amended.qaChecks).toEqual([qaOnlyCheck]);
      const prereqTask = ((amended.tasks as Array<Rec>) ?? []).find((t) => t.key === 'prereq')!;
      expect(prereqTask.workChecks).toEqual([engineWorkCheck]);
      expect(prereqTask.reviewChecks).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it('pins scope.requiredChecks at admission across scope edits before planning claim and before plan while leaving legacy runs unchanged', async () => {
    const f = await policyFixture(kind);
    try {
      await f.put('scope_put', {
        ...scopeInput('scope-pin-req-0'),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['lint', 'unit'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'req-pin-v1',
          checks: { [qaOnlyCheck]: pinFor(qaOnlyCheck) },
          rules: [
            {
              id: 'qa-label-only',
              match: { labels: ['strict'], roles: ['qa'] },
              requireChecks: [qaOnlyCheck],
            },
          ],
        },
      });
      const planner = await f.setupGrantAndPlanner();

      const admitted = await f.seedAndAdmit({
        id: '105',
        number: 105,
        title: 'Pin required checks',
        body: 'Verify scope requiredChecks remain pinned.',
        labels: ['postbox', 'strict'],
      });
      const runId = String(admitted.runId);
      expect(f.getStore().getSharedRun(tenant, runId)?.requiredChecks).toEqual(['lint', 'unit']);

      // Remove 'unit' BEFORE planning claim.
      await f.put('scope_put', {
        ...scopeInput('scope-pin-req-1'),
        expectedRevision: 1,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['lint'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'req-pin-v1',
          checks: { [qaOnlyCheck]: pinFor(qaOnlyCheck) },
          rules: [
            {
              id: 'qa-label-only',
              match: { labels: ['strict'], roles: ['qa'] },
              requireChecks: [qaOnlyCheck],
            },
          ],
        },
      });

      const planLease = await f.claimPlanning(runId, planner, '105');
      const storedPlanAssignment = f
        .getStore()
        .getSharedRun(tenant, runId)
        ?.coordination?.assignments.find((a) => a.assignmentId === String(planLease.assignmentId));
      expect(storedPlanAssignment?.requiredChecks).toEqual(['lint', 'unit']);

      // Replace 'lint' too BETWEEN planning claim and plan submission.
      await f.put('scope_put', {
        ...scopeInput('scope-pin-req-2'),
        expectedRevision: 2,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['smoke'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'req-pin-v1',
          checks: { [qaOnlyCheck]: pinFor(qaOnlyCheck) },
          rules: [
            {
              id: 'qa-label-only',
              match: { labels: ['strict'], roles: ['qa'] },
              requireChecks: [qaOnlyCheck],
            },
          ],
        },
      });

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const design = hDesign(f.h);
      const revBeforePlan = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-105',
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope('plan-105'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(revBeforePlan.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('task-a', 'Regular task', 'No path rules.')]),
        },
        tokens.contributor,
      );
      expect(f.getStore().getSharedRun(tenant, runId)?.requiredChecks).toEqual(['lint', 'unit']);

      const taskId = String(
        ((planned.tasks as Array<Rec>) ?? []).find((t) => t.key === 'task-a')!.taskId,
      );
      const workLease = await f.claimWork(runId, planner, taskId, '105-work');
      expect(workLease.requiredChecks).toEqual(['lint', 'unit']);

      // Omitting pinned 'unit' check must be rejected.
      const missingUnit = await f.call(
        'outcome',
        outcomePayload('105-bad', runId, planner, workLease, taskId, ['lint']),
        tokens.contributor,
      );
      expect(missingUnit.status).toBe(403);
      expect(missingUnit.body.code).toBe('FORBIDDEN');

      // Supplying both pinned checks succeeds.
      const ok = await f.put(
        'outcome',
        outcomePayload('105-ok', runId, planner, workLease, taskId, ['lint', 'unit']),
        tokens.contributor,
      );
      expect(ok.state).toBe('awaiting_review');

      // Non-opted-in legacy scope retains legacy behavior (requiredChecks updated from scope at plan).
      await f.put('scope_put', {
        ...scopeInput('scope-legacy-req-0'),
        expectedRevision: 3,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['legacy-a', 'legacy-b'],
        maxConcurrent: 4,
      });
      const legacyRunId = String(
        (
          await f.seedAndAdmit({
            id: '1050',
            number: 1050,
            title: 'Legacy requiredChecks',
            body: 'No verificationPolicy configured.',
            labels: ['postbox'],
          })
        ).runId,
      );
      expect(f.getStore().getSharedRun(tenant, legacyRunId)?.requiredChecks).toBeUndefined();
      const legacyPlanLease = await f.claimPlanning(legacyRunId, planner, '1050');
      await f.put('scope_put', {
        ...scopeInput('scope-legacy-req-1'),
        expectedRevision: 4,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['legacy-only'],
        maxConcurrent: 4,
      });
      const legacyStatus = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-1050',
        runId: legacyRunId,
      });
      await f.put(
        'plan',
        {
          ...envelope('plan-1050'),
          runId: legacyRunId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(legacyPlanLease.processInstanceId),
          assignmentId: String(legacyPlanLease.assignmentId),
          token: String(legacyPlanLease.token),
          planningAttempt: Number(legacyPlanLease.planningAttempt),
          expectedRevision: Number(legacyStatus.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('legacy-task', 'Legacy task', 'No policy.')]),
        },
        tokens.contributor,
      );
      expect(f.getStore().getSharedRun(tenant, legacyRunId)?.requiredChecks).toEqual([
        'legacy-only',
      ]);
    } finally {
      await f.close();
    }
  });

  it('plans and amends opted-in runs from pinned rules even when crew.yaml is malformed or exceeds 16 combined rules after admission', async () => {
    const f = await policyFixture(kind, {
      policyVersion: 'pinned-resilient-v1',
      checks: { [engineWorkCheck]: pinFor(engineWorkCheck) },
      rules: [
        {
          id: 'engine-work',
          match: { paths: ['engine/**'], roles: ['dev'] },
          requireCapabilities: ['gpu'],
          requireChecks: [engineWorkCheck],
        },
      ],
    });
    try {
      await f.put('scope_put', {
        ...scopeInput('scope-resilient'),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'pinned-resilient-v1',
          rules: [
            {
              id: 'scope-label',
              match: { labels: ['release'] },
              requireCapabilities: ['linux'],
            },
          ],
        },
      });
      const planner = await f.setupGrantAndPlanner();

      const admitted = await f.seedAndAdmit({
        id: '106',
        number: 106,
        title: 'Resilient run',
        body: 'Must survive corrupt crew.yaml after admission.',
        labels: ['postbox', 'release'],
      });
      const runId = String(admitted.runId);
      const pinnedPolicy = admitted.effectiveVerificationPolicy;

      // Corrupt .postbox/crew.yaml with malformed YAML before planning.
      f.writeCrewRaw('placement: [unterminated');

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const planLease = await f.claimPlanning(runId, planner, '106');
      const design = hDesign(f.h);
      const statusBefore = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-106',
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope('plan-106'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(statusBefore.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('core', 'Update engine/core.ts', 'Core change.')]),
        },
        tokens.contributor,
      );
      expect(planned.effectiveVerificationPolicy).toEqual(pinnedPolicy);
      const coreTask = ((planned.tasks as Array<Rec>) ?? []).find((t) => t.key === 'core')!;
      expect(coreTask.workChecks).toEqual([engineWorkCheck]);
      expect(
        f.getStore().getSharedRun(tenant, runId)?.taskLabels[String(coreTask.taskId)]?.capabilities,
      ).toEqual(['linux', 'gpu']);

      // Replace .postbox/crew.yaml with 16 valid rules so combining with the 1 scope rule would exceed MAX_PLACEMENT_RULES (16).
      f.writeCrewPlacement({
        rules: Array.from({ length: 16 }, (_, i) => ({
          id: `r-${i}`,
          match: { labels: [`l-${i}`] },
          requireCapabilities: ['linux'],
        })),
      });

      const changeReq = await f.put(
        'change_request',
        {
          ...envelope('cr-106'),
          runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Add prerequisite despite oversized crew.yaml',
            affectedTaskIds: [String(coreTask.taskId)],
            evidenceDigest: digest('cr-106'),
          },
        },
        tokens.operator,
      );
      const statusBeforeAmend = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-amend-106',
        runId,
      });
      const amended = await f.put(
        'change_amend',
        {
          ...envelope('amend-106'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(statusBeforeAmend.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          changeRequestId: String(changeReq.requestId),
          newTasks: [planTask('prereq', 'Touch engine/util.ts', 'Util change.')],
          addDependencies: [{ taskId: String(coreTask.taskId), dependsOn: ['prereq'] }],
        },
        tokens.contributor,
      );
      expect(amended.effectiveVerificationPolicy).toEqual(pinnedPolicy);
      const prereq = ((amended.tasks as Array<Rec>) ?? []).find((t) => t.key === 'prereq')!;
      expect(prereq.workChecks).toEqual([engineWorkCheck]);
      expect(
        f.getStore().getSharedRun(tenant, runId)?.taskLabels[String(prereq.taskId)]?.capabilities,
      ).toEqual(['linux', 'gpu']);
    } finally {
      await f.close();
    }
  });

  it('keeps QA-only rules isolated to QA stage without pinning unrelated work or review tasks', async () => {
    const f = await policyFixture(kind, {
      policyVersion: 'qa-only-v1',
      checks: {
        [qaOnlyCheck]: pinFor(qaOnlyCheck),
      },
      rules: [
        {
          id: 'qa-only-rule',
          match: { labels: ['qa-gated'], roles: ['qa'] },
          requireChecks: [qaOnlyCheck],
        },
      ],
    });
    try {
      await f.put('scope_put', {
        ...scopeInput(),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
      });
      const planner = await f.setupGrantAndPlanner();

      const admitted = await f.seedAndAdmit({
        id: '103',
        number: 103,
        title: 'Implement regular feature',
        body: 'General implementation work.',
        labels: ['postbox', 'qa-gated'],
      });
      const runId = String(admitted.runId);
      const policy = obj(admitted.effectiveVerificationPolicy);
      expect(policy.stageChecks).toEqual({
        work: [],
        review: [],
        qa: [qaOnlyCheck],
      });
      expect(admitted.qaChecks).toEqual([qaOnlyCheck]);

      const planLease = await f.claimPlanning(runId, planner);
      const design = hDesign(f.h);
      const statusBefore = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-103',
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope('plan-103'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(statusBefore.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([
            planTask('feature', 'Implement src/feature.ts', 'Regular implementation task.'),
          ]),
        },
        tokens.contributor,
      );

      expect(planned.qaChecks).toEqual([qaOnlyCheck]);
      for (const t of planned.tasks as Array<Rec>) {
        expect(t.workChecks).toBeUndefined();
        expect(t.reviewChecks).toBeUndefined();
      }
      const stored = f.getStore().getSharedRun(tenant, runId)!;
      for (const label of Object.values(stored.taskLabels)) {
        expect(label.capabilities).toEqual([]);
        expect(label.reviewCapabilities).toEqual([]);
        expect(label.workChecks).toBeUndefined();
        expect(label.reviewChecks).toBeUndefined();
      }
    } finally {
      await f.close();
    }
  });

  it('monotonically derives checks from planned and actual paths per stage via pure helper without uncalled recordObservedPaths mutator', async () => {
    const f = await policyFixture(kind, {
      policyVersion: 'paths-v1',
      checks: {
        [engineWorkCheck]: pinFor(engineWorkCheck),
        [secReviewCheck]: pinFor(secReviewCheck),
        [qaOnlyCheck]: pinFor(qaOnlyCheck),
      },
      rules: [
        {
          id: 'engine-work',
          match: { paths: ['engine/**'], roles: ['dev'] },
          requireCapabilities: ['gpu'],
          requireChecks: [engineWorkCheck],
        },
        {
          id: 'security-review',
          match: { paths: ['security/**'], roles: ['reviewer'] },
          requireChecks: [secReviewCheck],
        },
        {
          id: 'restricted-qa',
          match: { paths: ['restricted/**'], roles: ['qa'] },
          requireChecks: [qaOnlyCheck],
        },
      ],
    });
    try {
      expect('recordObservedPaths' in f.getShared()).toBe(false);

      await f.put('scope_put', {
        ...scopeInput(),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        maxConcurrent: 4,
      });
      const planner = await f.setupGrantAndPlanner();

      const admitted = await f.seedAndAdmit({
        id: '104',
        number: 104,
        title: 'Docs cleanup',
        body: 'Touch docs/readme.md only initially.',
        labels: ['postbox'],
      });
      const runId = String(admitted.runId);
      expect(admitted.qaChecks).toBeUndefined();

      // Remove rules from crew.yaml after admission; pinned policy rules must still fire on planned paths.
      f.writeCrewPlacement({ policyVersion: 'wiped', rules: [] });

      const planLease = await f.claimPlanning(runId, planner);
      const design = hDesign(f.h);
      const statusBefore = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-104',
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope('plan-104'),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(statusBefore.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([
            planTask('work-item', 'Update engine/runner.ts', 'Planner mentions engine path only.'),
          ]),
        },
        tokens.contributor,
      );

      const workTask = ((planned.tasks as Array<Rec>) ?? []).find((t) => t.key === 'work-item')!;
      const taskId = String(workTask.taskId);
      expect(workTask.workChecks).toEqual([engineWorkCheck]);
      expect(workTask.reviewChecks).toBeUndefined();
      expect(planned.qaChecks).toBeUndefined();

      const runAfterPlan = f.getStore().getSharedRun(tenant, runId)!;
      expect(runAfterPlan.taskLabels[taskId]!.capabilities).toEqual(['gpu']);
      expect(runAfterPlan.taskLabels[taskId]!.capabilities).not.toContain(engineWorkCheck);
      expect(runAfterPlan.taskLabels[taskId]!.reviewCapabilities).toEqual([]);

      // Pure monotonic derivation for task (work/review) and integrated QA actual paths — never mutates stored run.
      const derive = getDeriver();
      const pinned = runAfterPlan.effectiveVerificationPolicy!;
      const beforeSnapshot = JSON.stringify(f.getStore().getSharedRun(tenant, runId));

      const nextWork = derive(pinned, {
        issueLabels: ['postbox'],
        plannedPaths: ['engine/runner.ts'],
        actualPaths: ['security/auth.ts', 'restricted/gate.txt'],
        currentChecks: workTask.workChecks as string[],
        stage: 'work',
      });
      const nextReview = derive(pinned, {
        issueLabels: ['postbox'],
        plannedPaths: ['engine/runner.ts'],
        actualPaths: ['security/auth.ts', 'restricted/gate.txt'],
        currentChecks: [],
        stage: 'review',
      });
      const nextQa = derive(pinned, {
        issueLabels: ['postbox'],
        plannedPaths: ['engine/runner.ts'],
        actualPaths: ['security/auth.ts', 'restricted/gate.txt'],
        currentChecks: [],
        stage: 'qa',
      });

      expect(nextWork).toEqual([engineWorkCheck]);
      expect(nextReview).toEqual([secReviewCheck]);
      expect(nextQa).toEqual([qaOnlyCheck]);

      // Harmless subsequent actual paths never remove previously derived checks.
      expect(
        derive(pinned, {
          issueLabels: ['postbox'],
          actualPaths: ['docs/readme.md'],
          currentChecks: nextReview,
          stage: 'review',
        }),
      ).toEqual([secReviewCheck]);
      expect(
        derive(pinned, {
          issueLabels: ['postbox'],
          actualPaths: ['docs/readme.md'],
          currentChecks: nextQa,
          stage: 'qa',
        }),
      ).toEqual([qaOnlyCheck]);

      // Stored state was never mutated by pure derivation.
      expect(JSON.stringify(f.getStore().getSharedRun(tenant, runId))).toBe(beforeSnapshot);

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const finalStatus = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'status-final-104',
        runId,
      });
      const finalTask = ((finalStatus.tasks as Array<Rec>) ?? []).find((t) => t.taskId === taskId)!;
      expect(finalTask.workChecks).toEqual([engineWorkCheck]);
      expect(finalTask.reviewChecks).toBeUndefined();
      expect(finalStatus.qaChecks).toBeUndefined();
    } finally {
      await f.close();
    }
  });

  it('fails closed on positive advancement when path-based check rules apply without actual-path authority, without blocking unrelated work for QA-only rules', async () => {
    const f = await policyFixture(kind);
    try {
      const gate = getPathGate();
      expect(gate(undefined, 'work')).toBe(false);
      expect(gate(undefined, 'review')).toBe(false);
      expect(gate(undefined, 'qa')).toBe(false);

      const labelOnlyPolicy = deriveEffectiveVerificationPolicy({
        policyVersion: 'labels-only',
        checks: { [engineWorkCheck]: pinFor(engineWorkCheck) },
        rules: [{ id: 'l', match: { labels: ['strict'] }, requireChecks: [engineWorkCheck] }],
      });
      expect(gate(labelOnlyPolicy, 'work')).toBe(false);
      expect(gate(labelOnlyPolicy, 'review')).toBe(false);
      expect(gate(labelOnlyPolicy, 'qa')).toBe(false);

      // --- Sub-check A: dev path-check rule blocks outcome:'completed' before mutating state, allows outcome:'failed'. ---
      await f.put('scope_put', {
        ...scopeInput('scope-gate-dev'),
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a', 'pool-b'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['test'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'dev-path-gate-v1',
          checks: { [engineWorkCheck]: pinFor(engineWorkCheck) },
          rules: [
            {
              id: 'dev-path',
              match: { paths: ['engine/**'], roles: ['dev'] },
              requireChecks: [engineWorkCheck],
            },
          ],
        },
      });
      const planner = await f.setupGrantAndPlanner({
        protocolCapabilities: ['verification-jobs-v1'],
      });
      const reviewer = await f.setupOtherAgent();
      const design = hDesign(f.h);

      const runDev = String(
        (
          await f.seedAndAdmit({
            id: '201',
            number: 201,
            title: 'Docs only',
            body: 'No engine path planned.',
            labels: ['postbox'],
          })
        ).runId,
      );
      const planLeaseDev = await f.claimPlanning(runDev, planner, '201');
      const statusDev = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-201',
        runId: runDev,
      });
      const plannedDev = await f.put(
        'plan',
        {
          ...envelope('plan-201'),
          runId: runDev,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLeaseDev.processInstanceId),
          assignmentId: String(planLeaseDev.assignmentId),
          token: String(planLeaseDev.token),
          planningAttempt: Number(planLeaseDev.planningAttempt),
          expectedRevision: Number(statusDev.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('t-dev', 'Docs update', 'Update readme only.')]),
        },
        tokens.contributor,
      );
      const devTaskId = String(
        ((plannedDev.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-dev')!.taskId,
      );
      const workLeaseDev = await f.claimWork(runDev, planner, devTaskId, '201-work');

      const blockedWork = await f.call(
        'outcome',
        outcomePayload('201-complete', runDev, planner, workLeaseDev, devTaskId, ['test']),
        tokens.contributor,
      );
      expect(blockedWork.status).toBe(409);
      expect(blockedWork.body.code).toBe('DEPENDENCY_BLOCKED');
      expect(f.getStore().getTask(tenant, devTaskId)?.state).toBe('claimed');
      expect(f.getStore().getSharedRun(tenant, runDev)?.coordination?.outcomes).toHaveLength(0);

      // Non-positive outcome ('failed') is not blocked by the positive-advancement gate.
      const failedWork = await f.put(
        'outcome',
        outcomePayload('201-fail', runDev, planner, workLeaseDev, devTaskId, [], 'failed'),
        tokens.contributor,
      );
      expect(failedWork.state).toBe('failed');

      // --- Sub-check B: reviewer path-check rule allows work completion, blocks review:'SHIP', allows review:'NEEDS_WORK'. ---
      await f.put('scope_put', {
        ...scopeInput('scope-gate-rev'),
        expectedRevision: 1,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a', 'pool-b'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['test'],
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'rev-path-gate-v1',
          checks: { [secReviewCheck]: pinFor(secReviewCheck) },
          rules: [
            {
              id: 'rev-path',
              match: { paths: ['security/**'], roles: ['reviewer'] },
              requireChecks: [secReviewCheck],
            },
          ],
        },
      });
      const runRev = String(
        (
          await f.seedAndAdmit({
            id: '202',
            number: 202,
            title: 'Regular change',
            body: 'No security path planned.',
            labels: ['postbox'],
          })
        ).runId,
      );
      const planLeaseRev = await f.claimPlanning(runRev, planner, '202');
      const statusRev = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-202',
        runId: runRev,
      });
      const plannedRev = await f.put(
        'plan',
        {
          ...envelope('plan-202'),
          runId: runRev,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLeaseRev.processInstanceId),
          assignmentId: String(planLeaseRev.assignmentId),
          token: String(planLeaseRev.token),
          planningAttempt: Number(planLeaseRev.planningAttempt),
          expectedRevision: Number(statusRev.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('t-rev', 'Regular task', 'Update readme.')]),
        },
        tokens.contributor,
      );
      const revTaskId = String(
        ((plannedRev.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-rev')!.taskId,
      );
      const workLeaseRev = await f.claimWork(runRev, planner, revTaskId, '202-work');
      const revOutcome = outcomePayload('202-ok', runRev, planner, workLeaseRev, revTaskId, [
        'test',
      ]);
      expect((await f.put('outcome', revOutcome, tokens.contributor)).state).toBe(
        'awaiting_review',
      );

      const reviewLease = await f.claimReview(runRev, reviewer, revTaskId, '202-rev');
      const blockedReview = await f.call(
        'review',
        {
          ...envelope('review-202-ship'),
          runId: runRev,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: String(reviewLease.processInstanceId),
          assignmentId: String(reviewLease.assignmentId),
          token: String(reviewLease.token),
          taskId: revTaskId,
          attempt: Number(reviewLease.attempt),
          sourceDigest: revOutcome.sourceDigest,
          evidenceDigest: digest('rev-ev-202'),
          decision: 'SHIP',
          feedback: 'Looks good',
        },
        tokens.other,
      );
      expect(blockedReview.status).toBe(409);
      expect(blockedReview.body.code).toBe('DEPENDENCY_BLOCKED');
      expect(f.getStore().listReviewsForTask(revTaskId)).toHaveLength(0);

      // Non-positive review decision ('NEEDS_WORK') is not blocked.
      const needsWork = await f.put(
        'review',
        {
          ...envelope('review-202-nw'),
          runId: runRev,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: String(reviewLease.processInstanceId),
          assignmentId: String(reviewLease.assignmentId),
          token: String(reviewLease.token),
          taskId: revTaskId,
          attempt: Number(reviewLease.attempt),
          sourceDigest: revOutcome.sourceDigest,
          evidenceDigest: digest('rev-ev-202-nw'),
          decision: 'NEEDS_WORK',
          feedback: 'Needs changes',
        },
        tokens.other,
      );
      expect(needsWork.attempt).toBe(1);

      // --- Sub-check C: QA-only path-check rule does NOT block unrelated work or review, but fails closed on QA_PASS. ---
      await f.put('scope_put', {
        ...scopeInput('scope-gate-qa'),
        expectedRevision: 2,
        eligibleLabel: 'postbox',
        allowedPoolIds: ['pool-a', 'pool-b'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['test'],
        qaStage: 'required',
        maxConcurrent: 4,
        verificationPolicy: {
          policyVersion: 'qa-path-gate-v1',
          checks: { [qaOnlyCheck]: pinFor(qaOnlyCheck) },
          rules: [
            {
              id: 'qa-path',
              match: { paths: ['restricted/**'], roles: ['qa'] },
              requireChecks: [qaOnlyCheck],
            },
          ],
        },
      });
      const runQa = String(
        (
          await f.seedAndAdmit({
            id: '203',
            number: 203,
            title: 'Regular feature with QA-only path rule',
            body: 'QA path rule must not block unrelated dev/review.',
            labels: ['postbox'],
          })
        ).runId,
      );
      const planLeaseQa = await f.claimPlanning(runQa, planner, '203');
      const statusQa = await f.put('status', {
        contractVersion: '1.0',
        correlationId: 'rev-203',
        runId: runQa,
      });
      const plannedQa = await f.put(
        'plan',
        {
          ...envelope('plan-203'),
          runId: runQa,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLeaseQa.processInstanceId),
          assignmentId: String(planLeaseQa.assignmentId),
          token: String(planLeaseQa.token),
          planningAttempt: Number(planLeaseQa.planningAttempt),
          expectedRevision: Number(statusQa.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('t-qa', 'Regular task', 'Docs update.')]),
        },
        tokens.contributor,
      );
      const qaTaskId = String(
        ((plannedQa.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-qa')!.taskId,
      );
      const workLeaseQa = await f.claimWork(runQa, planner, qaTaskId, '203-work');
      const qaWorkOutcome = outcomePayload('203-ok', runQa, planner, workLeaseQa, qaTaskId, [
        'test',
      ]);
      expect((await f.put('outcome', qaWorkOutcome, tokens.contributor)).state).toBe(
        'awaiting_review',
      );

      const reviewLeaseQa = await f.claimReview(runQa, reviewer, qaTaskId, '203-rev');
      const shipQa = await f.put(
        'review',
        {
          ...envelope('review-203-ship'),
          runId: runQa,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: String(reviewLeaseQa.processInstanceId),
          assignmentId: String(reviewLeaseQa.assignmentId),
          token: String(reviewLeaseQa.token),
          taskId: qaTaskId,
          attempt: Number(reviewLeaseQa.attempt),
          sourceDigest: qaWorkOutcome.sourceDigest,
          evidenceDigest: digest('rev-ev-203'),
          decision: 'SHIP',
          feedback: 'Approved unrelated work',
        },
        tokens.other,
      );
      expect(shipQa.state).toBe('accepted');

      // Stage a real active QA assignment in `in_qa` and verify QA_PASS fails closed while QA_FAIL is allowed.
      const intSha = 'a'.repeat(40);
      const treeSha = 'b'.repeat(40);
      const runRecord = f.getStore().getSharedRun(tenant, runQa)!;
      runRecord.qaState = 'in_qa';
      runRecord.qaAttempt = 0;
      runRecord.reviewedIntegrationSha = intSha;
      runRecord.reviewedIntegrationTreeSha = treeSha;
      runRecord.coordination!.invitations.push({
        messageId: 'qa-invite-203',
        mailboxActorId: runRecord.coordination!.coordinatorActorId,
        kind: 'qa',
        attempt: 0,
        reviewedIntegrationSha: intSha,
        state: 'active',
        eligibilityGeneration: 1,
      });
      f.getStore().putSharedRun(runRecord);

      if (kind === 'sqlite') {
        await f.reopen();
      }

      const qaLease = await f.put(
        'claim',
        {
          ...envelope('claim-qa-203'),
          kind: 'qa',
          runId: runQa,
          expectedAttempt: 0,
          expectedIntegrationSha: intSha,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: 'proc-qa-203',
          invitationMessageId: 'qa-invite-203',
        },
        tokens.other,
      );
      const qaBase = {
        runId: runQa,
        sessionId: reviewer.sessionId,
        generation: reviewer.generation,
        processInstanceId: String(qaLease.processInstanceId),
        assignmentId: String(qaLease.assignmentId),
        token: String(qaLease.token),
        attempt: 0,
        reviewedIntegrationSha: intSha,
        headSha: intSha,
        observedTreeSha: treeSha,
        worktreeDirty: false,
      };
      const blockedQaPass = await f.call(
        'qa_submit',
        {
          ...envelope('qa-pass-203'),
          ...qaBase,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Acceptance met', passed: true }],
          commandEvidence: [{ command: 'npm test', exitCode: 0 }],
          findings: [],
        },
        tokens.other,
      );
      expect(blockedQaPass.status).toBe(409);
      expect(blockedQaPass.body.code).toBe('DEPENDENCY_BLOCKED');
      const runAfterBlockedQa = f.getStore().getSharedRun(tenant, runQa)!;
      expect(runAfterBlockedQa.qaState).toBe('in_qa');
      expect(runAfterBlockedQa.qaReports ?? []).toHaveLength(0);
      expect(
        runAfterBlockedQa.coordination?.assignments.find(
          (a) => a.assignmentId === String(qaLease.assignmentId),
        )?.state,
      ).toBe('active');

      // Non-positive QA_FAIL is not blocked by the missing-authority gate.
      const qaFail = await f.put(
        'qa_submit',
        {
          ...envelope('qa-fail-203'),
          ...qaBase,
          verdict: 'QA_FAIL',
          criteriaChecks: [{ criterion: 'Acceptance met', passed: false }],
          commandEvidence: [{ command: 'npm test', exitCode: 1 }],
          findings: [
            {
              id: 'qa-f-1',
              severity: 'P1',
              filePath: 'README.md',
              line: 1,
              inDiff: true,
              title: 'Synthetic QA failure',
              detail: 'Reproduce failure',
            },
          ],
        },
        tokens.other,
      );
      expect(qaFail.verdict).toBe('QA_FAIL');
      expect(f.getStore().getSharedRun(tenant, runQa)?.qaState).toBe('failed');
    } finally {
      await f.close();
    }
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s attempt 2 blocking regressions (P1 label-only gates & P2 pin conflicts)',
  (kind) => {
    it('fails closed for nonempty label-only pinned stage checks (including unconfigured IDs) without blocking unrelated stages or negative outcomes', async () => {
      const f = await policyFixture(kind);
      try {
        let readinessProbeSeq = 0;
        const readyOfferFor = (checkId: string, seed = checkId) => {
          const pin = pinFor(seed);
          const nowMs = f.h.clock.now().getTime();
          return {
            scopeId: 'scope',
            checkId,
            profileVersion: pin.profileVersion,
            profileDigest: pin.profileDigest,
            inputsDigest: pin.inputsDigest,
            requiredCapabilities: [],
            probedAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 30_000).toISOString(),
            probeDigest: digest(`policy-readiness:${kind}:${++readinessProbeSeq}:${checkId}`),
          };
        };
        const heartbeatReadiness = async (
          session: { sessionId: string; generation: number },
          token: string,
          requestId: string,
          checkIds: string[],
        ) => {
          f.h.clock.advanceMs(1_000);
          await f.put(
            'heartbeat',
            {
              ...envelope(requestId),
              scopeId: 'scope',
              sessionId: session.sessionId,
              generation: session.generation,
              activity: 'idle',
              readiness: checkIds.map((checkId) => readyOfferFor(checkId)),
            },
            token,
          );
        };

        // --- Sub-case A: label-only work check (B4 gates unready inbox/claim; B1b blocks completed even if worker sends matching check name, allows failed). ---
        await f.put('scope_put', {
          ...scopeInput('scope-label-work'),
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          requiredChecks: ['test'],
          maxConcurrent: 4,
          verificationPolicy: {
            policyVersion: 'label-work-v1',
            checks: { 'local.work': pinFor('local.work') },
            rules: [
              {
                id: 'label-work-rule',
                match: { labels: ['strict'], roles: ['dev'] },
                requireChecks: ['local.work'],
              },
            ],
          },
        });
        const planner = await f.setupGrantAndPlanner({
          protocolCapabilities: ['verification-jobs-v1'],
        });
        const reviewer = await f.setupOtherAgent();
        const design = hDesign(f.h);
        const runWork = String(
          (
            await f.seedAndAdmit({
              id: '301',
              number: 301,
              title: 'Label-gated work',
              body: 'No path rule.',
              labels: ['postbox', 'strict'],
            })
          ).runId,
        );
        const planLeaseWork = await f.claimPlanning(runWork, planner, '301');
        const statusWork = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-301',
          runId: runWork,
        });
        const plannedWork = await f.put(
          'plan',
          {
            ...envelope('plan-301'),
            runId: runWork,
            sessionId: planner.sessionId,
            generation: planner.generation,
            processInstanceId: String(planLeaseWork.processInstanceId),
            assignmentId: String(planLeaseWork.assignmentId),
            token: String(planLeaseWork.token),
            planningAttempt: Number(planLeaseWork.planningAttempt),
            expectedRevision: Number(statusWork.revision),
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([planTask('t-lwork', 'Regular work', 'No path.')]),
          },
          tokens.contributor,
        );
        const workTaskId = String(
          ((plannedWork.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-lwork')!.taskId,
        );
        // Without readiness for local.work, B4 hides the work invitation from inbox.
        expect(
          (await f.inboxFor(planner, 'worker', tokens.contributor, 'inbox-301-unready')).filter(
            (entry) =>
              entry.kind === 'work_available' &&
              entry.runId === runWork &&
              entry.taskId === workTaskId,
          ),
        ).toEqual([]);
        await heartbeatReadiness(planner, tokens.contributor, 'hb-301-work-ready', ['local.work']);
        const workLease = await f.claimWork(runWork, planner, workTaskId, '301-work');

        // Legacy ['test'] only -> must fail closed.
        const blockedLegacy = await f.call(
          'outcome',
          outcomePayload('301-legacy', runWork, planner, workLease, workTaskId, ['test']),
          tokens.contributor,
        );
        expect(blockedLegacy.status).toBe(409);
        expect(blockedLegacy.body.code).toBe('DEPENDENCY_BLOCKED');

        // Even worker-supplied ['test', 'local.work'] is NOT trusted check receipt authority -> must fail closed.
        const blockedSelfClaim = await f.call(
          'outcome',
          outcomePayload('301-self', runWork, planner, workLease, workTaskId, [
            'test',
            'local.work',
          ]),
          tokens.contributor,
        );
        expect(blockedSelfClaim.status).toBe(409);
        expect(blockedSelfClaim.body.code).toBe('DEPENDENCY_BLOCKED');
        expect(f.getStore().getTask(tenant, workTaskId)?.state).toBe('claimed');
        expect(f.getStore().getSharedRun(tenant, runWork)?.coordination?.outcomes).toHaveLength(0);

        // Negative outcome still succeeds.
        const failed = await f.put(
          'outcome',
          outcomePayload('301-fail', runWork, planner, workLease, workTaskId, [], 'failed'),
          tokens.contributor,
        );
        expect(failed.state).toBe('failed');

        // Clear planner's work readiness offer before later sub-cases.
        await heartbeatReadiness(planner, tokens.contributor, 'hb-301-clear', []);

        // --- Sub-case B1: label-only unconfigured review check (allows work completion, fails closed at inbox/claim with zero attempt burn). ---
        await f.put('scope_put', {
          ...scopeInput('scope-label-rev'),
          expectedRevision: 1,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          requiredChecks: ['test'],
          maxConcurrent: 4,
          verificationPolicy: {
            policyVersion: 'label-rev-v1',
            rules: [
              {
                id: 'label-rev-unconfigured',
                match: { labels: ['strict'], roles: ['reviewer'] },
                requireChecks: ['local.unconfigured-review'],
              },
            ],
          },
        });
        const runRev = String(
          (
            await f.seedAndAdmit({
              id: '302',
              number: 302,
              title: 'Label-gated review (unconfigured)',
              body: 'No path rule.',
              labels: ['postbox', 'strict'],
            })
          ).runId,
        );
        const planLeaseRev = await f.claimPlanning(runRev, planner, '302');
        const statusRev = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-302',
          runId: runRev,
        });
        const plannedRev = await f.put(
          'plan',
          {
            ...envelope('plan-302'),
            runId: runRev,
            sessionId: planner.sessionId,
            generation: planner.generation,
            processInstanceId: String(planLeaseRev.processInstanceId),
            assignmentId: String(planLeaseRev.assignmentId),
            token: String(planLeaseRev.token),
            planningAttempt: Number(planLeaseRev.planningAttempt),
            expectedRevision: Number(statusRev.revision),
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([planTask('t-lrev', 'Regular task', 'No path.')]),
          },
          tokens.contributor,
        );
        const revTaskId = String(
          ((plannedRev.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-lrev')!.taskId,
        );
        const workLeaseRev = await f.claimWork(runRev, planner, revTaskId, '302-work');
        const revOutcome = outcomePayload('302-ok', runRev, planner, workLeaseRev, revTaskId, [
          'test',
          'local.unconfigured-review',
        ]);
        expect((await f.put('outcome', revOutcome, tokens.contributor)).state).toBe(
          'awaiting_review',
        );
        // Unconfigured review check fails closed at inbox and direct claim without burning attempts.
        expect(
          (await f.inboxFor(reviewer, 'reviewer', tokens.other, 'inbox-302-unconfigured')).filter(
            (entry) =>
              entry.kind === 'review_available' &&
              entry.runId === runRev &&
              entry.taskId === revTaskId,
          ),
        ).toEqual([]);
        const unconfiguredRevInv = f
          .getStore()
          .getSharedRun(tenant, runRev)
          ?.coordination?.invitations.find(
            (entry) => entry.kind === 'review' && entry.taskId === revTaskId,
          );
        expect(unconfiguredRevInv).toBeDefined();
        if (!unconfiguredRevInv) throw new Error('expected active review invitation');
        const blockedUnconfiguredRevClaim = await f.call(
          'claim',
          {
            ...envelope('claim-302-unconfigured'),
            kind: 'review',
            runId: runRev,
            taskId: revTaskId,
            expectedAttempt: unconfiguredRevInv.attempt,
            expectedSourceDigest: unconfiguredRevInv.sourceDigest,
            sessionId: reviewer.sessionId,
            generation: reviewer.generation,
            processInstanceId: 'proc-302-unconfigured',
            invitationMessageId: unconfiguredRevInv.messageId,
          },
          tokens.other,
        );
        expect(blockedUnconfiguredRevClaim.status).toBe(403);
        expect(f.getStore().getTask(tenant, revTaskId)?.attempt).toBe(0);
        expect(f.getStore().listReviewsForTask(revTaskId)).toHaveLength(0);

        // --- Sub-case B2: label-only configured review check (gates unready inbox/claim, blocks SHIP, allows NEEDS_WORK). ---
        await f.put('scope_put', {
          ...scopeInput('scope-label-rev-cfg'),
          expectedRevision: 2,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          requiredChecks: ['test'],
          maxConcurrent: 4,
          verificationPolicy: {
            policyVersion: 'label-rev-cfg-v1',
            checks: { 'local.review': pinFor('local.review') },
            rules: [
              {
                id: 'label-rev-configured',
                match: { labels: ['strict'], roles: ['reviewer'] },
                requireChecks: ['local.review'],
              },
            ],
          },
        });
        const runRevCfg = String(
          (
            await f.seedAndAdmit({
              id: '3022',
              number: 3022,
              title: 'Label-gated review (configured)',
              body: 'No path rule.',
              labels: ['postbox', 'strict'],
            })
          ).runId,
        );
        const planLeaseRevCfg = await f.claimPlanning(runRevCfg, planner, '302b');
        const statusRevCfg = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-302b',
          runId: runRevCfg,
        });
        const plannedRevCfg = await f.put(
          'plan',
          {
            ...envelope('plan-302b'),
            runId: runRevCfg,
            sessionId: planner.sessionId,
            generation: planner.generation,
            processInstanceId: String(planLeaseRevCfg.processInstanceId),
            assignmentId: String(planLeaseRevCfg.assignmentId),
            token: String(planLeaseRevCfg.token),
            planningAttempt: Number(planLeaseRevCfg.planningAttempt),
            expectedRevision: Number(statusRevCfg.revision),
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([planTask('t-lrev-cfg', 'Regular task', 'No path.')]),
          },
          tokens.contributor,
        );
        const revCfgTaskId = String(
          ((plannedRevCfg.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-lrev-cfg')!.taskId,
        );
        const workLeaseRevCfg = await f.claimWork(runRevCfg, planner, revCfgTaskId, '302b-work');
        const revCfgOutcome = outcomePayload(
          '302b-ok',
          runRevCfg,
          planner,
          workLeaseRevCfg,
          revCfgTaskId,
          ['test', 'local.review'],
        );
        expect((await f.put('outcome', revCfgOutcome, tokens.contributor)).state).toBe(
          'awaiting_review',
        );
        // Without readiness for local.review, B4 hides the review invitation from inbox.
        expect(
          (await f.inboxFor(reviewer, 'reviewer', tokens.other, 'inbox-302b-unready')).filter(
            (entry) =>
              entry.kind === 'review_available' &&
              entry.runId === runRevCfg &&
              entry.taskId === revCfgTaskId,
          ),
        ).toEqual([]);
        await heartbeatReadiness(reviewer, tokens.other, 'hb-302b-rev-ready', ['local.review']);
        const reviewLease = await f.claimReview(runRevCfg, reviewer, revCfgTaskId, '302b-rev');
        const blockedShip = await f.call(
          'review',
          {
            ...envelope('rev-302b-ship'),
            runId: runRevCfg,
            sessionId: reviewer.sessionId,
            generation: reviewer.generation,
            processInstanceId: String(reviewLease.processInstanceId),
            assignmentId: String(reviewLease.assignmentId),
            token: String(reviewLease.token),
            taskId: revCfgTaskId,
            attempt: Number(reviewLease.attempt),
            sourceDigest: revCfgOutcome.sourceDigest,
            evidenceDigest: digest('rev-ev-302b'),
            decision: 'SHIP',
            feedback: 'Attempting ship without trusted receipt',
          },
          tokens.other,
        );
        expect(blockedShip.status).toBe(409);
        expect(blockedShip.body.code).toBe('DEPENDENCY_BLOCKED');
        expect(f.getStore().listReviewsForTask(revCfgTaskId)).toHaveLength(0);

        const nw = await f.put(
          'review',
          {
            ...envelope('rev-302b-nw'),
            runId: runRevCfg,
            sessionId: reviewer.sessionId,
            generation: reviewer.generation,
            processInstanceId: String(reviewLease.processInstanceId),
            assignmentId: String(reviewLease.assignmentId),
            token: String(reviewLease.token),
            taskId: revCfgTaskId,
            attempt: Number(reviewLease.attempt),
            sourceDigest: revCfgOutcome.sourceDigest,
            evidenceDigest: digest('rev-ev-302b-nw'),
            decision: 'NEEDS_WORK',
            feedback: 'Negative decision allowed',
          },
          tokens.other,
        );
        expect(nw.attempt).toBe(1);

        // Clear reviewer's review readiness offer before Sub-case C.
        await heartbeatReadiness(reviewer, tokens.other, 'hb-302b-clear', []);

        // --- Sub-case C: label-only QA check (allows work & review SHIP, gates unready QA claim, blocks QA_PASS, allows QA_FAIL). ---
        await f.put('scope_put', {
          ...scopeInput('scope-label-qa'),
          expectedRevision: 3,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          requiredChecks: ['test'],
          qaStage: 'required',
          maxConcurrent: 4,
          verificationPolicy: {
            policyVersion: 'label-qa-v1',
            checks: { [qaOnlyCheck]: pinFor(qaOnlyCheck) },
            rules: [
              {
                id: 'label-qa-rule',
                match: { labels: ['strict'], roles: ['qa'] },
                requireChecks: [qaOnlyCheck],
              },
            ],
          },
        });
        const runQa = String(
          (
            await f.seedAndAdmit({
              id: '303',
              number: 303,
              title: 'Label-gated QA',
              body: 'QA label rule must not block dev/review.',
              labels: ['postbox', 'strict'],
            })
          ).runId,
        );
        const planLeaseQa = await f.claimPlanning(runQa, planner, '303');
        const statusQa = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-303',
          runId: runQa,
        });
        const plannedQa = await f.put(
          'plan',
          {
            ...envelope('plan-303'),
            runId: runQa,
            sessionId: planner.sessionId,
            generation: planner.generation,
            processInstanceId: String(planLeaseQa.processInstanceId),
            assignmentId: String(planLeaseQa.assignmentId),
            token: String(planLeaseQa.token),
            planningAttempt: Number(planLeaseQa.planningAttempt),
            expectedRevision: Number(statusQa.revision),
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([planTask('t-lqa', 'Regular task', 'No path.')]),
          },
          tokens.contributor,
        );
        const qaTaskId = String(
          ((plannedQa.tasks as Array<Rec>) ?? []).find((t) => t.key === 't-lqa')!.taskId,
        );
        const workLeaseQa = await f.claimWork(runQa, planner, qaTaskId, '303-work');
        const qaOutcome = outcomePayload('303-ok', runQa, planner, workLeaseQa, qaTaskId, ['test']);
        expect((await f.put('outcome', qaOutcome, tokens.contributor)).state).toBe(
          'awaiting_review',
        );
        const reviewLeaseQa = await f.claimReview(runQa, reviewer, qaTaskId, '303-rev');
        expect(
          (
            await f.put(
              'review',
              {
                ...envelope('rev-303-ship'),
                runId: runQa,
                sessionId: reviewer.sessionId,
                generation: reviewer.generation,
                processInstanceId: String(reviewLeaseQa.processInstanceId),
                assignmentId: String(reviewLeaseQa.assignmentId),
                token: String(reviewLeaseQa.token),
                taskId: qaTaskId,
                attempt: Number(reviewLeaseQa.attempt),
                sourceDigest: qaOutcome.sourceDigest,
                evidenceDigest: digest('rev-ev-303'),
                decision: 'SHIP',
                feedback: 'Unrelated review allowed',
              },
              tokens.other,
            )
          ).state,
        ).toBe('accepted');

        const intSha = 'c'.repeat(40);
        const treeSha = 'd'.repeat(40);
        const qaRunRec = f.getStore().getSharedRun(tenant, runQa)!;
        qaRunRec.qaState = 'in_qa';
        qaRunRec.qaAttempt = 0;
        qaRunRec.reviewedIntegrationSha = intSha;
        qaRunRec.reviewedIntegrationTreeSha = treeSha;
        qaRunRec.coordination!.invitations.push({
          messageId: 'qa-invite-303',
          mailboxActorId: qaRunRec.coordination!.coordinatorActorId,
          kind: 'qa',
          attempt: 0,
          reviewedIntegrationSha: intSha,
          state: 'active',
          eligibilityGeneration: 1,
        });
        f.getStore().putSharedRun(qaRunRec);

        if (kind === 'sqlite') await f.reopen();

        // Unready QA claim fails closed (403 FORBIDDEN) without burning qaAttempt.
        const blockedQaClaim = await f.call(
          'claim',
          {
            ...envelope('claim-qa-303-unready'),
            kind: 'qa',
            runId: runQa,
            expectedAttempt: 0,
            expectedIntegrationSha: intSha,
            sessionId: reviewer.sessionId,
            generation: reviewer.generation,
            processInstanceId: 'proc-qa-303-unready',
            invitationMessageId: 'qa-invite-303',
          },
          tokens.other,
        );
        expect(blockedQaClaim.status).toBe(403);
        expect(f.getStore().getSharedRun(tenant, runQa)?.qaAttempt).toBe(0);

        await heartbeatReadiness(reviewer, tokens.other, 'hb-303-qa-ready', [qaOnlyCheck]);
        if (kind === 'sqlite') await f.reopen();

        const qaLease = await f.put(
          'claim',
          {
            ...envelope('claim-qa-303'),
            kind: 'qa',
            runId: runQa,
            expectedAttempt: 0,
            expectedIntegrationSha: intSha,
            sessionId: reviewer.sessionId,
            generation: reviewer.generation,
            processInstanceId: 'proc-qa-303',
            invitationMessageId: 'qa-invite-303',
          },
          tokens.other,
        );
        const qaBase = {
          runId: runQa,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: String(qaLease.processInstanceId),
          assignmentId: String(qaLease.assignmentId),
          token: String(qaLease.token),
          attempt: 0,
          reviewedIntegrationSha: intSha,
          headSha: intSha,
          observedTreeSha: treeSha,
          worktreeDirty: false,
        };
        const blockedQa = await f.call(
          'qa_submit',
          {
            ...envelope('qa-pass-303'),
            ...qaBase,
            verdict: 'QA_PASS',
            criteriaChecks: [{ criterion: 'Acceptance met', passed: true }],
            commandEvidence: [{ command: 'npm test', exitCode: 0 }],
            findings: [],
          },
          tokens.other,
        );
        expect(blockedQa.status).toBe(409);
        expect(blockedQa.body.code).toBe('DEPENDENCY_BLOCKED');
        expect(f.getStore().getSharedRun(tenant, runQa)?.qaState).toBe('in_qa');
        expect(f.getStore().getSharedRun(tenant, runQa)?.qaReports ?? []).toHaveLength(0);

        const qaFail = await f.put(
          'qa_submit',
          {
            ...envelope('qa-fail-303'),
            ...qaBase,
            verdict: 'QA_FAIL',
            criteriaChecks: [{ criterion: 'Acceptance met', passed: false }],
            commandEvidence: [{ command: 'npm test', exitCode: 1 }],
            findings: [
              {
                id: 'qa-f-303',
                severity: 'P1',
                filePath: 'README.md',
                line: 1,
                inDiff: true,
                title: 'Missing receipt',
                detail: 'Synthetic QA fail',
              },
            ],
          },
          tokens.other,
        );
        expect(qaFail.verdict).toBe('QA_FAIL');
      } finally {
        await f.close();
      }
    });

    it('fails closed on incompatible same-ID repository vs scope check pins before inserting a run, while allowing identical normalized pins and distinct IDs', async () => {
      const repoPin = {
        profileVersion: '1.0',
        profileDigest: digest('repo-profile'),
        inputsDigest: digest('repo-inputs'),
        requiredCapabilities: ['linux'],
      };
      const f = await policyFixture(kind, {
        policyVersion: 'repo-pin-v1',
        checks: { 'local.work': repoPin },
        rules: [
          {
            id: 'repo-work',
            match: { labels: ['strict'], roles: ['dev'] },
            requireChecks: ['local.work'],
          },
        ],
      });
      try {
        const incompatiblePins: Array<Record<string, unknown>> = [
          { ...repoPin, profileDigest: digest('other-profile') },
          { ...repoPin, inputsDigest: digest('other-inputs') },
          { ...repoPin, profileVersion: '2.0' },
          { ...repoPin, requiredCapabilities: ['gpu'] },
          { profileVersion: repoPin.profileVersion, profileDigest: repoPin.profileDigest },
        ];

        for (const [index, badPin] of incompatiblePins.entries()) {
          await f.put('scope_put', {
            ...scopeInput(`scope-conflict-${index}`),
            expectedRevision: index,
            eligibleLabel: 'postbox',
            allowedPoolIds: ['pool-a'],
            plannerPoolIds: ['pool-a'],
            maxConcurrent: 4,
            verificationPolicy: {
              policyVersion: 'scope-pin-v1',
              checks: {
                'local.work': badPin,
                'local.review': pinFor('scope-review'),
              },
              rules: [
                {
                  id: 'scope-review',
                  match: { labels: ['strict'], roles: ['reviewer'] },
                  requireChecks: ['local.review'],
                },
              ],
            },
          });
          f.h.issues.push({
            ...f.h.parent,
            id: String(400 + index),
            number: 400 + index,
            title: 'Conflicting pin test',
            body: 'Must fail closed.',
            labels: [{ name: 'postbox' }, { name: 'strict' }],
          });
          const res = await f.call('admit', {
            ...envelope(`admit-conflict-${index}`),
            scopeId: 'scope',
            parentIssueId: String(400 + index),
            parentIssueNumber: 400 + index,
          });
          expect(res.status).toBe(409);
          expect(res.body.code).toBe('CONFLICT');
          expect(f.getStore().listSharedRuns(tenant)).toHaveLength(0);
        }

        // Identical normalized pin (different key insertion order) + distinct check ID succeeds.
        const identicalPinReordered = {
          requiredCapabilities: ['linux'],
          inputsDigest: repoPin.inputsDigest,
          profileDigest: repoPin.profileDigest,
          profileVersion: repoPin.profileVersion,
        };
        await f.put('scope_put', {
          ...scopeInput('scope-compatible'),
          expectedRevision: incompatiblePins.length,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
          verificationPolicy: {
            policyVersion: 'scope-compatible-v1',
            checks: {
              'local.work': identicalPinReordered,
              'local.review': pinFor('scope-review'),
            },
            rules: [
              {
                id: 'scope-review',
                match: { labels: ['strict'], roles: ['reviewer'] },
                requireChecks: ['local.review'],
              },
            ],
          },
        });
        const admitted = await f.seedAndAdmit({
          id: '450',
          number: 450,
          title: 'Compatible pin test',
          body: 'Should succeed.',
          labels: ['postbox', 'strict'],
        });
        const pinned = obj(admitted.effectiveVerificationPolicy);
        expect(obj(pinned.checks)).toEqual({
          'local.review': pinFor('scope-review'),
          'local.work': repoPin,
        });
      } finally {
        await f.close();
      }
    });
  },
);

describe('verification policy contract projection (Finding 4)', () => {
  it('enforces closed check pin schemas, canonical check-ID keys, pin bounds, and 65-label match rules', () => {
    const policySchema = sharedDefinition('VerificationPolicy');
    const effectiveSchema = sharedDefinition('EffectiveVerificationPolicy');
    const validPin = pinFor('valid');

    // Malformed pin value rejected by projected contract.
    expect(Value.Check(policySchema, { rules: [], checks: { a: { cmd: 'unused' } } })).toBe(false);

    // Invalid keys rejected by BOTH TypeBox schema AND parseSharedInput.
    const invalidKeyCases: Array<Record<string, unknown>> = [
      { 'bad key': validPin },
      { '': validPin },
      { ['a'.repeat(129)]: validPin },
      { constructor: validPin },
      { prototype: validPin },
      JSON.parse(`{"__proto__":${JSON.stringify(validPin)}}`) as Record<string, unknown>,
    ];
    for (const checks of invalidKeyCases) {
      expect(Value.Check(policySchema, { rules: [], checks })).toBe(false);
      expect(() =>
        parseSharedInput('scope_put', {
          ...scopeInput('bad-key'),
          verificationPolicy: { rules: [], checks },
        }),
      ).toThrow();
    }

    // Valid 128-character check ID key accepted.
    const maxKey = 'a'.repeat(128);
    expect(Value.Check(policySchema, { rules: [], checks: { [maxKey]: validPin } })).toBe(true);

    // Exceeding MAX_CHECK_PINS (64) rejected.
    const tooManyPins: Record<string, unknown> = {};
    for (let i = 0; i <= MAX_CHECK_PINS; i += 1) {
      tooManyPins[`check.${i}`] = validPin;
    }
    expect(Value.Check(policySchema, { rules: [], checks: tooManyPins })).toBe(false);
    expect(() =>
      parseSharedInput('scope_put', {
        ...scopeInput('too-many-pins'),
        verificationPolicy: { rules: [], checks: tooManyPins },
      }),
    ).toThrow();

    // Valid 65-label repo rule derived by domain passes EffectiveVerificationPolicy schema.
    const labels65 = Array.from({ length: 65 }, (_, i) => `label-${i}`);
    const derived65 = deriveEffectiveVerificationPolicy(
      {
        policyVersion: 'labels-65',
        checks: { [engineWorkCheck]: validPin },
        rules: [
          {
            id: 'many-labels',
            match: { labels: labels65, roles: ['dev'] },
            requireChecks: [engineWorkCheck],
          },
        ],
      },
      { issueLabels: ['label-0'] },
    );
    expect(Value.Check(effectiveSchema, derived65)).toBe(true);

    // Advertised scope_put schema is $ref-free with closed patternProperties and maxProperties.
    const scopePutSchema = sharedSchema('scope_put') as Rec;
    expect(JSON.stringify(scopePutSchema)).not.toContain('"$ref"');
    const checksSchema = obj(
      obj(obj(obj(scopePutSchema.properties).verificationPolicy).properties).checks,
    );
    expect(checksSchema.additionalProperties).toBe(false);
    expect(checksSchema.maxProperties).toBe(MAX_CHECK_PINS);
    expect(checksSchema.patternProperties).toBeDefined();
    expect(Object.keys(obj(checksSchema.patternProperties))).toHaveLength(1);
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s non-opted-in compatibility and HTTP/MCP parity (B1b)',
  (kind) => {
    it('keeps legacy payloads identical for non-opted-in scopes and preserves HTTP/MCP parity on scope_put, status, plan, and change_amend', async () => {
      const h = await e2eHarness(kind);
      try {
        // 21 original shared tools + #43 postbox_shared_blackboard + 4 verification_* tools (inbox, claim, renew, report).
        expect(sharedCatalog).toHaveLength(26);
        const listed = await h.operator.listTools();
        // Operator bridge also exposes the 2 pool bundle tools (26 + 2 = 28, matching shared-026.parity.test.ts).
        expect(listed.tools).toHaveLength(28);
        expect(listed.tools.map((t) => t.name).sort()).toEqual(
          [
            ...sharedCatalog.map((t) => t.name),
            'postbox_pool_verification_bundle_read',
            'postbox_pool_verification_bundle_upload',
          ].sort(),
        );
        for (const tool of listed.tools) {
          expect(JSON.stringify(tool.inputSchema)).not.toContain('"$ref"');
        }
        const scopeToolSchema = listed.tools.find((t) => t.name === 'postbox_shared_scope_put')!
          .inputSchema as Rec;
        const advertisedChecks = obj(
          obj(obj(obj(scopeToolSchema.properties).verificationPolicy).properties).checks,
        );
        expect(advertisedChecks.additionalProperties).toBe(false);
        expect(advertisedChecks.maxProperties).toBe(MAX_CHECK_PINS);
        expect(advertisedChecks.patternProperties).toBeDefined();

        const httpScope = await fetch(h.coordinatorUrl + paths.scope_put, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens.operator}`,
          },
          body: JSON.stringify({
            ...scopeInput(),
            requestId: 'scope-http-legacy',
            eligibleLabel: 'postbox',
            allowedPoolIds: ['pool-a'],
            plannerPoolIds: ['pool-a'],
            maxConcurrent: 4,
          }),
        });
        expect(httpScope.status).toBe(200);
        const httpScopeBody = (await httpScope.json()) as Rec;
        expect(httpScopeBody).not.toHaveProperty('verificationPolicy');

        // Malformed check pin fails identically on HTTP and MCP before mutating scope revision.
        const badPinScopeInput = {
          ...scopeInput(),
          requestId: 'scope-bad-pin',
          expectedRevision: 1,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
          verificationPolicy: {
            rules: [],
            checks: { a: { cmd: 'unused' } },
          },
        };
        const badPinHttp = await fetch(h.coordinatorUrl + paths.scope_put, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens.operator}`,
          },
          body: JSON.stringify(badPinScopeInput),
        });
        const badPinMcp = await mcpResult(h.operator, 'scope_put', {
          ...badPinScopeInput,
          requestId: 'scope-bad-pin-mcp',
        });
        expect(badPinHttp.status).toBe(400);
        expect(badPinMcp.isError).toBe(true);
        expect(await badPinHttp.json()).toMatchObject({ code: 'BAD_REQUEST' });
        expect(badPinMcp.body).toMatchObject({ code: 'BAD_REQUEST' });
        expect(h.store.getSharedScope(tenant, 'scope')?.revision).toBe(1);

        // Admit a legacy non-opted-in issue and confirm no new policy fields appear.
        h.parent.title = 'Legacy issue';
        h.parent.body = 'No verification policy configured.';
        h.parent.labels = [{ name: 'postbox' }];
        const admitted = await fetch(h.coordinatorUrl + paths.admit, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens.operator}`,
          },
          body: JSON.stringify({
            ...envelope('admit-legacy'),
            scopeId: 'scope',
            parentIssueId: '30',
            parentIssueNumber: 1,
          }),
        });
        expect(admitted.status).toBe(200);
        const admittedBody = (await admitted.json()) as Rec;
        const legacyRunId = String(admittedBody.runId);
        expect(admittedBody).not.toHaveProperty('effectiveVerificationPolicy');
        expect(admittedBody).not.toHaveProperty('qaChecks');

        const statusInput = {
          contractVersion: '1.0',
          correlationId: 'status-parity',
          runId: legacyRunId,
        };
        const httpStatus = await fetch(h.coordinatorUrl + paths.status, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens.operator}`,
          },
          body: JSON.stringify(statusInput),
        });
        const mcpStatus = await mcpResult(h.operator, 'status', statusInput);
        expect(httpStatus.status).toBe(200);
        expect(mcpStatus.isError).toBe(false);
        const httpStatusBody = (await httpStatus.json()) as Rec;
        expect(mcpStatus.body).toEqual(httpStatusBody);
        expect(httpStatusBody).not.toHaveProperty('effectiveVerificationPolicy');
        expect(httpStatusBody).not.toHaveProperty('qaChecks');

        // Successful opted-in HTTP and MCP parity across scope_put, status, plan, and change_amend.
        const optedPolicy: PlacementConfig = {
          policyVersion: 'parity-v1',
          checks: {
            [qaOnlyCheck]: pinFor(qaOnlyCheck),
            [engineWorkCheck]: pinFor(engineWorkCheck),
          },
          rules: [
            {
              id: 'qa-strict',
              match: { labels: ['strict'], roles: ['qa'] },
              requireChecks: [qaOnlyCheck],
            },
            {
              id: 'engine-work',
              match: { paths: ['engine/**'], roles: ['dev'] },
              requireChecks: [engineWorkCheck],
            },
          ],
        };
        const optedScopeHttp = await fetch(h.coordinatorUrl + paths.scope_put, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${tokens.operator}`,
          },
          body: JSON.stringify({
            ...scopeInput('scope-opted-http'),
            expectedRevision: 1,
            eligibleLabel: 'postbox',
            allowedPoolIds: ['pool-a'],
            plannerPoolIds: ['pool-a'],
            maxConcurrent: 4,
            verificationPolicy: optedPolicy,
          }),
        });
        expect(optedScopeHttp.status).toBe(200);
        const optedScopeHttpBody = (await optedScopeHttp.json()) as Rec;
        expect(optedScopeHttpBody.verificationPolicy).toEqual(optedPolicy);

        const optedScopeMcp = await mcpResult(h.operator, 'scope_put', {
          ...scopeInput('scope-opted-mcp'),
          expectedRevision: 2,
          eligibleLabel: 'postbox',
          allowedPoolIds: ['pool-a'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
          verificationPolicy: optedPolicy,
        });
        expect(optedScopeMcp.isError).toBe(false);
        expect(optedScopeMcp.body.verificationPolicy).toEqual(
          optedScopeHttpBody.verificationPolicy,
        );

        // Configure contributor MCP bridge client for plan & change_amend parity.
        const contributorCredFile = join(h.root, 'contributor-parity-credential');
        const contributorConfigFile = join(h.root, 'contributor-parity-config.json');
        await writeFile(contributorCredFile, tokens.contributor, { mode: 0o600 });
        await writeFile(
          contributorConfigFile,
          JSON.stringify({
            ...JSON.parse(await readFile(h.ownerConfigs.a!, 'utf8')),
            credentialFile: contributorCredFile,
            coordinatorUrl: h.coordinatorUrl,
          }),
          { mode: 0o600 },
        );
        const contributorMcp = await h.bridge(contributorConfigFile);
        const contributor = h.shared.credentials[1]!;
        contributor.roles = ['planner', 'worker', 'reviewer', 'qa'];
        contributor.capabilities = ['linux', 'gpu'];
        contributor.workspaces = [{ ...workspace, id: 'ws-p' }];
        contributor.maxConcurrent = 8;

        const postJson = async (op: string, body: unknown, token: string): Promise<Rec> => {
          const r = await fetch(h.coordinatorUrl + paths[op], {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          });
          if (r.status !== 200) throw new Error(`${op} (${r.status}): ${await r.text()}`);
          return (await r.json()) as Rec;
        };

        await postJson(
          'grant_put',
          {
            ...grantInput('grant-p'),
            roles: ['planner', 'worker', 'reviewer', 'qa'],
            capabilities: ['linux', 'gpu'],
            workspaces: [{ ...workspace, id: 'ws-p' }],
            maxConcurrent: 4,
          },
          tokens.contributor,
        );
        const sess = await postJson(
          'host_register',
          {
            ...registerInput('reg-p'),
            roles: ['planner', 'worker', 'reviewer', 'qa'],
            capabilities: ['linux', 'gpu'],
            workspaceIds: ['ws-p'],
            maxConcurrent: 4,
          },
          tokens.contributor,
        );
        const sessionId = String(sess.sessionId);
        const generation = Number(sess.generation);

        h.issues.push({
          ...h.parent,
          id: '31',
          number: 2,
          title: 'Opted-in parity issue',
          body: 'Verify HTTP/MCP parity.',
          labels: [{ name: 'postbox' }, { name: 'strict' }],
        });
        const optedAdmit = await postJson(
          'admit',
          {
            ...envelope('admit-opted-1'),
            scopeId: 'scope',
            parentIssueId: '31',
            parentIssueNumber: 2,
          },
          tokens.operator,
        );
        const optedRunId = String(optedAdmit.runId);

        const optedStatusHttp = await postJson(
          'status',
          { contractVersion: '1.0', correlationId: 'st-opt-http', runId: optedRunId },
          tokens.operator,
        );
        const optedStatusMcp = await mcpResult(h.operator, 'status', {
          contractVersion: '1.0',
          correlationId: 'st-opt-mcp',
          runId: optedRunId,
        });
        expect(optedStatusMcp.isError).toBe(false);
        expect(optedStatusMcp.body).toEqual(optedStatusHttp);
        expect(optedStatusHttp.qaChecks).toEqual([qaOnlyCheck]);
        expect(optedStatusHttp.effectiveVerificationPolicy).toBeDefined();

        const inbox = await postJson(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'inb-p',
            scopeId: 'scope',
            sessionId,
            generation,
            waitMs: 0,
            limit: 10,
            role: 'planner',
          },
          tokens.contributor,
        );
        const invite = ((inbox.deliveries as Array<Rec>) ?? []).find(
          (d) => d.kind === 'planning_request' && d.runId === optedRunId,
        )!;
        const lease = await postJson(
          'claim',
          {
            ...envelope('claim-p'),
            kind: 'planning',
            runId: optedRunId,
            sessionId,
            generation,
            processInstanceId: 'proc-p',
            invitationMessageId: String(invite.messageId),
            expectedPlanningAttempt: Number(invite.planningAttempt),
            designReviewReceiptId: hDesign(h).receiptId,
          },
          tokens.contributor,
        );
        const design = hDesign(h);
        const planReq = {
          ...envelope('plan-opted-parity'),
          runId: optedRunId,
          sessionId,
          generation,
          processInstanceId: String(lease.processInstanceId),
          assignmentId: String(lease.assignmentId),
          token: String(lease.token),
          planningAttempt: Number(lease.planningAttempt),
          expectedRevision: Number(optedStatusHttp.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([
            planTask('work-1', 'Update engine/parity.ts', 'Parity work task.'),
          ]),
        };
        const planHttp = await postJson('plan', planReq, tokens.contributor);
        // Replay exact same requestId through MCP and assert byte-equal response body.
        const planMcp = await mcpResult(contributorMcp, 'plan', planReq);
        expect(planMcp.isError).toBe(false);
        expect(planMcp.body).toEqual(planHttp);
        expect(planHttp.qaChecks).toEqual([qaOnlyCheck]);
        const work1 = ((planHttp.tasks as Array<Rec>) ?? []).find((t) => t.key === 'work-1')!;
        expect(work1.workChecks).toEqual([engineWorkCheck]);

        const cr = await postJson(
          'change_request',
          {
            ...envelope('cr-opted-parity'),
            runId: optedRunId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Parity amendment check',
              affectedTaskIds: [String(work1.taskId)],
              evidenceDigest: digest('cr-opted-parity'),
            },
          },
          tokens.operator,
        );
        const revAmend = await postJson(
          'status',
          { contractVersion: '1.0', correlationId: 'st-am-p', runId: optedRunId },
          tokens.operator,
        );
        const amendReq = {
          ...envelope('amend-opted-parity'),
          runId: optedRunId,
          sessionId,
          generation,
          processInstanceId: String(lease.processInstanceId),
          assignmentId: String(lease.assignmentId),
          token: String(lease.token),
          planningAttempt: Number(lease.planningAttempt),
          expectedRevision: Number(revAmend.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          changeRequestId: String(cr.requestId),
          newTasks: [planTask('prereq-1', 'Touch engine/helper.ts', 'Parity prereq.')],
          addDependencies: [{ taskId: String(work1.taskId), dependsOn: ['prereq-1'] }],
        };
        const amendMcp = await mcpResult(contributorMcp, 'change_amend', amendReq);
        expect(amendMcp.isError).toBe(false);
        const amendHttp = await postJson('change_amend', amendReq, tokens.contributor);
        expect(amendHttp).toEqual(amendMcp.body);
        expect(amendHttp.qaChecks).toEqual([qaOnlyCheck]);
        const prereq1 = ((amendHttp.tasks as Array<Rec>) ?? []).find((t) => t.key === 'prereq-1')!;
        expect(prereq1.workChecks).toEqual([engineWorkCheck]);
      } finally {
        await h.close();
      }
    }, 25000);
  },
);

describe.each(['memory', 'sqlite'] as const)(
  '%s QA bypass gates on no-delivery and explicit qaStage off (B1b)',
  (kind) => {
    const completeAndShip = async (
      f: Awaited<ReturnType<typeof policyFixture>>,
      runId: string,
      worker: { sessionId: string; generation: number },
      reviewer: { sessionId: string; generation: number },
      taskId: string,
      seed: string,
    ) => {
      const workLease = await f.claimWork(runId, worker, taskId, `${seed}-work`);
      const out = outcomePayload(`${seed}-ok`, runId, worker, workLease, taskId, ['test']);
      expect((await f.put('outcome', out, tokens.contributor)).state).toBe('awaiting_review');
      const revLease = await f.claimReview(runId, reviewer, taskId, `${seed}-rev`);
      const shipped = await f.put(
        'review',
        {
          ...envelope(`review-${seed}-ship`),
          runId,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          processInstanceId: String(revLease.processInstanceId),
          assignmentId: String(revLease.assignmentId),
          token: String(revLease.token),
          taskId,
          attempt: Number(revLease.attempt),
          sourceDigest: out.sourceDigest,
          evidenceDigest: digest(`rev-ev-${seed}`),
          decision: 'SHIP',
          feedback: 'Approved unrelated task',
        },
        tokens.other,
      );
      expect(shipped.state).toBe('accepted');
      return out;
    };

    const runDocsAndIntegration = async (
      f: Awaited<ReturnType<typeof policyFixture>>,
      issue: { id: string; number: number; title: string; body: string; labels: string[] },
      reopenAfterPlan: boolean,
    ) => {
      const planner = await f.setupGrantAndPlanner();
      const reviewer = await f.setupOtherAgent();
      const admitted = await f.seedAndAdmit(issue);
      const runId = String(admitted.runId);
      const planLease = await f.claimPlanning(runId, planner, issue.id);
      const design = hDesign(f.h);
      const statusBefore = await f.put('status', {
        contractVersion: '1.0',
        correlationId: `rev-${issue.id}`,
        runId,
      });
      const planned = await f.put(
        'plan',
        {
          ...envelope(`plan-${issue.id}`),
          runId,
          sessionId: planner.sessionId,
          generation: planner.generation,
          processInstanceId: String(planLease.processInstanceId),
          assignmentId: String(planLease.assignmentId),
          token: String(planLease.token),
          planningAttempt: Number(planLease.planningAttempt),
          expectedRevision: Number(statusBefore.revision),
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks: withIntegration([planTask('docs', 'Update docs', 'Document behavior.')]),
        },
        tokens.contributor,
      );
      if (reopenAfterPlan && kind === 'sqlite') {
        await f.reopen();
      }
      const taskList = (planned.tasks as Array<Rec>) ?? [];
      const docsTaskId = String(taskList.find((t) => t.key === 'docs')!.taskId);
      const intTaskId = String(taskList.find((t) => t.key === 'integration')!.taskId);
      const docsOut = await completeAndShip(
        f,
        runId,
        planner,
        reviewer,
        docsTaskId,
        `${issue.id}-docs`,
      );
      const intOut = await completeAndShip(
        f,
        runId,
        planner,
        reviewer,
        intTaskId,
        `${issue.id}-int`,
      );
      return { runId, docsTaskId, intTaskId, docsOut, intOut };
    };

    const disableDeliveryAdapter = (f: Awaited<ReturnType<typeof policyFixture>>) => {
      const sharedCfg = f.h.services.config.shared!;
      const baseGithub = sharedCfg.github!;
      const noDeliveryGithub = Object.create(Object.getPrototypeOf(baseGithub));
      Object.assign(noDeliveryGithub, baseGithub, {
        getIntegrationRevision: undefined,
        listPullRequests: undefined,
        upsertPullRequest: undefined,
      });
      sharedCfg.github = noDeliveryGithub;
      (f.h.shared as SharedConfiguration).github = noDeliveryGithub;
    };

    const attachDeliverySpies = (
      f: Awaited<ReturnType<typeof policyFixture>>,
      integrationSha: string,
      treeSha: string,
    ) => {
      const getIntegrationRevision = vi.fn(async (_scope: unknown, branch: string) => ({
        headSha: integrationSha,
        treeSha,
        branch,
      }));
      const listPullRequests = vi.fn(async () => []);
      const upsertPullRequest = vi.fn(
        async (_scope: unknown, input: Rec, authorize?: () => void) => {
          authorize?.();
          return {
            number: 77,
            url: 'https://github.com/owner/repo/pull/77',
            headBranch: String(input.headBranch),
            baseBranch: String(input.baseBranch),
            headSha: String(input.headSha),
          };
        },
      );
      const sharedCfg = f.h.services.config.shared!;
      const baseGithub = sharedCfg.github!;
      const wrapped = Object.create(Object.getPrototypeOf(baseGithub));
      Object.assign(wrapped, baseGithub, {
        getIntegrationRevision,
        listPullRequests,
        upsertPullRequest,
      });
      sharedCfg.github = wrapped;
      (f.h.shared as SharedConfiguration).github = wrapped;
      return { getIntegrationRevision, listPullRequests, upsertPullRequest };
    };

    const seedPublishedGitState = (
      f: Awaited<ReturnType<typeof policyFixture>>,
      runId: string,
      taskIds: string[],
      integrationSha: string,
    ) => {
      const now = f.h.clock.now().toISOString();
      const baseSha = '1'.repeat(40);
      const store = f.getStore();
      store.transaction(() => {
        store.upsertRunGitState({
          crewRunId: runId,
          tenantId: tenant,
          baseBranch: 'main',
          baseSha,
          integrationBranch: `postbox/run-${runId}`,
          integrationSha,
          updatedAt: now,
        });
        for (const taskId of taskIds) {
          const task = store.getTask(tenant, taskId)!;
          store.upsertTaskAttemptGit({
            crewRunId: runId,
            tenantId: tenant,
            taskId,
            attempt: task.attempt,
            baseSha,
            reviewedSha: '2'.repeat(40),
            integratedSha: integrationSha,
            rescueRef: null,
            updatedAt: now,
          });
        }
      });
    };

    it('blocks no-delivery run completion for pinned label QA rules without blocking unrelated dev or review, and preserves legacy completion', async () => {
      const qaPin = pinFor('local.qa');
      const policy: PlacementConfig = {
        policyVersion: 'qa-label-nodelivery-v1',
        checks: { 'local.qa': qaPin },
        rules: [
          {
            id: 'qa-strict',
            match: { labels: ['strict'], roles: ['qa'] },
            requireChecks: ['local.qa'],
          },
        ],
      };
      const f = await policyFixture(kind, policy);
      try {
        disableDeliveryAdapter(f);
        await f.put('scope_put', {
          ...scopeInput('scope-nd-label'),
          eligibleLabel: 'crew',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
          verificationPolicy: policy,
        });
        const { runId } = await runDocsAndIntegration(
          f,
          {
            id: '401',
            number: 401,
            title: 'Docs only with strict QA label',
            body: 'No delivery adapter configured.',
            labels: ['crew', 'strict'],
          },
          true,
        );
        const status = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-401',
          runId,
        });
        expect(status.state).toBe('executing');
        expect(status.waitReason).toBe('waiting_on_operator_triage');
        expect(status.qaChecks).toEqual(['local.qa']);
        const stored = f.getStore().getSharedRun(tenant, runId);
        expect(stored?.qaStage).toBeUndefined();
        expect(stored?.qaReports ?? []).toHaveLength(0);
      } finally {
        await f.close();
      }

      // Legacy no-delivery control (no verification policy) still completes to done.
      const legacy = await policyFixture(kind);
      try {
        disableDeliveryAdapter(legacy);
        await legacy.put('scope_put', {
          ...scopeInput('scope-nd-legacy'),
          eligibleLabel: 'crew',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
        });
        const { runId } = await runDocsAndIntegration(
          legacy,
          {
            id: '402',
            number: 402,
            title: 'Legacy no-delivery issue',
            body: 'No verification policy configured.',
            labels: ['crew'],
          },
          true,
        );
        const status = await legacy.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-402',
          runId,
        });
        expect(status.state).toBe('done');
      } finally {
        await legacy.close();
      }
    });

    it('blocks no-delivery run completion for path-based QA rules without blocking unrelated dev or review', async () => {
      const policy: PlacementConfig = {
        policyVersion: 'qa-path-nodelivery-v1',
        checks: { 'local.qa-path': pinFor('local.qa-path') },
        rules: [
          {
            id: 'qa-path',
            match: { paths: ['restricted/**'], roles: ['qa'] },
            requireChecks: ['local.qa-path'],
          },
        ],
      };
      const f = await policyFixture(kind, policy);
      try {
        disableDeliveryAdapter(f);
        await f.put('scope_put', {
          ...scopeInput('scope-nd-path'),
          eligibleLabel: 'crew',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
        });
        const { runId } = await runDocsAndIntegration(
          f,
          {
            id: '403',
            number: 403,
            title: 'Docs only with QA path rule',
            body: 'Path-based QA rule without delivery adapter.',
            labels: ['crew'],
          },
          true,
        );
        const status = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-403',
          runId,
        });
        expect(status.state).toBe('executing');
        expect(status.waitReason).toBe('waiting_on_operator_triage');
        const stored = f.getStore().getSharedRun(tenant, runId);
        expect(stored?.qaStage).toBeUndefined();
        expect(stored?.qaReports ?? []).toHaveLength(0);
      } finally {
        await f.close();
      }
    });

    it('blocks explicit qaStage off delivery for pinned label QA rules with zero PR side effects, and preserves legacy qaStage off delivery', async () => {
      const qaPin = pinFor('local.qa');
      const policy: PlacementConfig = {
        policyVersion: 'qa-label-off-v1',
        checks: { 'local.qa': qaPin },
        rules: [
          {
            id: 'qa-strict',
            match: { labels: ['strict'], roles: ['qa'] },
            requireChecks: ['local.qa'],
          },
        ],
      };
      const integrationSha = 'c'.repeat(40);
      const treeSha = 'd'.repeat(40);

      const f = await policyFixture(kind, policy);
      try {
        const spies = attachDeliverySpies(f, integrationSha, treeSha);
        await f.put('scope_put', {
          ...scopeInput('scope-off-label'),
          eligibleLabel: 'postbox',
          baseBranch: 'main',
          qaStage: 'off',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
          verificationPolicy: policy,
        });
        const { runId, docsTaskId, intTaskId } = await runDocsAndIntegration(
          f,
          {
            id: '404',
            number: 404,
            title: 'QA-off label rule issue',
            body: 'Must not deliver PR without QA check authority.',
            labels: ['postbox', 'strict'],
          },
          true,
        );
        seedPublishedGitState(f, runId, [docsTaskId, intTaskId], integrationSha);

        const rec = await f.call('reconcile', { ...envelope('reconcile-404'), runId });
        expect(rec.status).toBe(409);
        expect(rec.body).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
        expect(spies.listPullRequests).not.toHaveBeenCalled();
        expect(spies.upsertPullRequest).not.toHaveBeenCalled();

        const status = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-404',
          runId,
        });
        expect(status.state).not.toBe('done');
        expect(status.waitReason).toBe('waiting_on_operator_triage');
        expect(status.deliveryPr).toBeUndefined();
        const stored = f.getStore().getSharedRun(tenant, runId);
        expect(stored?.qaStage).toBe('off');
      } finally {
        await f.close();
      }

      // Legacy explicit qaStage: off control still delivers PR and finishes done.
      const legacy = await policyFixture(kind);
      try {
        const spies = attachDeliverySpies(legacy, integrationSha, treeSha);
        await legacy.put('scope_put', {
          ...scopeInput('scope-off-legacy'),
          eligibleLabel: 'postbox',
          baseBranch: 'main',
          qaStage: 'off',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
        });
        const { runId, docsTaskId, intTaskId } = await runDocsAndIntegration(
          legacy,
          {
            id: '405',
            number: 405,
            title: 'Legacy QA-off delivery',
            body: 'No verification policy configured.',
            labels: ['postbox'],
          },
          true,
        );
        seedPublishedGitState(legacy, runId, [docsTaskId, intTaskId], integrationSha);

        const rec = await legacy.call('reconcile', { ...envelope('reconcile-405'), runId });
        expect(rec.status).toBe(200);
        expect(spies.listPullRequests).toHaveBeenCalledTimes(1);
        expect(spies.upsertPullRequest).toHaveBeenCalledTimes(1);

        const status = await legacy.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-405',
          runId,
        });
        expect(status.state).toBe('done');
        expect(status.deliveryPr).toBeDefined();
      } finally {
        await legacy.close();
      }
    });

    it('blocks explicit qaStage off delivery for path-based QA rules with zero PR side effects', async () => {
      const policy: PlacementConfig = {
        policyVersion: 'qa-path-off-v1',
        checks: { 'local.qa-path': pinFor('local.qa-path') },
        rules: [
          {
            id: 'qa-path',
            match: { paths: ['restricted/**'], roles: ['qa'] },
            requireChecks: ['local.qa-path'],
          },
        ],
      };
      const integrationSha = 'e'.repeat(40);
      const treeSha = 'f'.repeat(40);

      const f = await policyFixture(kind, policy);
      try {
        const spies = attachDeliverySpies(f, integrationSha, treeSha);
        await f.put('scope_put', {
          ...scopeInput('scope-off-path'),
          eligibleLabel: 'postbox',
          baseBranch: 'main',
          qaStage: 'off',
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          maxConcurrent: 4,
        });
        const { runId, docsTaskId, intTaskId } = await runDocsAndIntegration(
          f,
          {
            id: '406',
            number: 406,
            title: 'QA-off path rule issue',
            body: 'Path-based QA rule with qaStage off.',
            labels: ['postbox'],
          },
          true,
        );
        seedPublishedGitState(f, runId, [docsTaskId, intTaskId], integrationSha);

        const rec = await f.call('reconcile', { ...envelope('reconcile-406'), runId });
        expect(rec.status).toBe(409);
        expect(rec.body).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
        expect(spies.listPullRequests).not.toHaveBeenCalled();
        expect(spies.upsertPullRequest).not.toHaveBeenCalled();

        const status = await f.put('status', {
          contractVersion: '1.0',
          correlationId: 'st-406',
          runId,
        });
        expect(status.state).not.toBe('done');
        expect(status.waitReason).toBe('waiting_on_operator_triage');
        expect(status.deliveryPr).toBeUndefined();
        const stored = f.getStore().getSharedRun(tenant, runId);
        expect(stored?.qaStage).toBe('off');
      } finally {
        await f.close();
      }
    });
  },
);

function hDesign(h: { shared: SharedConfiguration }) {
  const entry = h.shared.acceptedDesigns![0]!;
  return {
    receiptId: entry.receiptId,
    manifestDigest: entry.receipt.manifestDigest,
    registryRevision: entry.registryRevision,
  };
}
