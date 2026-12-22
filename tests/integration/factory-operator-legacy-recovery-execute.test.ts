import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import { runGit } from '../../src/adapters/git-guards';
import { factoryOperatorCatalog } from '../../src/contracts/factory-operator';
import type { EffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import type {
  SharedAssignmentRecord,
  SharedOutcomeRecord,
  SharedReviewBinding,
} from '../../src/domain/shared';
import type { Review, Task } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { createFactoryMcpBridge } from '../../src/mcp/factory-bridge';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { tokens as baseTokens } from '../helpers/shared-026';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const CHECK_ID = 'unit_check';
const PROFILE_VERSION = 'v1';
const PROFILE_DIGEST = sha('d3b-profile-digest');
const INPUTS_DIGEST = sha('d3b-inputs-digest');
const POLICY_DIGEST = sha('d3b-policy-digest');

function makePolicy(reviewChecks: string[] = [CHECK_ID]): EffectiveVerificationPolicy {
  return {
    policyVersion: '1',
    policyDigest: POLICY_DIGEST,
    rules: [],
    checks: reviewChecks.length
      ? {
          [CHECK_ID]: {
            profileVersion: PROFILE_VERSION,
            profileDigest: PROFILE_DIGEST,
            inputsDigest: INPUTS_DIGEST,
            requiredCapabilities: ['linux-amd64'],
          },
        }
      : {},
    stageChecks: {
      work: [],
      review: reviewChecks,
      qa: [],
    },
  };
}

async function createRealGitCandidate(repositoryId: string) {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-d3b-git-'));
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'd3b-test@example.com']);
  await runGit(dir, ['config', 'user.name', 'D3b Test']);
  await writeFile(join(dir, 'README.md'), 'base\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'base commit']);
  const baseSha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();

  await writeFile(join(dir, 'feature.ts'), 'export const recovered = true;\n', 'utf8');
  await runGit(dir, ['add', 'feature.ts']);
  await runGit(dir, ['commit', '-m', 'candidate commit']);
  const commitSha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  const treeSha = await resolveCommittedTreeSha(dir, commitSha);
  const sourceDigest = await computeCommittedSourceDigest(dir, repositoryId, baseSha, commitSha);
  return { dir, baseSha, commitSha, treeSha, sourceDigest };
}

interface Fixture {
  gh: GitHubHarness;
  app: FastifyInstance;
  baseUrl: string;
  root: string;
  repoDir: string;
  bundleDir: string;
  operatorClient: Client;
  mcpServer: Server;
  runId: string;
  taskId: string;
  priorReviewId: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  checksDigest: string;
  policyDigest: string;
  expectedRevision: number;
  baseRequest: Record<string, unknown>;
  close: () => Promise<void>;
}

const activeFixtures: Fixture[] = [];

async function setupFixture(
  kind: 'memory' | 'sqlite',
  opts: {
    configureRepoPath?: boolean;
    taskState?: Task['state'];
    taskAttempt?: number;
    reviewIterationCap?: number;
    reviewFindings?: Review['findings'];
    reviewDecision?: Review['decision'];
    reviewFeedback?: string;
    evidenceArtifactUri?: string;
    checkAssertionFailure?: boolean;
    withUnclaimedReworkInvite?: boolean;
    qaStage?: 'required' | 'off';
  } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'postbox-d3b-root-'));
  const gh = await githubHarness(kind);
  await gh.bootstrap();

  const scope = gh.store.getSharedScope('shared:collaboration', 'scope')!;
  gh.store.putSharedScope({ ...scope, requiredChecks: [CHECK_ID] });
  const git = await createRealGitCandidate(scope.repositoryId);
  const configureRepoPath = opts.configureRepoPath ?? true;

  const sharedConfigAny = gh.services.config.shared as { artifactOrigins?: string[] };
  sharedConfigAny.artifactOrigins = ['https://artifacts.example.test'];
  const sharedAny = gh.services.shared as unknown as {
    sharedRepoPaths: ReadonlyMap<string, string>;
  };
  sharedAny.sharedRepoPaths = configureRepoPath
    ? new Map([[`${scope.owner}/${scope.repository}`.toLowerCase(), git.dir]])
    : new Map();

  const admitted = await gh.admit('admit-d3b');
  expect(admitted.status).toBe(200);
  const runId = String(admitted.body.runId);
  const taskId = 'task-d3b-1';
  const taskAttempt = opts.taskAttempt ?? 2;
  const sourceAttempt = taskAttempt - 1;
  const nowIso = gh.clock.now().toISOString();
  const farFuture = new Date(gh.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  const priorReviewId = 'rev-legacy-d3b-1';
  const producerAssignmentId = 'assign-work-producer-d3b';
  const evidenceDigest = sha('d3b-evidence-digest');
  const checks = [
    {
      name: CHECK_ID,
      status: opts.checkAssertionFailure ? ('fail' as const) : ('pass' as const),
      evidenceDigest,
      ...(opts.checkAssertionFailure
        ? {
            verification: {
              stage: 'review' as const,
              target: {
                kind: 'candidate' as const,
                scopeId: 'scope',
                runId,
                taskId,
                workAttempt: sourceAttempt,
                originalProducerMemberId: 'member-worker-1',
                originalProducerUserId: 'user-worker-1',
                baseSha: git.baseSha,
                commitSha: git.commitSha,
                treeSha: git.treeSha,
                sourceDigest: git.sourceDigest,
              },
              checkId: CHECK_ID,
              profileVersion: PROFILE_VERSION,
              profileDigest: PROFILE_DIGEST,
              policyDigest: POLICY_DIGEST,
              inputDigest: sha('d3b-input-digest'),
              assignmentGeneration: 1,
              requiredChecksDigest: sha('d3b-required-checks-digest'),
              evidenceDigest,
              outcome: 'assertion_failure' as const,
              reason: 'contract_or_output_mismatch' as const,
            },
          }
        : {}),
    },
  ];
  const checksDigest = sha(canonicalCrewPayload(checks));

  const run = gh.store.getCrewRun('shared:collaboration', runId)!;
  gh.store.updateCrewRun({
    ...run,
    state: 'executing',
    config: {
      ...run.config,
      reviewIterationCap: opts.reviewIterationCap ?? 2,
    },
  });

  gh.store.insertTask({
    id: taskId,
    tenantId: 'shared:collaboration',
    crewRunId: runId,
    description: 'Legacy verification-only blocked task for D3b',
    state: opts.taskState ?? 'blocked',
    claimedBy: null,
    attempt: taskAttempt,
    dependsOn: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  gh.store.upsertRunGitState({
    tenantId: 'shared:collaboration',
    crewRunId: runId,
    baseBranch: 'main',
    baseSha: git.baseSha,
    integrationBranch: 'integration/d3b',
    integrationSha: git.baseSha,
    updatedAt: nowIso,
  });
  gh.store.upsertTaskAttemptGit({
    tenantId: 'shared:collaboration',
    crewRunId: runId,
    taskId,
    attempt: sourceAttempt,
    baseSha: git.baseSha,
    reviewedSha: git.commitSha,
    integratedSha: null,
    rescueRef: null,
    updatedAt: nowIso,
  });

  gh.store.insertReview({
    id: priorReviewId,
    tenantId: 'shared:collaboration',
    crewRunId: runId,
    taskId,
    attempt: sourceAttempt,
    decision: opts.reviewDecision ?? 'NEEDS_WORK',
    feedback:
      opts.reviewFeedback ??
      'RAW_FEEDBACK_CANARY verification runner unavailable during legacy review checks',
    ...(opts.reviewFindings ? { findings: opts.reviewFindings } : {}),
    createdAt: nowIso,
  });

  const metadata = gh.store.getSharedRun('shared:collaboration', runId)!;
  const policy = makePolicy([CHECK_ID]);
  metadata.effectiveVerificationPolicy = policy;
  metadata.stage = 'in_review';
  metadata.qaStage = opts.qaStage ?? 'required';
  metadata.taskLabels[taskId] = {
    key: taskId,
    title: 'Legacy Recovery Task',
    capabilities: ['linux-amd64'],
    reviewCapabilities: ['linux-amd64'],
    integration: false,
  };

  const producer: SharedAssignmentRecord = {
    assignmentId: producerAssignmentId,
    kind: 'work',
    runId,
    scopeId: 'scope',
    taskId,
    attempt: sourceAttempt,
    credentialId: 'cred-worker',
    userId: 'user-worker-1',
    poolId: 'pool-a',
    hostId: 'host-worker',
    agentId: 'agent-worker',
    sessionId: 'sess-worker',
    generation: 1,
    memberId: 'member-worker-1',
    workspaceId: 'ws-worker',
    tokenHash: sha('tok-worker'),
    processInstanceId: 'proc-worker',
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: farFuture,
    renewBy: farFuture,
    noProgressDeadlineAt: farFuture,
    continuousDeadlineAt: farFuture,
    state: 'fenced',
    requiredChecks: [CHECK_ID],
    sourceDigest: git.sourceDigest,
    checksDigest,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: 'inv-msg-work',
  };

  const outcome: SharedOutcomeRecord = {
    taskId,
    attempt: sourceAttempt,
    assignmentId: producerAssignmentId,
    outcome: 'completed',
    sourceDigest: git.sourceDigest,
    evidenceDigest,
    checks,
    checksDigest,
    artifacts: [
      {
        uri:
          opts.evidenceArtifactUri ?? `https://artifacts.example.test/source/${git.sourceDigest}`,
        digest: git.sourceDigest,
        shareWithTaskIds: [taskId],
        kind: 'source',
      },
      {
        uri: `https://artifacts.example.test/evidence/${evidenceDigest}`,
        digest: evidenceDigest,
        shareWithTaskIds: [taskId],
        kind: 'evidence',
      },
    ],
    completedAt: nowIso,
  };

  const binding: SharedReviewBinding = {
    reviewId: priorReviewId,
    assignmentId: 'assign-review-legacy',
    taskId,
    attempt: sourceAttempt,
    sourceDigest: git.sourceDigest,
    checksDigest,
    evidenceDigest,
    reviewerUserId: 'user-reviewer-1',
    reviewerMemberId: 'member-reviewer-1',
  };

  metadata.coordination!.assignments.push(producer);
  metadata.coordination!.outcomes.push(outcome);
  metadata.coordination!.reviewBindings.push(binding);

  if (opts.withUnclaimedReworkInvite) {
    metadata.coordination!.invitations.push({
      messageId: 'inv-rework-unclaimed-1',
      mailboxActorId: 'actor-worker-mailbox',
      kind: 'work',
      state: 'active',
      eligibilityGeneration: ++metadata.coordination!.invitationGeneration,
      taskId,
      attempt: taskAttempt,
    });
  }

  gh.store.putSharedRun(metadata);

  const bundleDir = join(root, 'verification-bundles');
  const artifactDir = join(root, 'artifacts');
  await mkdir(bundleDir, { recursive: true, mode: 0o700 });
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  const poolInvites = configureRepoPath
    ? new PoolInvitesService({
        coordinatorUrl: 'http://127.0.0.1:0',
        binaryBaseUrl: 'http://127.0.0.1:0',
        clock: gh.clock,
        store: gh.store,
        bus: gh.services.bus,
        wakeup: gh.services.wakeup,
        shared: gh.services.config.shared!,
        artifactDirectory: artifactDir,
        verificationBundleDirectory: bundleDir,
        verificationBundleRepoPath: () => git.dir,
        verifyGitHubIdentity: async () => null,
      })
    : undefined;
  const app = buildApp(gh.services, {
    factoryOperator: poolInvites ? { poolInvites } : {},
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP listener');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const credFile = join(root, 'operator.token');
  await writeFile(credFile, `${baseTokens.operator}\n`, { mode: 0o600 });
  const mcpServer = createFactoryMcpBridge({
    coordinatorUrl: new URL(baseUrl),
    credentialFile: credFile,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const operatorClient = new Client({ name: 'd3b-test', version: '1.0' });
  await operatorClient.connect(clientTransport);

  const expectedRevision = gh.store.getCrewRevision('shared:collaboration', runId);
  const baseRequest: Record<string, unknown> = {
    requestId: 'd3b-req-1',
    dryRun: false,
    confirmVerificationOnly: true,
    scopeId: 'scope',
    runId,
    taskId,
    expectedRevision,
    expectedTaskAttempt: taskAttempt,
    sourceAttempt,
    priorReviewId,
    originalProducerMemberId: 'member-worker-1',
    originalProducerUserId: 'user-worker-1',
    baseSha: git.baseSha,
    commitSha: git.commitSha,
    treeSha: git.treeSha,
    sourceDigest: git.sourceDigest,
    checksDigest,
    policyDigest: policy.policyDigest,
  };

  const fixture: Fixture = {
    gh,
    app,
    baseUrl,
    root,
    repoDir: git.dir,
    bundleDir,
    operatorClient,
    mcpServer,
    runId,
    taskId,
    priorReviewId,
    baseSha: git.baseSha,
    commitSha: git.commitSha,
    treeSha: git.treeSha,
    sourceDigest: git.sourceDigest,
    checksDigest,
    policyDigest: policy.policyDigest,
    expectedRevision,
    baseRequest,
    close: async () => {
      await operatorClient.close();
      await mcpServer.close();
      await app.close();
      await gh.close();
      await rm(git.dir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    },
  };
  activeFixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (activeFixtures.length) {
    await activeFixtures.pop()!.close();
  }
});

async function postHttp(f: Fixture, body: Record<string, unknown>, token = baseTokens.operator) {
  const res = await fetch(`${f.baseUrl}/v1/factory/verification/recheck`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function getAuditTail(f: Fixture, token = baseTokens.operator) {
  const res = await fetch(`${f.baseUrl}/v1/factory/audit/tail?limit=50`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
  return {
    status: res.status,
    json: (await res.json()) as { events: Array<Record<string, unknown>> },
  };
}

async function callMcp(f: Fixture, name: string, args: Record<string, unknown>) {
  const result = await f.operatorClient.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '{}';
  return {
    isError: Boolean(result.isError),
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

function storeSnapshot(f: Fixture) {
  const t = 'shared:collaboration';
  return canonicalCrewPayload({
    revision: f.gh.store.getCrewRevision(t, f.runId),
    run: f.gh.store.getCrewRun(t, f.runId),
    sharedRun: f.gh.store.getSharedRun(t, f.runId),
    task: f.gh.store.getTask(t, f.taskId),
    reviews: f.gh.store.listReviewsForTask(f.taskId),
    records: f.gh.store.listCrewRecords(t, f.runId),
    activity: f.gh.store.listCrewActivity(f.runId),
  });
}

function seedFreshReviewer(
  f: Fixture,
  opts: {
    suffix: string;
    invitationMessageId: string;
  },
) {
  const scope = f.gh.store.getSharedScope('shared:collaboration', 'scope')!;
  const nowIso = f.gh.clock.now().toISOString();
  const farFuture = new Date(f.gh.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  const credentialId = `cred-reviewer-${opts.suffix}`;
  const userId = `user-reviewer-${opts.suffix}`;
  const poolId = 'pool-b';
  const hostId = 'host-reviewer';
  const agentId = 'agent-reviewer';
  const sessionId = `sess-reviewer-${opts.suffix}`;
  const workspaceId = `ws-reviewer-${opts.suffix}`;
  const memberId = `member-reviewer-${opts.suffix}`;
  const assignmentId = `assign-review-${opts.suffix}`;
  const processInstanceId = `proc-reviewer-${opts.suffix}`;
  const token = `tok-reviewer-${opts.suffix}`;

  f.gh.store.putSharedGrant({
    tenantId: 'shared:collaboration',
    scopeId: scope.scopeId,
    poolId,
    ownerUserId: userId,
    roles: ['reviewer'],
    capabilities: ['linux-amd64'],
    workspaces: [{ id: workspaceId, repositoryId: scope.repositoryId, root: '/tmp/ws' }],
    maxConcurrent: 2,
    enabled: true,
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  } as never);
  f.gh.store.putSharedSession({
    tenantId: 'shared:collaboration',
    actorId: `actor-reviewer-${opts.suffix}`,
    scopeId: scope.scopeId,
    sessionId,
    credentialId,
    userId,
    poolId,
    hostId,
    agentId,
    bootId: `boot-reviewer-${opts.suffix}`,
    generation: 1,
    roles: ['reviewer'],
    capabilities: ['linux-amd64'],
    workspaceIds: [workspaceId],
    maxConcurrent: 2,
    runnerType: 'cli',
    provider: 'fake',
    expiresAt: farFuture,
    status: 'active',
    activity: 'reviewing',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  f.gh.store.insertCrewMember({
    id: memberId,
    tenantId: 'shared:collaboration',
    crewRunId: f.runId,
    role: 'reviewer',
    bbThreadId: null,
    host: hostId,
    environmentId: null,
    state: 'active',
    lastHeartbeatAt: nowIso,
    currentActivity: 'reviewing',
    createdAt: nowIso,
  });

  const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
  meta.coordination!.assignments.push({
    assignmentId,
    kind: 'review',
    runId: f.runId,
    scopeId: scope.scopeId,
    taskId: f.taskId,
    attempt: 2,
    credentialId,
    userId,
    poolId,
    hostId,
    agentId,
    sessionId,
    generation: 1,
    memberId,
    workspaceId,
    tokenHash: sha(token),
    processInstanceId,
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: farFuture,
    renewBy: farFuture,
    noProgressDeadlineAt: farFuture,
    continuousDeadlineAt: farFuture,
    state: 'active',
    requiredChecks: [CHECK_ID],
    sourceDigest: f.sourceDigest,
    checksDigest: f.checksDigest,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: opts.invitationMessageId,
  });
  f.gh.store.putSharedRun(meta);

  const credential = {
    id: credentialId,
    audience: 'shared',
    tokenHash: sha(token),
    userId,
    poolId,
    scopeIds: [scope.scopeId],
    permissions: ['contribute'],
    repositories: [
      {
        installationId: scope.installationId,
        repositoryId: scope.repositoryId,
        owner: scope.owner,
        repository: scope.repository,
      },
    ],
    roles: ['reviewer'],
    capabilities: ['linux-amd64'],
    workspaces: [{ id: workspaceId, repositoryId: scope.repositoryId, root: '/tmp/ws' }],
    maxConcurrent: 2,
    expiresAt: farFuture,
    revokedAt: null,
  };
  return { credential, sessionId, assignmentId, processInstanceId, token };
}

describe.each(['memory', 'sqlite'] as const)(
  'D3b legacy verification-only recovery execute (%s)',
  (kind) => {
    it('executes atomically, preserves immutable history, retires unclaimed rework, persists durable audit, and replays idempotently over HTTP and MCP', async () => {
      const f = await setupFixture(kind, { withUnclaimedReworkInvite: true });
      const priorReviewsBefore = canonicalCrewPayload(f.gh.store.listReviewsForTask(f.taskId));
      const priorOutcomeBefore = canonicalCrewPayload(
        f.gh.store.getSharedRun('shared:collaboration', f.runId)!.coordination!.outcomes,
      );
      const priorBindingsBefore = canonicalCrewPayload(
        f.gh.store.getSharedRun('shared:collaboration', f.runId)!.coordination!.reviewBindings,
      );

      // 1. Dry-run preview first
      const dryRunRes = await postHttp(f, { ...f.baseRequest, dryRun: true });
      expect(dryRunRes.status).toBe(200);
      expect(dryRunRes.json).toMatchObject({
        mode: 'dry_run',
        eligible: true,
        outcome: 'eligible',
      });

      // 2. Explicit authorized execute
      const execRes = await postHttp(f, f.baseRequest);
      expect(execRes.status).toBe(200);
      const tool = factoryOperatorCatalog.find(
        (entry) => entry.name === 'factory_verification_recheck',
      )!;
      expect(Value.Check(tool.outputSchema, execRes.json)).toBe(true);
      expect(execRes.json).toMatchObject({
        mode: 'execute',
        eligible: true,
        outcome: 'scheduled',
        replayed: false,
        scopeId: 'scope',
        runId: f.runId,
        taskId: f.taskId,
        sourceAttempt: 1,
        expectedTaskAttempt: 2,
        priorReviewId: f.priorReviewId,
        requiredCheckCount: 1,
        denialCode: null,
        denialReason: null,
        requiresFreshIndependentReview: true,
        requiresIntegratedQa: true,
      });
      expect(typeof execRes.json.recheckId).toBe('string');
      expect(typeof execRes.json.auditEventId).toBe('string');
      expect((execRes.json.revision as number) > f.expectedRevision).toBe(true);

      // Verify immutable history preserved verbatim
      expect(canonicalCrewPayload(f.gh.store.listReviewsForTask(f.taskId))).toBe(
        priorReviewsBefore,
      );
      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      expect(canonicalCrewPayload(afterMeta.coordination!.outcomes)).toBe(priorOutcomeBefore);
      expect(canonicalCrewPayload(afterMeta.coordination!.reviewBindings)).toBe(
        priorBindingsBefore,
      );

      // Producer remains fenced; task.attempt stays at 2; no QA pass fabricated
      const producer = afterMeta.coordination!.assignments.find(
        (a) => a.assignmentId === 'assign-work-producer-d3b',
      )!;
      expect(producer.state).toBe('fenced');
      expect(f.gh.store.getTask('shared:collaboration', f.taskId)!.attempt).toBe(2);
      expect(afterMeta.qaState ?? 'idle').not.toBe('passed');
      expect(afterMeta.waitReason).toBe('waiting_on_verification_checks');

      // Unclaimed N+1 rework work invitation retired atomically
      const reworkInvite = afterMeta.coordination!.invitations.find(
        (inv) => inv.messageId === 'inv-rework-unclaimed-1',
      )!;
      expect(reworkInvite.state).toBe('retired');
      expect(reworkInvite.retirementReason).toBe('superseded_by_verification_recheck');

      // Staged immutable source-only bundle file exists and contains zero .git entries
      const bundleTransferKey = execRes.json.bundleTransferKey as string;
      expect(typeof bundleTransferKey).toBe('string');
      const bundleJson = await readFile(join(f.bundleDir, `${bundleTransferKey}.json`), 'utf8');
      expect(bundleJson).not.toContain('".git/"');
      expect(bundleJson).not.toContain('".git"');

      // Pending review-stage verification job created with target.workAttempt === sourceAttempt (1)
      const jobs = afterMeta.coordination!.verificationJobs ?? [];
      expect(jobs.length).toBe(1);
      expect(jobs[0]!.stage).toBe('review');
      expect(jobs[0]!.state).toBe('pending');
      expect(jobs[0]!.target.kind).toBe('candidate');
      if (jobs[0]!.target.kind === 'candidate') {
        expect(jobs[0]!.target.workAttempt).toBe(1);
      }

      // 3. Idempotent replay over HTTP and MCP (identical requestId + payload)
      const snapshotAfterExec = storeSnapshot(f);
      const replayHttp = await postHttp(f, f.baseRequest);
      expect(replayHttp.status).toBe(200);
      expect(replayHttp.json).toEqual({
        ...execRes.json,
        outcome: 'replayed',
        replayed: true,
        nextAction:
          'Replayed prior verification recheck; await verification checks, fresh independent review, and integrated QA.',
      });

      const replayMcp = await callMcp(f, 'factory_verification_recheck', f.baseRequest);
      expect(replayMcp.isError).toBe(false);
      expect(replayMcp.body).toEqual(replayHttp.json);
      expect(storeSnapshot(f)).toBe(snapshotAfterExec);

      // 4. Same requestId + changed payload -> CONFLICT (zero mutation)
      const conflictRes = await postHttp(f, {
        ...f.baseRequest,
        reason: 'different payload note',
      });
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.json.code).toBe('CONFLICT');
      expect(storeSnapshot(f)).toBe(snapshotAfterExec);

      // 5. Repeat recheck with NEW requestId on same (taskId, priorReviewId) -> CONFLICT
      const repeatRes = await postHttp(f, {
        ...f.baseRequest,
        requestId: 'd3b-req-repeat-2',
        expectedRevision: afterMeta
          ? f.gh.store.getCrewRevision('shared:collaboration', f.runId)
          : 0,
      });
      expect(repeatRes.status).toBe(409);
      expect(repeatRes.json.code).toBe('CONFLICT');
      expect(storeSnapshot(f)).toBe(snapshotAfterExec);

      // 6. Durable sanitized audit visible via factory_audit_tail with zero raw feedback prose
      const audit = await getAuditTail(f);
      expect(audit.status).toBe(200);
      const event = audit.json.events.find((e) => e.eventId === execRes.json.auditEventId);
      expect(event).toBeDefined();
      expect(event).toMatchObject({
        source: 'operator',
        action: 'verification_recheck',
        targetType: 'run',
        targetId: f.runId,
        outcome: 'applied',
      });
      const serialized = JSON.stringify(event);
      expect(serialized).not.toContain('RAW_FEEDBACK_CANARY');
      expect(serialized).not.toContain(f.repoDir);

      // 7. Fresh FactoryOperatorService instance (simulating restart) still sees persisted audit
      const restarted = new FactoryOperatorService(f.gh.services);
      const restartedAudit = (await restarted.execute(
        'factory_audit_tail',
        baseTokens.operator,
        { limit: 50 },
        'd3b-restart-audit',
      )) as { events: Array<Record<string, unknown>> };
      expect(restartedAudit.events.some((e) => e.eventId === execRes.json.auditEventId)).toBe(true);
    });

    it('enforces concurrent single-winner safety and allows at-reviewIterationCap needs_human execute once', async () => {
      const f = await setupFixture(kind, {
        taskState: 'needs_human',
        taskAttempt: 2,
        reviewIterationCap: 2,
      });
      const [r1, r2] = await Promise.all([
        postHttp(f, { ...f.baseRequest, requestId: 'd3b-race-1' }),
        postHttp(f, { ...f.baseRequest, requestId: 'd3b-race-2' }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      expect((meta.coordination!.verificationJobs ?? []).length).toBe(1);
      expect(f.gh.store.getTask('shared:collaboration', f.taskId)!.attempt).toBe(2);
    });

    it('denies execute on unattested, findings, assertion_failure, drift, disabled scope, and local_only with ZERO mutations', async () => {
      const f = await setupFixture(kind);
      const before = storeSnapshot(f);

      expect((await postHttp(f, { ...f.baseRequest, confirmVerificationOnly: false })).status).toBe(
        400,
      );
      expect((await postHttp(f, f.baseRequest, baseTokens.contributor)).status).toBe(403);
      expect((await postHttp(f, { ...f.baseRequest, expectedRevision: 99999 })).status).toBe(409);
      expect((await postHttp(f, { ...f.baseRequest, policyDigest: '0'.repeat(64) })).status).toBe(
        409,
      );
      expect((await postHttp(f, { ...f.baseRequest, treeSha: 'f'.repeat(40) })).status).toBe(409);
      expect(storeSnapshot(f)).toBe(before);

      const fLocal = await setupFixture(kind, {
        configureRepoPath: false,
        evidenceArtifactUri: 'local_only://worker-host/cand-1',
      });
      const beforeLocal = storeSnapshot(fLocal);
      expect((await postHttp(fLocal, fLocal.baseRequest)).status).toBe(403);
      expect(storeSnapshot(fLocal)).toBe(beforeLocal);

      const fFindings = await setupFixture(kind, {
        reviewFindings: [
          {
            id: 'f-1',
            severity: 'P2',
            filePath: 'feature.ts',
            line: 1,
            inDiff: true,
            title: 'Defect',
            detail: 'Real code issue',
          },
        ],
      });
      const beforeFindings = storeSnapshot(fFindings);
      expect((await postHttp(fFindings, fFindings.baseRequest)).status).toBe(409);
      expect(storeSnapshot(fFindings)).toBe(beforeFindings);

      const fScope = await setupFixture(kind);
      const scope = fScope.gh.store.getSharedScope('shared:collaboration', 'scope')!;
      fScope.gh.store.putSharedScope({ ...scope, enabled: false });
      const beforeScope = storeSnapshot(fScope);
      expect((await postHttp(fScope, fScope.baseRequest)).status).toBe(409);
      expect(storeSnapshot(fScope)).toBe(beforeScope);
    });

    it('denies TOCTOU drift during async verification with ZERO partial store mutation', async () => {
      const f = await setupFixture(kind);
      const origTx = f.gh.store.withCrewTransaction.bind(f.gh.store);
      let injected = false;
      f.gh.store.withCrewTransaction = ((tenantId, runId, expectedRevision, fn) => {
        if (!injected) {
          injected = true;
          // Simulate concurrent run drift (open question added) arriving during async Git verification.
          const meta = f.gh.store.getSharedRun(tenantId, runId)!;
          meta.questions = [
            {
              questionId: 'q-toctou-1',
              runId,
              githubIssueNumber: 1,
              question: 'Wait for author?',
              reasonCategory: 'user_behavior_scope',
              impactedBoundary: 'api',
              askedAt: f.gh.clock.now().toISOString(),
              status: 'open',
            },
          ];
          f.gh.store.putSharedRun(meta);
        }
        return origTx(tenantId, runId, expectedRevision, fn);
      }) as typeof f.gh.store.withCrewTransaction;

      const res = await postHttp(f, f.baseRequest);
      expect(res.status).toBe(409);

      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      expect(afterMeta.coordination!.verificationJobs ?? []).toHaveLength(0);
      expect(
        f.gh.store
          .listCrewRecords('shared:collaboration', f.runId)
          .filter((r) => r.kind === 'verification_recheck'),
      ).toHaveLength(0);
      const leftoverBundles = (await readdir(f.bundleDir)).filter((name) => name.endsWith('.json'));
      expect(leftoverBundles).toHaveLength(0);
    });

    it('transitions recheck checking -> review_ready -> cleared on fresh independent SHIP while preserving fenced producer and attempt N+1', async () => {
      const f = await setupFixture(kind);
      const priorReviewsBefore = canonicalCrewPayload(f.gh.store.listReviewsForTask(f.taskId));
      const execRes = await postHttp(f, f.baseRequest);
      expect(execRes.status).toBe(200);

      const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const recheck = meta.coordination!.legacyVerificationRechecks![0]!;
      const job = meta.coordination!.verificationJobs![0]!;
      job.state = 'passed';
      f.gh.store.putSharedRun(meta);

      const sharedInternal = f.gh.services.shared as unknown as {
        evaluateReviewRecoveryJobsInTx: (
          credential: unknown,
          scope: unknown,
          metadata: typeof meta,
          target: typeof job.target,
          policyDigest: string,
          requiredChecksDigest: string,
          correlationId: string,
          operation: string,
        ) => void;
        review: (
          credential: unknown,
          input: Record<string, unknown>,
          verifiedReviewChecksDigest?: string,
        ) => unknown;
        accepted: (metadata: typeof meta, scope: unknown, task: Task) => boolean;
      };

      const scope = f.gh.store.getSharedScope('shared:collaboration', 'scope')!;
      const reviewer = seedFreshReviewer(f, {
        suffix: 'ship-d3b',
        invitationMessageId: 'pending-lookup',
      });
      const metaForReady = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      sharedInternal.evaluateReviewRecoveryJobsInTx(
        reviewer.credential,
        scope,
        metaForReady,
        job.target,
        recheck.policyDigest,
        recheck.requiredChecksDigest,
        'corr-d3b-ready',
        'verification_job_report',
      );
      f.gh.store.putSharedRun(metaForReady);

      expect(metaForReady.coordination!.legacyVerificationRechecks![0]!.state).toBe('review_ready');
      const reviewInvite = metaForReady.coordination!.invitations.find(
        (inv) => inv.kind === 'review' && inv.taskId === f.taskId && inv.attempt === 2,
      );
      expect(reviewInvite).toBeDefined();
      const reviewAssignment = metaForReady.coordination!.assignments.find(
        (a) => a.assignmentId === reviewer.assignmentId,
      )!;
      reviewAssignment.invitationMessageId = reviewInvite!.messageId;
      reviewInvite!.state = 'claimed';
      reviewInvite!.assignmentId = reviewer.assignmentId;
      f.gh.store.putSharedRun(metaForReady);

      const taskBefore = f.gh.store.getTask('shared:collaboration', f.taskId)!;
      expect(taskBefore.attempt).toBe(2);

      sharedInternal.review(
        reviewer.credential,
        {
          requestId: 'd3b-fresh-ship-1',
          correlationId: 'corr-d3b-ship',
          scopeId: 'scope',
          runId: f.runId,
          sessionId: reviewer.sessionId,
          generation: 1,
          assignmentId: reviewer.assignmentId,
          processInstanceId: reviewer.processInstanceId,
          token: reviewer.token,
          leaseRevision: 1,
          taskId: f.taskId,
          attempt: 2,
          sourceDigest: f.sourceDigest,
          evidenceDigest: sha('d3b-evidence-digest'),
          decision: 'SHIP',
          feedback: 'Independent review passed after verification recheck',
        },
        recheck.requiredChecksDigest,
      );

      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const afterTask = f.gh.store.getTask('shared:collaboration', f.taskId)!;
      const afterRecheck = afterMeta.coordination!.legacyVerificationRechecks![0]!;
      const producer = afterMeta.coordination!.assignments.find(
        (a) => a.assignmentId === 'assign-work-producer-d3b',
      )!;
      expect(afterRecheck.state).toBe('cleared');
      expect(typeof afterRecheck.clearedByReviewId).toBe('string');
      expect(afterTask.state).toBe('completed');
      expect(afterTask.attempt).toBe(2);
      expect(producer.state).toBe('fenced');
      expect(afterMeta.qaState ?? 'idle').not.toBe('passed');
      expect(sharedInternal.accepted(afterMeta, scope, afterTask)).toBe(true);

      // Prior NEEDS_WORK review remains untouched alongside the new SHIP review.
      const reviews = f.gh.store.listReviewsForTask(f.taskId);
      expect(reviews.length).toBe(2);
      const priorReview = reviews.find((r) => r.id === f.priorReviewId)!;
      expect(canonicalCrewPayload([priorReview])).toBe(priorReviewsBefore);
    });

    it('P3-6: fresh NEEDS_WORK on recheck marks recheck failed without incrementing task.attempt or resetting cap', async () => {
      const f = await setupFixture(kind, { reviewIterationCap: 2, taskAttempt: 2 });
      const execRes = await postHttp(f, f.baseRequest);
      expect(execRes.status).toBe(200);

      const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const recheck = meta.coordination!.legacyVerificationRechecks![0]!;
      recheck.state = 'review_ready';
      f.gh.store.putSharedRun(meta);

      const reviewer = seedFreshReviewer(f, {
        suffix: 'fail-d3b',
        invitationMessageId: 'inv-review-fail-d3b',
      });
      const sharedInternal = f.gh.services.shared as unknown as {
        review: (credential: unknown, input: Record<string, unknown>) => unknown;
      };
      sharedInternal.review(reviewer.credential, {
        requestId: 'd3b-fresh-needs-work-1',
        correlationId: 'corr-d3b-nw',
        scopeId: 'scope',
        runId: f.runId,
        sessionId: reviewer.sessionId,
        generation: 1,
        assignmentId: reviewer.assignmentId,
        processInstanceId: reviewer.processInstanceId,
        token: reviewer.token,
        leaseRevision: 1,
        taskId: f.taskId,
        attempt: 2,
        sourceDigest: f.sourceDigest,
        evidenceDigest: sha('d3b-evidence-digest'),
        decision: 'NEEDS_WORK',
        feedback: 'Fresh independent review found a defect',
      });

      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const afterTask = f.gh.store.getTask('shared:collaboration', f.taskId)!;
      const afterRun = f.gh.store.getCrewRun('shared:collaboration', f.runId)!;
      const afterRecheck = afterMeta.coordination!.legacyVerificationRechecks![0]!;
      expect(afterRecheck.state).toBe('failed');
      expect(typeof afterRecheck.failedByReviewId).toBe('string');
      expect(afterTask.state).toBe('needs_human');
      expect(afterTask.attempt).toBe(2);
      expect(afterRun.config.reviewIterationCap).toBe(2);
      expect(
        afterMeta.coordination!.invitations.filter(
          (inv) => inv.kind === 'work' && inv.taskId === f.taskId && inv.state !== 'retired',
        ),
      ).toHaveLength(0);

      // Second recheck attempt on the same priorReviewId stays strictly forbidden (409)
      const second = await postHttp(f, {
        ...f.baseRequest,
        requestId: 'd3b-after-fail-2',
        expectedRevision: f.gh.store.getCrewRevision('shared:collaboration', f.runId),
      });
      expect(second.status).toBe(409);
    });

    it('P2-2: below-cap NEEDS_WORK on recheck transitions via blocked to rework at N+1 without resetting attempt or cap', async () => {
      const f = await setupFixture(kind, {
        reviewIterationCap: 4,
        taskAttempt: 2,
        withUnclaimedReworkInvite: true,
      });
      const execRes = await postHttp(f, f.baseRequest);
      expect(execRes.status).toBe(200);

      const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const recheck = meta.coordination!.legacyVerificationRechecks![0]!;
      recheck.state = 'review_ready';
      f.gh.store.putSharedRun(meta);

      const reviewer = seedFreshReviewer(f, {
        suffix: 'fail-below-cap',
        invitationMessageId: 'inv-review-fail-below-cap',
      });
      const sharedInternal = f.gh.services.shared as unknown as {
        review: (credential: unknown, input: Record<string, unknown>) => unknown;
      };
      const updateSpy = vi.spyOn(f.gh.store, 'updateTask');
      try {
        sharedInternal.review(reviewer.credential, {
          requestId: 'd3b-fresh-needs-work-below-cap',
          correlationId: 'corr-d3b-nw-below',
          scopeId: 'scope',
          runId: f.runId,
          sessionId: reviewer.sessionId,
          generation: 1,
          assignmentId: reviewer.assignmentId,
          processInstanceId: reviewer.processInstanceId,
          token: reviewer.token,
          leaseRevision: 1,
          taskId: f.taskId,
          attempt: 2,
          sourceDigest: f.sourceDigest,
          evidenceDigest: sha('d3b-evidence-digest'),
          decision: 'NEEDS_WORK',
          feedback: 'Fresh independent review below cap found a defect',
        });
      } finally {
        const states = updateSpy.mock.calls.map(([task]) => task.state);
        updateSpy.mockRestore();
        // review() sets task.state = blocked before refreshReady() promotes eligible blocked -> ready.
        expect(states[0]).toBe('blocked');
      }

      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const afterTask = f.gh.store.getTask('shared:collaboration', f.taskId)!;
      const afterRun = f.gh.store.getCrewRun('shared:collaboration', f.runId)!;
      const afterRecheck = afterMeta.coordination!.legacyVerificationRechecks![0]!;
      expect(afterRecheck.state).toBe('failed');
      expect(typeof afterRecheck.failedByReviewId).toBe('string');
      expect(afterTask.state).toBe('ready');
      expect(afterTask.attempt).toBe(2);
      expect(afterRun.config.reviewIterationCap).toBe(4);

      const activeWorkInvites = afterMeta.coordination!.invitations.filter(
        (inv) =>
          inv.kind === 'work' &&
          inv.taskId === f.taskId &&
          inv.attempt === 2 &&
          inv.state === 'active',
      );
      expect(activeWorkInvites).toHaveLength(1);

      const retiredWorkInvites = afterMeta.coordination!.invitations.filter(
        (inv) =>
          inv.kind === 'work' &&
          inv.taskId === f.taskId &&
          inv.attempt === 2 &&
          inv.state === 'retired' &&
          inv.retirementReason === 'superseded_by_verification_recheck',
      );
      expect(retiredWorkInvites).toHaveLength(1);

      // Second recheck attempt on the same priorReviewId stays strictly forbidden (409)
      const second = await postHttp(f, {
        ...f.baseRequest,
        requestId: 'd3b-after-below-cap-fail-2',
        expectedRevision: f.gh.store.getCrewRevision('shared:collaboration', f.runId),
      });
      expect(second.status).toBe(409);
    });

    it('P2-2: below-cap MAJOR_RETHINK on recheck parks task in needs_human with no work invitation', async () => {
      const f = await setupFixture(kind, { reviewIterationCap: 4, taskAttempt: 2 });
      const execRes = await postHttp(f, f.baseRequest);
      expect(execRes.status).toBe(200);

      const meta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const recheck = meta.coordination!.legacyVerificationRechecks![0]!;
      recheck.state = 'review_ready';
      f.gh.store.putSharedRun(meta);

      const reviewer = seedFreshReviewer(f, {
        suffix: 'rethink-below-cap',
        invitationMessageId: 'inv-review-rethink-below-cap',
      });
      const sharedInternal = f.gh.services.shared as unknown as {
        review: (credential: unknown, input: Record<string, unknown>) => unknown;
      };
      sharedInternal.review(reviewer.credential, {
        requestId: 'd3b-fresh-rethink-below-cap',
        correlationId: 'corr-d3b-mr-below',
        scopeId: 'scope',
        runId: f.runId,
        sessionId: reviewer.sessionId,
        generation: 1,
        assignmentId: reviewer.assignmentId,
        processInstanceId: reviewer.processInstanceId,
        token: reviewer.token,
        leaseRevision: 1,
        taskId: f.taskId,
        attempt: 2,
        sourceDigest: f.sourceDigest,
        evidenceDigest: sha('d3b-evidence-digest'),
        decision: 'MAJOR_RETHINK',
        feedback: 'Fresh independent review requires major rethink',
      });

      const afterMeta = f.gh.store.getSharedRun('shared:collaboration', f.runId)!;
      const afterTask = f.gh.store.getTask('shared:collaboration', f.taskId)!;
      const afterRun = f.gh.store.getCrewRun('shared:collaboration', f.runId)!;
      const afterRecheck = afterMeta.coordination!.legacyVerificationRechecks![0]!;
      expect(afterRecheck.state).toBe('failed');
      expect(typeof afterRecheck.failedByReviewId).toBe('string');
      expect(afterTask.state).toBe('needs_human');
      expect(afterTask.attempt).toBe(2);
      expect(afterRun.config.reviewIterationCap).toBe(4);
      expect(
        afterMeta.coordination!.invitations.filter(
          (inv) => inv.kind === 'work' && inv.taskId === f.taskId && inv.state !== 'retired',
        ),
      ).toHaveLength(0);
    });

    if (kind === 'sqlite') {
      it('persists sanitized audit event and idempotent replay across a real SQLite close/reopen restart', async () => {
        const f = await setupFixture('sqlite');
        const execRes = await postHttp(f, f.baseRequest);
        expect(execRes.status).toBe(200);
        const auditEventId = execRes.json.auditEventId as string;
        expect(typeof auditEventId).toBe('string');

        const dbPath = join(f.gh.root, 'data.db');
        const reopened = new SqliteStore(dbPath);
        try {
          const restartedOp = new FactoryOperatorService({
            ...f.gh.services,
            store: reopened,
          });
          const restartedAudit = (await restartedOp.execute(
            'factory_audit_tail',
            baseTokens.operator,
            { limit: 50 },
            'd3b-sqlite-reopen-audit',
          )) as { events: Array<Record<string, unknown>> };
          const found = restartedAudit.events.find((e) => e.eventId === auditEventId);
          expect(found).toBeDefined();
          const serialized = JSON.stringify(found);
          expect(serialized).not.toContain('RAW_FEEDBACK_CANARY');
          expect(serialized).not.toContain(f.repoDir);

          const replayedAfterRestart = (await restartedOp.execute(
            'factory_verification_recheck',
            baseTokens.operator,
            f.baseRequest,
            'd3b-sqlite-reopen-replay',
          )) as Record<string, unknown>;
          expect(replayedAfterRestart).toMatchObject({
            mode: 'execute',
            outcome: 'replayed',
            replayed: true,
            recheckId: execRes.json.recheckId,
            auditEventId,
          });
        } finally {
          reopened.close();
        }
      });
    }
  },
);
