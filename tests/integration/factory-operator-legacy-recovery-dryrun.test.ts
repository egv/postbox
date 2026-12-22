import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import { runGit } from '../../src/adapters/git-guards';
import {
  factoryOperatorCatalog,
  type FactoryOperatorToolName,
} from '../../src/contracts/factory-operator';
import type { EffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import type {
  SharedAssignmentRecord,
  SharedOutcomeRecord,
  SharedReviewBinding,
} from '../../src/domain/shared';
import type { Review, Task } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { createFactoryMcpBridge } from '../../src/mcp/factory-bridge';
import * as sharedService from '../../src/services/shared';
import { canonicalCrewPayload } from '../../src/store/store';
import { tokens as baseTokens } from '../helpers/shared-026';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const CHECK_ID = 'unit_check';
const PROFILE_VERSION = 'v1';
const PROFILE_DIGEST = sha('d3a-profile-digest');
const INPUTS_DIGEST = sha('d3a-inputs-digest');
const POLICY_DIGEST = sha('d3a-policy-digest');

function makePolicy(reviewChecks: string[] = [CHECK_ID]): EffectiveVerificationPolicy {
  return {
    policyVersion: '1',
    policyDigest: POLICY_DIGEST,
    rules: [],
    checks: Object.fromEntries(
      reviewChecks.map((checkId) => [
        checkId,
        {
          profileVersion: PROFILE_VERSION,
          profileDigest: checkId === CHECK_ID ? PROFILE_DIGEST : sha(`d3a-profile-${checkId}`),
          inputsDigest: checkId === CHECK_ID ? INPUTS_DIGEST : sha(`d3a-inputs-${checkId}`),
          requiredCapabilities: ['linux-amd64'],
        },
      ]),
    ),
    stageChecks: {
      work: [],
      review: reviewChecks,
      qa: [],
    },
  };
}

async function createRealGitCandidate(repositoryId: string) {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-d3a-git-'));
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'd3a-test@example.com']);
  await runGit(dir, ['config', 'user.name', 'D3a Test']);
  await writeFile(join(dir, 'README.md'), 'base\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'base commit']);
  const baseSha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();

  await writeFile(join(dir, 'feature.ts'), 'export const value = 42;\n', 'utf8');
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
    evidenceArtifactUri?: string;
    deliveryMode?: 'source' | 'evidence_only';
    reviewChecks?: string[];
    checkAssertionFailure?: boolean;
    producerState?: SharedAssignmentRecord['state'];
  } = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'postbox-d3a-root-'));
  const gh = await githubHarness(kind);
  await gh.bootstrap();

  const scope = gh.store.getSharedScope('shared:collaboration', 'scope')!;
  const git = await createRealGitCandidate(scope.repositoryId);
  const configureRepoPath = opts.configureRepoPath ?? true;

  // Bind coordinator repo path via the exact env var parsed by SharedService.
  const prevRepoEnv = process.env.POSTBOX_SHARED_REPO_PATHS;
  if (configureRepoPath) {
    process.env.POSTBOX_SHARED_REPO_PATHS = JSON.stringify({
      [`${scope.owner}/${scope.repository}`.toLowerCase()]: git.dir,
    });
  } else {
    delete process.env.POSTBOX_SHARED_REPO_PATHS;
  }

  // Rebuild shared repo path lookup on the harness service so getSharedRepoPath reads the test repo.
  const sharedAny = gh.services.shared as unknown as {
    sharedRepoPaths: ReadonlyMap<string, string>;
  };
  sharedAny.sharedRepoPaths = configureRepoPath
    ? new Map([[`${scope.owner}/${scope.repository}`.toLowerCase(), git.dir]])
    : new Map();

  if (prevRepoEnv !== undefined) {
    process.env.POSTBOX_SHARED_REPO_PATHS = prevRepoEnv;
  } else {
    delete process.env.POSTBOX_SHARED_REPO_PATHS;
  }

  const admitted = await gh.admit('admit-d3a');
  expect(admitted.status).toBe(200);
  const runId = String(admitted.body.runId);
  const taskId = 'task-d3a-1';
  const sourceAttempt = (opts.taskAttempt ?? 2) - 1;
  const taskAttempt = opts.taskAttempt ?? 2;
  const nowIso = gh.clock.now().toISOString();
  const farFuture = new Date(gh.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  const priorReviewId = 'rev-legacy-1';
  const producerAssignmentId = 'assign-work-producer';
  const evidenceDigest = sha('d3a-evidence-digest');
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
              inputDigest: sha('d3a-input-digest'),
              assignmentGeneration: 1,
              requiredChecksDigest: sha('d3a-required-checks-digest'),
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
    description: 'Legacy verification-only blocked task',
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
    integrationBranch: 'integration/d3a',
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
    feedback: 'Verification runner unavailable during review checks.',
    ...(opts.reviewFindings ? { findings: opts.reviewFindings } : {}),
    createdAt: nowIso,
  });

  const metadata = gh.store.getSharedRun('shared:collaboration', runId)!;
  const policy = makePolicy(opts.reviewChecks ?? [CHECK_ID]);
  metadata.effectiveVerificationPolicy = policy;
  metadata.stage = 'in_review';
  metadata.taskLabels[taskId] = {
    key: taskId,
    title: 'Legacy Task',
    capabilities: ['linux-amd64'],
    reviewCapabilities: ['linux-amd64'],
    integration: false,
    ...(opts.deliveryMode ? { deliveryMode: opts.deliveryMode } : {}),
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
    state: opts.producerState ?? 'fenced',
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
        uri: opts.evidenceArtifactUri ?? `artifact://source/${git.sourceDigest}`,
        digest: git.sourceDigest,
        shareWithTaskIds: [taskId],
        kind: 'source',
      },
      {
        uri: `artifact://evidence/${evidenceDigest}`,
        digest: evidenceDigest,
        shareWithTaskIds: [taskId],
        kind: 'evidence',
      },
    ],
    completedAt: nowIso,
  };

  const binding: SharedReviewBinding = {
    reviewId: priorReviewId,
    assignmentId: 'assign-review-1',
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
  gh.store.putSharedRun(metadata);

  const app = buildApp(gh.services);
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
  const operatorClient = new Client({ name: 'd3a-test', version: '1.0' });
  await operatorClient.connect(clientTransport);

  const expectedRevision = gh.store.getCrewRevision('shared:collaboration', runId);
  const baseRequest: Record<string, unknown> = {
    requestId: 'd3a-req-1',
    dryRun: true,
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

async function callMcp(f: Fixture, args: Record<string, unknown>) {
  const result = await f.operatorClient.callTool({
    name: 'factory_verification_recheck',
    arguments: args,
  });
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

describe('D3a contract & catalog parity', () => {
  it('registers factory_verification_recheck on factoryOperatorCatalog with closed schemas', () => {
    const tool = factoryOperatorCatalog.find(
      (entry) => entry.name === ('factory_verification_recheck' as FactoryOperatorToolName),
    );
    expect(tool).toBeDefined();
    expect(tool!.http).toEqual({
      method: 'POST',
      path: '/v1/factory/verification/recheck',
    });
    expect((tool!.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(
      false,
    );
    expect((tool!.outputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(
      false,
    );
  });
});

describe.each(['memory', 'sqlite'] as const)(
  'D3a legacy verification-only recovery dry-run (%s)',
  (kind) => {
    it('returns identical eligible dry-run preview over HTTP and MCP with ZERO store mutations', async () => {
      const f = await setupFixture(kind);
      const before = storeSnapshot(f);

      const httpRes = await postHttp(f, f.baseRequest);
      expect(httpRes.status).toBe(200);
      const tool = factoryOperatorCatalog.find(
        (entry) => entry.name === 'factory_verification_recheck',
      )!;
      expect(Value.Check(tool.outputSchema, httpRes.json)).toBe(true);
      expect(httpRes.json).toMatchObject({
        mode: 'dry_run',
        eligible: true,
        outcome: 'eligible',
        replayed: false,
        scopeId: 'scope',
        runId: f.runId,
        taskId: f.taskId,
        sourceAttempt: 1,
        expectedTaskAttempt: 2,
        priorReviewId: f.priorReviewId,
        revision: f.expectedRevision,
        recheckId: null,
        requiredCheckCount: 1,
        denialCode: null,
        denialReason: null,
        requiresFreshIndependentReview: true,
        requiresIntegratedQa: true,
        auditEventId: null,
      });
      expect(Array.isArray(httpRes.json.verificationJobIds)).toBe(true);
      expect((httpRes.json.verificationJobIds as string[]).length).toBe(1);

      const mcpRes = await callMcp(f, f.baseRequest);
      expect(mcpRes.isError).toBe(false);
      expect(mcpRes.body).toEqual(httpRes.json);

      // Zero state mutations across EVERY store table.
      expect(storeSnapshot(f)).toBe(before);
    });

    it('computes canonical sorted requiredChecksDigest and verificationJobIds for unsorted review checks', async () => {
      const reviewChecks = ['z-final-review', 'a-first-review'];
      const f = await setupFixture(kind, { reviewChecks });
      const before = storeSnapshot(f);
      const spy = vi.spyOn(sharedService, 'deriveVerificationJobIdentity');
      let httpRes: Awaited<ReturnType<typeof postHttp>>;
      let capturedDigests: string[];
      try {
        httpRes = await postHttp(f, f.baseRequest);
        capturedDigests = spy.mock.calls.map(([arg]) => arg.requiredChecksDigest);
      } finally {
        spy.mockRestore();
      }
      expect(httpRes.status).toBe(200);
      expect(httpRes.json.eligible).toBe(true);
      expect(httpRes.json.requiredCheckCount).toBe(2);

      const policy = makePolicy(reviewChecks);
      const target = {
        kind: 'candidate' as const,
        scopeId: 'scope',
        runId: f.runId,
        taskId: f.taskId,
        workAttempt: 1,
        originalProducerMemberId: 'member-worker-1',
        originalProducerUserId: 'user-worker-1',
        baseSha: f.baseSha,
        commitSha: f.commitSha,
        treeSha: f.treeSha,
        sourceDigest: f.sourceDigest,
      };
      const entryFor = (checkId: string) => {
        const pin = policy.checks[checkId]!;
        return {
          checkId,
          stage: 'review' as const,
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
        };
      };
      const sortedChecks = [...reviewChecks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const sortedDigest = sha(canonicalCrewPayload(sortedChecks.map(entryFor)));
      const unsortedDigest = sha(canonicalCrewPayload(reviewChecks.map(entryFor)));
      expect(sortedDigest).not.toBe(unsortedDigest);

      const jobIdsFor = (checks: string[], requiredChecksDigest: string) =>
        checks.map((checkId) => {
          const pin = policy.checks[checkId]!;
          return sharedService.deriveVerificationJobIdentity({
            scopeId: 'scope',
            runId: f.runId,
            stage: 'review',
            target,
            checkId,
            profileVersion: pin.profileVersion,
            profileDigest: pin.profileDigest,
            policyDigest: policy.policyDigest,
            inputsDigest: pin.inputsDigest!,
            requiredChecksDigest,
          }).jobId;
        });

      expect(capturedDigests).toEqual([sortedDigest, sortedDigest]);
      expect(capturedDigests).not.toContain(unsortedDigest);
      expect(httpRes.json.verificationJobIds).toEqual(jobIdsFor(sortedChecks, sortedDigest));
      expect(httpRes.json.verificationJobIds).not.toEqual(jobIdsFor(reviewChecks, unsortedDigest));

      const mcpRes = await callMcp(f, f.baseRequest);
      expect(mcpRes.isError).toBe(false);
      expect(mcpRes.body).toEqual(httpRes.json);
      expect(storeSnapshot(f)).toBe(before);
    });

    it('allows eligible dry-run at reviewIterationCap (needs_human) without resetting attempt or cap', async () => {
      const f = await setupFixture(kind, {
        taskState: 'needs_human',
        taskAttempt: 2,
        reviewIterationCap: 2,
      });
      const before = storeSnapshot(f);
      const httpRes = await postHttp(f, f.baseRequest);
      expect(httpRes.status).toBe(200);
      expect(httpRes.json.eligible).toBe(true);
      expect(httpRes.json.outcome).toBe('eligible');
      expect(storeSnapshot(f)).toBe(before);
    });

    it('enforces explicit attestation on dryRun: false (400) with ZERO mutations now that d3-execute is enabled', async () => {
      const f = await setupFixture(kind);
      const before = storeSnapshot(f);
      const res = await postHttp(f, {
        ...f.baseRequest,
        dryRun: false,
        confirmVerificationOnly: false,
      });
      expect(res.status).toBe(400);
      expect(res.json.code).toBe('BAD_REQUEST');
      expect(storeSnapshot(f)).toBe(before);
    });

    it('denies unattested, missing-field, unauthorized, and secret-bearing calls cleanly', async () => {
      const f = await setupFixture(kind);
      const before = storeSnapshot(f);

      const noAuth = await fetch(`${f.baseUrl}/v1/factory/verification/recheck`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(f.baseRequest),
      });
      expect(noAuth.status).toBe(401);

      const nonOp = await postHttp(f, f.baseRequest, baseTokens.contributor);
      expect(nonOp.status).toBe(403);

      const missingConfirm = { ...f.baseRequest };
      delete missingConfirm.confirmVerificationOnly;
      const missingRes = await postHttp(f, missingConfirm);
      expect(missingRes.status).toBe(400);

      const unattested = await postHttp(f, {
        ...f.baseRequest,
        confirmVerificationOnly: false,
      });
      expect(unattested.status).toBe(200);
      expect(unattested.json).toMatchObject({
        mode: 'dry_run',
        eligible: false,
        outcome: 'denied',
        denialCode: 'BAD_REQUEST',
        denialReason: 'attestation_required',
      });

      const unattestedMcp = await callMcp(f, {
        ...f.baseRequest,
        confirmVerificationOnly: false,
      });
      expect(unattestedMcp.isError).toBe(false);
      expect(unattestedMcp.body).toEqual(unattested.json);

      const secretRes = await postHttp(f, {
        ...f.baseRequest,
        reason: ['ghp', 'secretCanaryToken1234567890'].join('_'),
      });
      expect(secretRes.status).toBe(400);

      expect(storeSnapshot(f)).toBe(before);
    });

    it('denies structured findings, assertion_failure, non-NEEDS_WORK review, and missing/changed bindings', async () => {
      // 1. Structured findings -> substantive_or_mixed_findings
      const fFindings = await setupFixture(kind, {
        reviewFindings: [
          {
            id: 'f-1',
            severity: 'P2',
            filePath: 'feature.ts',
            line: 1,
            inDiff: true,
            title: 'Bug',
            detail: 'Substantive defect in candidate code',
          },
        ],
      });
      const rFindings = await postHttp(fFindings, fFindings.baseRequest);
      expect(rFindings.status).toBe(200);
      expect(rFindings.json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'substantive_or_mixed_findings',
      });

      // 2. Assertion failure check -> substantive_or_mixed_findings
      const fAssert = await setupFixture(kind, { checkAssertionFailure: true });
      const rAssert = await postHttp(fAssert, fAssert.baseRequest);
      expect(rAssert.status).toBe(200);
      expect(rAssert.json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'substantive_or_mixed_findings',
      });

      // 3. MAJOR_RETHINK -> prior_review_ineligible
      const fRethink = await setupFixture(kind, { reviewDecision: 'MAJOR_RETHINK' });
      const rRethink = await postHttp(fRethink, fRethink.baseRequest);
      expect(rRethink.status).toBe(200);
      expect(rRethink.json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'prior_review_ineligible',
      });

      // 4. Changed treeSha / sourceDigest / producer / revision / policy / attempt
      const fClean = await setupFixture(kind);
      const before = storeSnapshot(fClean);

      expect(
        (await postHttp(fClean, { ...fClean.baseRequest, treeSha: 'f'.repeat(40) })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'candidate_binding_mismatch',
      });
      expect(
        (await postHttp(fClean, { ...fClean.baseRequest, originalProducerMemberId: 'wrong' })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'producer_mismatch',
      });
      expect(
        (await postHttp(fClean, { ...fClean.baseRequest, expectedRevision: 99999 })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'STALE_REVISION',
        denialReason: 'revision_drift',
      });
      expect(
        (await postHttp(fClean, { ...fClean.baseRequest, policyDigest: '0'.repeat(64) })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'policy_drift',
      });
      expect(
        (await postHttp(fClean, { ...fClean.baseRequest, sourceAttempt: 0 })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'STALE_REVISION',
        denialReason: 'attempt_drift',
      });
      expect(storeSnapshot(fClean)).toBe(before);
    });

    it('denies missing trusted repo, local_only receipt, disabled scope, holds, open question, evidence_only, and no review checks', async () => {
      // Missing coordinator Git repo path
      const fNoRepo = await setupFixture(kind, { configureRepoPath: false });
      expect((await postHttp(fNoRepo, fNoRepo.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'DEPENDENCY_BLOCKED',
        denialReason: 'trusted_source_unavailable',
      });

      // local_only non-portable source receipt
      const fLocal = await setupFixture(kind, {
        configureRepoPath: false,
        evidenceArtifactUri: 'local_only://worker-host/cand-1',
      });
      expect((await postHttp(fLocal, fLocal.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'FORBIDDEN',
        denialReason: 'non_portable_local_only_source',
      });

      // No required review checks
      const fNoChecks = await setupFixture(kind, { reviewChecks: [] });
      expect((await postHttp(fNoChecks, fNoChecks.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'no_required_review_checks',
      });

      // evidence_only disabled
      const fEvidence = await setupFixture(kind, { deliveryMode: 'evidence_only' });
      expect((await postHttp(fEvidence, fEvidence.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'FORBIDDEN',
        denialReason: 'evidence_only_disabled',
      });

      // Producer not fenced -> active_ownership_or_quarantine
      const fActiveProd = await setupFixture(kind, { producerState: 'active' });
      expect((await postHttp(fActiveProd, fActiveProd.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'active_ownership_or_quarantine',
      });

      // Disabled scope, quarantine, open question on clean fixture
      const fHolds = await setupFixture(kind);
      const scope = fHolds.gh.store.getSharedScope('shared:collaboration', 'scope')!;
      fHolds.gh.store.putSharedScope({ ...scope, enabled: false });
      expect((await postHttp(fHolds, fHolds.baseRequest)).json).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'scope_disabled',
      });
      fHolds.gh.store.putSharedScope({ ...scope, enabled: true });

      const meta = fHolds.gh.store.getSharedRun('shared:collaboration', fHolds.runId)!;
      meta.reconciliation = { blocked: 'opted_out', decisions: {} };
      fHolds.gh.store.putSharedRun(meta);
      const revQ = fHolds.gh.store.getCrewRevision('shared:collaboration', fHolds.runId);
      expect(
        (await postHttp(fHolds, { ...fHolds.baseRequest, expectedRevision: revQ })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'repository_quarantined',
      });
      delete meta.reconciliation;
      meta.questions = [
        {
          questionId: 'q-open-1',
          runId: fHolds.runId,
          githubIssueNumber: 1,
          question: 'Clarify?',
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'api',
          askedAt: fHolds.gh.clock.now().toISOString(),
          status: 'open',
        },
      ];
      fHolds.gh.store.putSharedRun(meta);
      const revOpen = fHolds.gh.store.getCrewRevision('shared:collaboration', fHolds.runId);
      expect(
        (await postHttp(fHolds, { ...fHolds.baseRequest, expectedRevision: revOpen })).json,
      ).toMatchObject({
        eligible: false,
        denialCode: 'CONFLICT',
        denialReason: 'unresolved_question_or_request',
      });
    });
  },
);
