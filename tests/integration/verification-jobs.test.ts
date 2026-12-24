import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as ed25519Sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import { loadConfig } from '../../src/config/config';
import { sharedDefinition } from '../../src/contracts/shared';
import { FakeClock } from '../../src/domain/clock';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { FakeWaker } from '../helpers';
import { FakeSpawner } from '../../src/services/spawner';
import {
  SHARED_REPO_PATHS_ENV,
  deriveVerificationJobIdentity,
  resolveTrustedStageChecks,
} from '../../src/services/shared';
import { canonicalCrewPayload } from '../../src/store/store';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type {
  EffectiveVerificationPolicy,
  SharedAssignmentRecord,
  SharedCredential,
  SharedOutcomeRecord,
  SharedVerificationGrant,
  SharedPendingVerificationJobInput,
  SharedRunRecord,
  SharedVerificationJobGeneration,
  SharedVerificationJobRecord,
  VerificationCandidateIdentity,
  VerificationQaIdentity,
  VerificationCheckResult,
  VerificationRequiredCheck,
  VerificationStage,
} from '../../src/domain/shared';
import { newId } from '../../src/domain/ids';
import { sharedServiceAccess } from '../../src/services/shared-access';
import { sharedHarness, scopeInput, type SharedHarness } from '../helpers/shared-026';

let h: SharedHarness | undefined;
let savedRepoPathsEnv: string | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
  else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
  savedRepoPathsEnv = undefined;
  await h?.close();
  h = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const DIGEST_PROFILE_1 = '3'.repeat(64);
const DIGEST_PROFILE_2 = '4'.repeat(64);
const DIGEST_POLICY_2 = '6'.repeat(64);
const DIGEST_INPUTS_1 = '7'.repeat(64);
const DIGEST_INPUTS_2 = '8'.repeat(64);
const DIGEST_SOURCE_2 = '2'.repeat(64);
const DIGEST_REQUIRED_2 = 'b'.repeat(64);
const DIGEST_PROBE = 'c'.repeat(64);
const REPOSITORY_ID = '20'; // matches scopeInput().repositoryId

interface SyntheticGitFixture {
  repo: string;
  baseSha: string;
  commit1: string;
  tree1: string;
  sourceDigest1: string;
  commit2: string;
  tree2: string;
  sourceDigest2: string;
  qaShaA: string;
  qaTreeA: string;
  qaShaB: string; // adds guarded.ts -> triggers path-only QA check 'synthetic.pending'
  qaTreeB: string;
  qaShaC: string;
  qaTreeC: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic Test',
      GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic Test',
      GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
    },
  }).trim();
}

function writeRepoFile(repo: string, relPath: string, content: string): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function commitFile(repo: string, parent: string, branch: string, file: string, content: string) {
  git(repo, ['checkout', '-B', branch, parent]);
  writeRepoFile(repo, file, content);
  git(repo, ['add', file]);
  git(repo, ['commit', '-m', `synthetic ${branch}`]);
  return git(repo, ['rev-parse', 'HEAD']);
}

async function createSyntheticFixture(): Promise<SyntheticGitFixture> {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c1b-repo-')));
  tempDirs.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'core.hooksPath', '/dev/null']);
  writeRepoFile(repo, 'plain/base.ts', 'export const base = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  const commit1 = commitFile(repo, baseSha, 'cand-1', 'plain/source.ts', 'export const v = 1;\n');
  const tree1 = await resolveCommittedTreeSha(repo, commit1);
  const sourceDigest1 = await computeCommittedSourceDigest(repo, REPOSITORY_ID, baseSha, commit1);

  const commit2 = commitFile(repo, baseSha, 'cand-2', 'plain/source.ts', 'export const v = 2;\n');
  const tree2 = await resolveCommittedTreeSha(repo, commit2);
  const sourceDigest2 = await computeCommittedSourceDigest(repo, REPOSITORY_ID, baseSha, commit2);

  const qaShaA = commitFile(repo, baseSha, 'qa-a', 'plain/qa-a.ts', 'export const qa = "a";\n');
  const qaTreeA = await resolveCommittedTreeSha(repo, qaShaA);

  const qaShaB = commitFile(
    repo,
    baseSha,
    'qa-b',
    'guarded.ts',
    'export const guarded = "triggered";\n',
  );
  const qaTreeB = await resolveCommittedTreeSha(repo, qaShaB);

  const qaShaC = commitFile(repo, baseSha, 'qa-c', 'plain/qa-c.ts', 'export const qa = "c";\n');
  const qaTreeC = await resolveCommittedTreeSha(repo, qaShaC);

  git(repo, ['checkout', 'main']);
  return {
    repo,
    baseSha,
    commit1,
    tree1,
    sourceDigest1,
    commit2,
    tree2,
    sourceDigest2,
    qaShaA,
    qaTreeA,
    qaShaB,
    qaTreeB,
    qaShaC,
    qaTreeC,
  };
}

function makeEffectivePolicy(
  overrides: {
    policyVersion?: string;
    profileDigest?: string;
    inputsDigest?: string;
    includePathRule?: boolean;
  } = {},
): EffectiveVerificationPolicy {
  const profileDigest = overrides.profileDigest ?? DIGEST_PROFILE_1;
  const inputsDigest = overrides.inputsDigest ?? DIGEST_INPUTS_1;
  const pin = { profileVersion: '1.0.0', profileDigest, inputsDigest };
  const rules = [
    {
      id: 'base-work',
      match: { labels: ['synthetic'], roles: ['dev' as const] },
      requireChecks: ['synthetic.check', 'synthetic.pending'],
    },
    {
      id: 'base-review',
      match: { labels: ['synthetic'], roles: ['reviewer' as const] },
      requireChecks: ['synthetic.check'],
    },
    {
      id: 'base-qa',
      match: { labels: ['synthetic'], roles: ['qa' as const] },
      requireChecks: ['synthetic.check', 'synthetic.qa.other'],
    },
    ...(overrides.includePathRule === false
      ? []
      : [
          {
            id: 'guarded-qa',
            match: { paths: ['guarded.ts'], roles: ['qa' as const] },
            requireChecks: ['synthetic.pending'],
          },
        ]),
  ];
  return deriveEffectiveVerificationPolicy(
    {
      policyVersion: overrides.policyVersion ?? '1.0.0',
      checks: {
        'synthetic.check': pin,
        'synthetic.pending': pin,
        'synthetic.qa.other': pin,
      },
      rules,
    },
    { issueLabels: ['synthetic'] },
  );
}

function requiredChecksDigestFor(
  policy: EffectiveVerificationPolicy,
  stage: VerificationStage,
  checks: readonly string[] = policy.stageChecks[stage],
): string {
  const uniqueSorted = [...new Set(checks)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pinEntries: VerificationRequiredCheck[] = uniqueSorted.map((checkId) => {
    const pin = policy.checks[checkId];
    if (!pin) throw new Error(`missing policy check pin for ${checkId}`);
    return {
      checkId,
      stage,
      profileVersion: pin.profileVersion,
      profileDigest: pin.profileDigest,
    };
  });
  return sha256(canonicalCrewPayload(pinEntries));
}

function makeWorkAssignment(
  harness: SharedHarness,
  runId: string,
  taskId: string,
  attempt = 0,
  sourceDigest?: string,
  state: SharedAssignmentRecord['state'] = 'active',
): SharedAssignmentRecord {
  const now = harness.clock.now().toISOString();
  const expires = new Date(harness.clock.now().getTime() + 60_000).toISOString();
  return {
    assignmentId: `assign-${runId}-${taskId}-${attempt}`,
    kind: 'work',
    runId,
    scopeId: 'scope',
    taskId,
    attempt,
    credentialId: 'cred-producer',
    userId: 'user-producer',
    poolId: 'pool-producer',
    hostId: 'host-producer',
    agentId: 'agent-producer',
    sessionId: 'session-producer',
    generation: 1,
    memberId: 'member-producer',
    workspaceId: 'ws-producer',
    tokenHash: sha256(`producer-token-${runId}-${taskId}-${attempt}`),
    processInstanceId: `proc-producer-${runId}`,
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: expires,
    renewBy: expires,
    noProgressDeadlineAt: expires,
    continuousDeadlineAt: expires,
    state,
    requiredChecks: ['synthetic.check', 'synthetic.pending'],
    ...(sourceDigest !== undefined ? { sourceDigest } : {}),
    createdAt: now,
    updatedAt: now,
    invitationMessageId: `inv-${runId}-${taskId}-${attempt}`,
  };
}

interface SeedSharedRunOptions {
  runId?: string;
  taskId?: string;
  deliveryMode?: 'source' | 'evidence_only';
  effectiveVerificationPolicy?: EffectiveVerificationPolicy | null;
  includeWorkAssignment?: boolean;
  workAssignmentState?: SharedAssignmentRecord['state'];
  includeCompletedOutcome?: boolean;
  includeAttemptGit?: boolean;
  taskAttempt?: number;
  qaAttempt?: number;
  qaState?: 'idle' | 'in_qa' | 'passed' | 'failed';
  qaStage?: 'required' | 'off';
  reviewedIntegrationSha?: string;
  reviewedIntegrationTreeSha?: string;
  integrationSha?: string;
  extraTaskIds?: string[];
  commitSha?: string;
  sourceDigest?: string;
}

function seedSharedRun(
  harness: SharedHarness,
  fx: SyntheticGitFixture,
  options: SeedSharedRunOptions = {},
): void {
  const runId = options.runId ?? 'run-c1b';
  const taskId = options.taskId ?? 'task-1';
  const taskAttempt = options.taskAttempt ?? 0;
  const sourceDigest = options.sourceDigest ?? fx.sourceDigest1;
  const commitSha = options.commitSha ?? fx.commit1;
  const qaSha = options.reviewedIntegrationSha ?? fx.qaShaA;
  const qaTree = options.reviewedIntegrationTreeSha ?? fx.qaTreeA;
  const integrationSha = options.integrationSha ?? qaSha;
  const now = harness.clock.now().toISOString();
  const tenantId = harness.services.shared!.tenantId;
  const policy =
    options.effectiveVerificationPolicy === null
      ? undefined
      : (options.effectiveVerificationPolicy ?? makeEffectivePolicy());

  harness.store.insertCrewRun({
    id: runId,
    tenantId,
    brief: 'synthetic c1b verification jobs run',
    workingContext: { repoPath: fx.repo, isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
    state: 'executing',
    summary: null,
    createdAt: now,
    updatedAt: now,
  });

  harness.store.upsertRunGitState({
    crewRunId: runId,
    tenantId,
    baseBranch: 'main',
    baseSha: fx.baseSha,
    integrationBranch: `postbox/run-${runId}`,
    integrationSha,
    updatedAt: now,
  });

  const allTaskIds = [taskId, ...(options.extraTaskIds ?? [])];
  const taskLabels: SharedRunRecord['taskLabels'] = {};
  const assignments: SharedAssignmentRecord[] = [];
  const outcomes: SharedOutcomeRecord[] = [];

  for (const id of allTaskIds) {
    harness.store.insertTask({
      id,
      tenantId,
      crewRunId: runId,
      description: 'Synthetic task for C1b verification jobs',
      dependsOn: [],
      state: options.includeCompletedOutcome ? 'completed' : 'claimed',
      claimedBy: 'member-producer',
      attempt: taskAttempt,
      createdAt: now,
      updatedAt: now,
    });
    taskLabels[id] = {
      key: id,
      title: 'Synthetic task',
      capabilities: [],
      reviewCapabilities: [],
      integration: false,
      ...(options.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
    };
    if (options.includeWorkAssignment !== false) {
      const assignmentState =
        options.workAssignmentState ?? (options.includeCompletedOutcome ? 'completed' : 'active');
      const assignment = makeWorkAssignment(
        harness,
        runId,
        id,
        taskAttempt,
        sourceDigest,
        assignmentState,
      );
      assignments.push(assignment);
      if (options.includeCompletedOutcome) {
        outcomes.push({
          taskId: id,
          attempt: taskAttempt,
          assignmentId: assignment.assignmentId,
          outcome: 'completed',
          sourceDigest,
          evidenceDigest: sha256(`ev-${id}`),
          checks: [],
          checksDigest: sha256(`chk-${id}`),
          artifacts: [],
          completedAt: now,
        });
      }
    }
    if (options.includeAttemptGit) {
      harness.store.upsertTaskAttemptGit({
        crewRunId: runId,
        tenantId,
        taskId: id,
        attempt: taskAttempt,
        baseSha: fx.baseSha,
        reviewedSha: commitSha,
        integratedSha: null,
        rescueRef: null,
        updatedAt: now,
      });
    }
  }

  const sharedRun: SharedRunRecord & { issueLabels?: string[] } = {
    tenantId,
    runId,
    scopeId: 'scope',
    parentIssueId: '101',
    issueLabels: ['synthetic'],
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    stage: 'in_dev',
    qaStage: options.qaStage ?? 'required',
    qaAttempt: options.qaAttempt ?? 1,
    qaState: options.qaState ?? 'in_qa',
    reviewedIntegrationSha: qaSha,
    reviewedIntegrationTreeSha: qaTree,
    ...(policy ? { effectiveVerificationPolicy: policy } : {}),
    taskLabels,
    memberIdentities: [],
    coordination: {
      coordinatorActorId: 'coord-actor',
      invitations: [],
      assignments,
      outcomes,
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
  };
  harness.store.putSharedRun(sharedRun);
}

function candidateTarget(
  fx: SyntheticGitFixture,
  overrides: Partial<VerificationCandidateIdentity> = {},
): VerificationCandidateIdentity {
  return {
    kind: 'candidate',
    scopeId: 'scope',
    runId: 'run-c1b',
    taskId: 'task-1',
    workAttempt: 0,
    originalProducerMemberId: 'member-producer',
    originalProducerUserId: 'user-producer',
    baseSha: fx.baseSha,
    commitSha: fx.commit1,
    treeSha: fx.tree1,
    sourceDigest: fx.sourceDigest1,
    ...overrides,
  };
}

function qaTarget(
  fx: SyntheticGitFixture,
  overrides: Partial<VerificationQaIdentity> = {},
): VerificationQaIdentity {
  return {
    kind: 'integrated_qa',
    scopeId: 'scope',
    runId: 'run-c1b',
    qaAttempt: 1,
    integratedCommitSha: fx.qaShaA,
    integratedTreeSha: fx.qaTreeA,
    ...overrides,
  };
}

function pendingJobInput(
  fx: SyntheticGitFixture,
  overrides: Partial<SharedPendingVerificationJobInput> = {},
  policy: EffectiveVerificationPolicy = makeEffectivePolicy(),
): SharedPendingVerificationJobInput {
  const stage = overrides.stage ?? 'work';
  const target = overrides.target ?? (stage === 'qa' ? qaTarget(fx) : candidateTarget(fx));
  const checkId = overrides.checkId ?? 'synthetic.check';
  return {
    scopeId: 'scope',
    runId: 'run-c1b',
    stage,
    target,
    checkId,
    profileVersion: '1.0.0',
    profileDigest: DIGEST_PROFILE_1,
    policyDigest: policy.policyDigest,
    inputsDigest: DIGEST_INPUTS_1,
    requiredChecksDigest: requiredChecksDigestFor(policy, stage),
    transferKey: 'bundle-key-1',
    ...overrides,
  };
}

function generationInput(harness: SharedHarness, job: SharedVerificationJobRecord, tag = 'a') {
  const nowMs = harness.clock.now().getTime();
  return {
    runId: job.runId,
    jobId: job.jobId,
    expectedEligibilityGeneration: job.eligibilityGeneration,
    leaseId: `lease-${tag}`,
    credentialId: `cred-${tag}`,
    userId: `user-${tag}`,
    poolId: 'pool-a',
    hostId: `host-${tag}`,
    agentId: `agent-${tag}`,
    sessionId: `session-${tag}`,
    sessionGeneration: 1,
    processInstanceId: `proc-${tag}`,
    tokenHash: sha256(`token-${tag}`),
    claimNonceHash: sha256(`nonce-${tag}`),
    leaseExpiresAt: new Date(nowMs + 60_000).toISOString(),
    renewBy: new Date(nowMs + 20_000).toISOString(),
    noProgressDeadlineAt: new Date(nowMs + 120_000).toISOString(),
    continuousDeadlineAt: new Date(nowMs + 300_000).toISOString(),
    probeDigest: DIGEST_PROBE,
    environmentId: sha256(`env-${tag}`),
    attemptFingerprint: sha256(`attempt-${tag}`),
  };
}

type C1bSharedService = {
  ensurePendingVerificationJob(input: SharedPendingVerificationJobInput): Promise<{
    job: SharedVerificationJobRecord;
    created: boolean;
  }>;
  listVerificationJobs(runId: string): SharedVerificationJobRecord[];
  getVerificationJob(runId: string, jobId: string): SharedVerificationJobRecord | undefined;
  allocateVerificationJobGeneration(input: ReturnType<typeof generationInput>): Promise<{
    job: SharedVerificationJobRecord;
    generation: SharedVerificationJobGeneration;
  }>;
  execute(operation: 'heartbeat', bearer: string | undefined, raw: unknown): Promise<unknown>;
};

async function openHarnessWithRepo(kind: 'memory' | 'sqlite') {
  const fx = await createSyntheticFixture();
  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${fx.repo}`;
  h = await sharedHarness(kind);
  await h.services.shared?.webhooks.stop();
  expect((await h.request('scope_put', scopeInput())).status).toBe(200);
  return { harness: h, fx, service: h.services.shared as unknown as C1bSharedService };
}

describe.each(['memory', 'sqlite'] as const)('%s pending verification jobs (C1b)', (kind) => {
  it('deduplicates duplicate pending check-job requests without extra graph tasks or work attempts', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx);

    const first = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    const second = await service.ensurePendingVerificationJob(pendingJobInput(fx));

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.jobId).toBe(first.job.jobId);
    expect(second.job.inputDigest).toBe(first.job.inputDigest);
    expect(second.job.state).toBe('pending');
    expect(second.job.eligibilityGeneration).toBe(1);
    expect(second.job.latestGeneration).toBe(0);
    expect(second.job.generations).toEqual([]);
    expect(second.job.recovery).toEqual({
      replacementsUsed: 0,
      maxReplacements: 1,
      failedEnvironments: [],
    });

    const jobs = service.listVerificationJobs('run-c1b');
    expect(jobs).toHaveLength(1);
    expect(service.getVerificationJob('run-c1b', first.job.jobId)).toEqual(first.job);

    const tasks = harness.store.listTasks('run-c1b');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.attempt).toBe(0);
    const run = harness.store.getSharedRun(harness.services.shared!.tenantId, 'run-c1b')!;
    expect(run.coordination?.assignments).toHaveLength(1);
    expect(run.coordination?.invitations).toEqual([]);
    expect(run.coordination?.outcomes).toEqual([]);
    expect(run.coordination?.reviewBindings).toEqual([]);
    expect(run.qaReports).toBeUndefined();
  });

  it('serializes concurrent racing creation and generation claims to one logical job and one bound generation', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx);

    const results = await Promise.all([
      service.ensurePendingVerificationJob(pendingJobInput(fx)),
      service.ensurePendingVerificationJob(pendingJobInput(fx)),
      service.ensurePendingVerificationJob(pendingJobInput(fx)),
    ]);

    expect(results.filter((entry) => entry.created)).toHaveLength(1);
    expect(new Set(results.map((entry) => entry.job.jobId)).size).toBe(1);
    const job = results[0]!.job;

    const claimAttempts = await Promise.allSettled([
      service.allocateVerificationJobGeneration(generationInput(harness, job, 'winner-or-loser-1')),
      service.allocateVerificationJobGeneration(generationInput(harness, job, 'winner-or-loser-2')),
    ]);

    const fulfilled = claimAttempts.filter((entry) => entry.status === 'fulfilled');
    const rejected = claimAttempts.filter((entry) => entry.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = fulfilled[0]!.value;
    expect(winner.job.jobId).toBe(job.jobId);
    expect(winner.job.state).toBe('leased');
    expect(winner.job.latestGeneration).toBe(1);
    expect(winner.job.generations).toHaveLength(1);
    expect(winner.generation.generation).toBe(1);
    expect(winner.generation.state).toBe('active');
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(1);
    expect(harness.store.listTasks('run-c1b')).toHaveLength(1);
    expect(harness.store.listTasks('run-c1b')[0]!.attempt).toBe(0);
  });

  it('rolls back failed transactions without leaving orphan pending verification jobs', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx);

    const putSpy = vi.spyOn(harness.store, 'putSharedRun').mockImplementationOnce(() => {
      throw new Error('simulated storage write failure');
    });
    await expect(service.ensurePendingVerificationJob(pendingJobInput(fx))).rejects.toThrow(
      'simulated storage write failure',
    );
    putSpy.mockRestore();
    expect(service.listVerificationJobs('run-c1b')).toEqual([]);

    const notifySpy = vi
      .spyOn(harness.services.shared as unknown as { notify: (scopeId: string) => void }, 'notify')
      .mockImplementationOnce(() => {
        throw new Error('simulated post-write transaction abort');
      });
    await expect(service.ensurePendingVerificationJob(pendingJobInput(fx))).rejects.toThrow(
      'simulated post-write transaction abort',
    );
    notifySpy.mockRestore();
    expect(service.listVerificationJobs('run-c1b')).toEqual([]);

    const clean = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    expect(clean.created).toBe(true);
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(1);
  });

  it('binds C1b creation and allocation to C1a resolved stage checks including path-only additions without mutating admission policy', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    const policy = makeEffectivePolicy({ includePathRule: true });
    seedSharedRun(harness, fx, {
      reviewedIntegrationSha: fx.qaShaB,
      reviewedIntegrationTreeSha: fx.qaTreeB,
      integrationSha: fx.qaShaB,
      effectiveVerificationPolicy: policy,
    });
    const tenantId = harness.services.shared!.tenantId;
    const metadata = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    const scope = harness.store.getSharedScope(tenantId, 'scope')!;
    const runGitState = harness.store.getRunGitState(tenantId, 'run-c1b')!;
    const policySnapshotBefore = structuredClone(metadata.effectiveVerificationPolicy);

    // Sanity check: C1a resolves 3 checks (2 admission-pinned + 1 path-only 'synthetic.pending').
    const resolved = await resolveTrustedStageChecks(metadata, scope, {
      stage: 'qa',
      repositoryPath: fx.repo,
      runGitState,
      target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
      policyDigest: policy.policyDigest,
    });
    expect(resolved.optedIn).toBe(true);
    expect([...resolved.requiredChecks].sort()).toEqual([
      'synthetic.check',
      'synthetic.pending',
      'synthetic.qa.other',
    ]);

    const incomplete2CheckDigest = requiredChecksDigestFor(policy, 'qa', [
      'synthetic.check',
      'synthetic.qa.other',
    ]);
    const complete3CheckDigest = requiredChecksDigestFor(policy, 'qa', resolved.requiredChecks);

    // Incomplete 2-check digest fails closed!
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(
          fx,
          {
            stage: 'qa',
            checkId: 'synthetic.check',
            target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
            requiredChecksDigest: incomplete2CheckDigest,
          },
          policy,
        ),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(service.listVerificationJobs('run-c1b')).toEqual([]);

    // Path-only added check with complete 3-check digest succeeds!
    const pathAdded = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.pending',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
          requiredChecksDigest: complete3CheckDigest,
          transferKey: 'qa-b-pending',
        },
        policy,
      ),
    );
    expect(pathAdded.created).toBe(true);
    expect(pathAdded.job.requiredChecksDigest).toBe(complete3CheckDigest);

    // Pinned check with complete 3-check digest also succeeds and shares the same target.
    const pinnedCheck = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.check',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
          requiredChecksDigest: complete3CheckDigest,
          transferKey: 'qa-b-check',
        },
        policy,
      ),
    );
    expect(pinnedCheck.created).toBe(true);
    expect(service.getVerificationJob('run-c1b', pathAdded.job.jobId)?.state).toBe('pending');

    // Admission policy was NOT mutated.
    expect(harness.store.getSharedRun(tenantId, 'run-c1b')!.effectiveVerificationPolicy).toEqual(
      policySnapshotBefore,
    );
  });

  it('binds real treeSha, supports review stage, rejects wrong-tree without mutating valid leases, and blocks stale QA runGitState before allocation', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx);
    const tenantId = harness.services.shared!.tenantId;

    // 1. Valid work job leased; wrong treeSha with same commit/sourceDigest/producer MUST fail closed without fencing or superseding.
    const workJob = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    const leasedWork = await service.allocateVerificationJobGeneration(
      generationInput(harness, workJob.job, 'work-gen-1'),
    );
    expect(leasedWork.job.state).toBe('leased');

    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          target: candidateTarget(fx, { treeSha: fx.qaTreeA }),
          transferKey: 'wrong-tree-bundle',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(service.listVerificationJobs('run-c1b')).toHaveLength(1);
    const replayedWork = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    expect(replayedWork.created).toBe(false);
    expect(replayedWork.job.state).toBe('leased');
    expect(replayedWork.job.generations[0]?.state).toBe('active');

    // 2. Real review stage works against completed outcome + completed work assignment + pinned reviewedSha.
    seedSharedRun(harness, fx, {
      runId: 'run-review',
      taskId: 'task-review',
      includeCompletedOutcome: true,
      includeAttemptGit: true,
    });
    const reviewJob = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        runId: 'run-review',
        stage: 'review',
        target: candidateTarget(fx, { runId: 'run-review', taskId: 'task-review' }),
        transferKey: 'review-bundle',
      }),
    );
    expect(reviewJob.created).toBe(true);
    expect(reviewJob.job.stage).toBe('review');

    // Wrong treeSha on review fails closed.
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          runId: 'run-review',
          stage: 'review',
          target: candidateTarget(fx, {
            runId: 'run-review',
            taskId: 'task-review',
            treeSha: fx.tree2,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // 3. Moving ONLY runGitState.integrationSha while reviewedIntegrationSha still points to A blocks allocation for stale A.
    const qaA = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        stage: 'qa',
        checkId: 'synthetic.check',
        target: qaTarget(fx),
        transferKey: 'qa-a',
      }),
    );
    const runGit = harness.store.getRunGitState(tenantId, 'run-c1b')!;
    harness.store.upsertRunGitState({
      ...runGit,
      integrationSha: fx.qaShaC,
    });
    await expect(
      service.allocateVerificationJobGeneration(generationInput(harness, qaA.job, 'stale-qa-a')),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(service.getVerificationJob('run-c1b', qaA.job.jobId)?.state).toBe('pending');
  });

  it('derives distinct logical identities for distinct targets, policies, profiles, or inputs and preserves unrelated jobs', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx, { extraTaskIds: ['task-2'] });

    const baseKey = deriveVerificationJobIdentity(pendingJobInput(fx));
    const diffCommit = deriveVerificationJobIdentity(
      pendingJobInput(fx, { target: candidateTarget(fx, { commitSha: fx.commit2 }) }),
    );
    const diffTree = deriveVerificationJobIdentity(
      pendingJobInput(fx, { target: candidateTarget(fx, { treeSha: fx.tree2 }) }),
    );
    const diffSource = deriveVerificationJobIdentity(
      pendingJobInput(fx, { target: candidateTarget(fx, { sourceDigest: DIGEST_SOURCE_2 }) }),
    );
    const diffPolicy = deriveVerificationJobIdentity(
      pendingJobInput(fx, { policyDigest: DIGEST_POLICY_2 }),
    );
    const diffProfile = deriveVerificationJobIdentity(
      pendingJobInput(fx, { profileDigest: DIGEST_PROFILE_2 }),
    );
    const diffInputs = deriveVerificationJobIdentity(
      pendingJobInput(fx, { inputsDigest: DIGEST_INPUTS_2 }),
    );
    const qaKey1 = deriveVerificationJobIdentity(
      pendingJobInput(fx, { stage: 'qa', target: qaTarget(fx), transferKey: 'qa-bundle-1' }),
    );
    const qaKey2 = deriveVerificationJobIdentity(
      pendingJobInput(fx, {
        stage: 'qa',
        target: qaTarget(fx, { integratedCommitSha: fx.qaShaB }),
        transferKey: 'qa-bundle-2',
      }),
    );
    expect(
      new Set([
        baseKey.jobId,
        diffCommit.jobId,
        diffTree.jobId,
        diffSource.jobId,
        diffPolicy.jobId,
        diffProfile.jobId,
        diffInputs.jobId,
        qaKey1.jobId,
        qaKey2.jobId,
      ]).size,
    ).toBe(9);

    const workTask1 = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    const workTask2 = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        target: candidateTarget(fx, { taskId: 'task-2' }),
        transferKey: 'bundle-key-task-2',
      }),
    );
    const workCheck2 = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, { checkId: 'synthetic.pending', transferKey: 'bundle-key-check-2' }),
    );
    const qaCheck1 = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, { stage: 'qa', target: qaTarget(fx), transferKey: 'qa-bundle-1' }),
    );

    const altPolicy = makeEffectivePolicy({
      policyVersion: '2.0.0',
      profileDigest: DIGEST_PROFILE_2,
      inputsDigest: DIGEST_INPUTS_2,
    });
    seedSharedRun(harness, fx, {
      runId: 'run-alt-policy',
      taskId: 'task-alt-policy',
      effectiveVerificationPolicy: altPolicy,
    });
    const altJob = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          runId: 'run-alt-policy',
          target: candidateTarget(fx, { runId: 'run-alt-policy', taskId: 'task-alt-policy' }),
          profileDigest: DIGEST_PROFILE_2,
          inputsDigest: DIGEST_INPUTS_2,
        },
        altPolicy,
      ),
    );

    const persisted = [workTask1, workTask2, workCheck2, qaCheck1, altJob];
    expect(persisted.every((entry) => entry.created)).toBe(true);
    expect(new Set(persisted.map((entry) => entry.job.jobId)).size).toBe(persisted.length);
    expect(service.getVerificationJob('run-c1b', workTask1.job.jobId)).toEqual(workTask1.job);
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(4);
  });

  it('requires genuine opt-in and authoritative persisted pins and rejects legacy no-write, stale, conflicting, and oversized ID inputs', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    seedSharedRun(harness, fx);

    // 1. Non-opted-in legacy run rejects creation and writes NOTHING.
    seedSharedRun(harness, fx, {
      runId: 'run-legacy',
      taskId: 'task-legacy',
      effectiveVerificationPolicy: null,
    });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          runId: 'run-legacy',
          target: candidateTarget(fx, { runId: 'run-legacy', taskId: 'task-legacy' }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const legacyAfter = harness.store.getSharedRun(
      harness.services.shared!.tenantId,
      'run-legacy',
    )!;
    expect(legacyAfter.coordination?.verificationJobs).toBeUndefined();
    expect(service.listVerificationJobs('run-legacy')).toEqual([]);

    // 2. Stage/target mismatch rejected.
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { stage: 'qa', target: candidateTarget(fx) }),
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { stage: 'work', target: qaTarget(fx) }),
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // 3. Stale/unmatched policy, check, profile, input, producer, workAttempt, and QA pins rejected.
    await expect(
      service.ensurePendingVerificationJob(pendingJobInput(fx, { checkId: 'synthetic.unpinned' })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      service.ensurePendingVerificationJob(pendingJobInput(fx, { policyDigest: DIGEST_POLICY_2 })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(pendingJobInput(fx, { profileVersion: '2.0.0' })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { profileDigest: DIGEST_PROFILE_2 }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(pendingJobInput(fx, { inputsDigest: DIGEST_INPUTS_2 })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { requiredChecksDigest: DIGEST_REQUIRED_2 }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { target: candidateTarget(fx, { workAttempt: 20 }) }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          target: candidateTarget(fx, { originalProducerMemberId: 'spoofed' }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { stage: 'qa', target: qaTarget(fx, { qaAttempt: 11 }) }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          stage: 'qa',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaB }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          stage: 'qa',
          target: qaTarget(fx, { integratedTreeSha: fx.qaTreeB }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(service.listVerificationJobs('run-c1b')).toEqual([]);

    // 4. Conflicting transferKey for existing logical identity rejected without mutation.
    const created = await service.ensurePendingVerificationJob(pendingJobInput(fx));
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, { transferKey: 'different-bundle' }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(service.getVerificationJob('run-c1b', created.job.jobId)).toEqual(created.job);

    // 5. ID bounds match $defs.Id (128 max) while transferKey permits 256.
    await expect(
      service.ensurePendingVerificationJob(pendingJobInput(fx, { scopeId: 's'.repeat(129) })),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      service.allocateVerificationJobGeneration({
        ...generationInput(harness, created.job, 'id-bound'),
        leaseId: 'l'.repeat(129),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const longTransfer = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        checkId: 'synthetic.pending',
        transferKey: 'k'.repeat(256),
      }),
    );
    expect(longTransfer.created).toBe(true);
    expect(longTransfer.job.transferKey).toHaveLength(256);

    // 6. A5 evidence_only task stays disabled.
    seedSharedRun(harness, fx, {
      runId: 'run-evidence-only',
      taskId: 'task-evidence-only',
      deliveryMode: 'evidence_only',
    });
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          runId: 'run-evidence-only',
          target: candidateTarget(fx, { runId: 'run-evidence-only', taskId: 'task-evidence-only' }),
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('invalidates all jobs bound to a superseded QA integration, fences active generations, preserves suspect generations, and leaves unrelated work untouched', async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    const policy = makeEffectivePolicy({ includePathRule: true });
    seedSharedRun(harness, fx, {
      reviewedIntegrationSha: fx.qaShaA,
      reviewedIntegrationTreeSha: fx.qaTreeA,
      integrationSha: fx.qaShaA,
      effectiveVerificationPolicy: policy,
    });
    const tenantId = harness.services.shared!.tenantId;

    // Seed unrelated work job + two QA jobs bound to obsolete integration A.
    const unrelatedWork = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {}, policy),
    );
    const qaACheck = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.check',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaA, integratedTreeSha: fx.qaTreeA }),
          transferKey: 'qa-a-check',
        },
        policy,
      ),
    );
    const qaAOther = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.qa.other',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaA, integratedTreeSha: fx.qaTreeA }),
          transferKey: 'qa-a-other',
        },
        policy,
      ),
    );

    // Lease both QA jobs for A; mark synthetic.check's generation as suspect (preserving suspect until operator recovery).
    await service.allocateVerificationJobGeneration(
      generationInput(harness, qaACheck.job, 'qa-a-suspect'),
    );
    await service.allocateVerificationJobGeneration(
      generationInput(harness, qaAOther.job, 'qa-a-active'),
    );
    const runSuspect = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    const suspectJob = runSuspect.coordination!.verificationJobs!.find(
      (entry) => entry.jobId === qaACheck.job.jobId,
    )!;
    suspectJob.state = 'suspect';
    suspectJob.generations[0]!.state = 'suspect';
    harness.store.putSharedRun(runSuspect);

    // Advance authoritative QA integration to B (which also adds guarded.ts -> 3-check digest).
    const runToB = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    runToB.reviewedIntegrationSha = fx.qaShaB;
    runToB.reviewedIntegrationTreeSha = fx.qaTreeB;
    harness.store.putSharedRun(runToB);
    const runGitB = harness.store.getRunGitState(tenantId, 'run-c1b')!;
    harness.store.upsertRunGitState({ ...runGitB, integrationSha: fx.qaShaB });

    const digestB = requiredChecksDigestFor(policy, 'qa', [
      'synthetic.check',
      'synthetic.qa.other',
      'synthetic.pending',
    ]);
    const qaBCheck = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.check',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
          requiredChecksDigest: digestB,
          transferKey: 'qa-b-check',
        },
        policy,
      ),
    );
    expect(qaBCheck.created).toBe(true);

    // Both old QA jobs for A are superseded with incremented eligibilityGeneration.
    const qaACheckAfter = service.getVerificationJob('run-c1b', qaACheck.job.jobId)!;
    expect(qaACheckAfter.state).toBe('superseded');
    expect(qaACheckAfter.eligibilityGeneration).toBe(2);
    // CRITICAL: suspect generation MUST stay 'suspect' (no automatic suspect -> fenced!).
    expect(qaACheckAfter.generations[0]!.state).toBe('suspect');

    const qaAOtherAfter = service.getVerificationJob('run-c1b', qaAOther.job.jobId)!;
    expect(qaAOtherAfter.state).toBe('superseded');
    expect(qaAOtherAfter.eligibilityGeneration).toBe(2);
    // Active generation on the obsolete integration sibling MUST be fenced.
    expect(qaAOtherAfter.generations[0]!.state).toBe('fenced');

    // Old eligibility rejected.
    await expect(
      service.allocateVerificationJobGeneration(generationInput(harness, qaACheck.job, 'stale-a1')),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
    await expect(
      service.allocateVerificationJobGeneration(generationInput(harness, qaAOther.job, 'stale-a2')),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });

    // Unrelated work job stays untouched.
    expect(service.getVerificationJob('run-c1b', unrelatedWork.job.jobId)).toEqual(
      unrelatedWork.job,
    );

    // Ensuring another check on the SAME current target B does NOT supersede B's first check.
    const qaBOther = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.qa.other',
          target: qaTarget(fx, { integratedCommitSha: fx.qaShaB, integratedTreeSha: fx.qaTreeB }),
          requiredChecksDigest: digestB,
          transferKey: 'qa-b-other',
        },
        policy,
      ),
    );
    expect(qaBOther.created).toBe(true);
    expect(service.getVerificationJob('run-c1b', qaBCheck.job.jobId)?.state).toBe('pending');
    expect(service.getVerificationJob('run-c1b', qaBCheck.job.jobId)?.eligibilityGeneration).toBe(
      1,
    );
  });

  it(`rejects competing unpinned pre-publication work targets and never lets superseded work replays or delayed sibling checks fence current work`, async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    const tenantId = harness.services.shared!.tenantId;

    // Seed normal pre-publication work shape: NO fixture-only workAssignment.sourceDigest,
    // and taskAttemptGit.reviewedSha is null.
    seedSharedRun(harness, fx, {
      includeWorkAssignment: false,
      includeAttemptGit: false,
    });
    const runInit = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    runInit.coordination!.assignments.push(
      makeWorkAssignment(harness, 'run-c1b', 'task-1', 0, undefined, 'active'),
    );
    harness.store.putSharedRun(runInit);
    harness.store.upsertTaskAttemptGit({
      crewRunId: 'run-c1b',
      tenantId,
      taskId: 'task-1',
      attempt: 0,
      baseSha: fx.baseSha,
      reviewedSha: null,
      integratedSha: null,
      rescueRef: null,
      updatedAt: harness.clock.now().toISOString(),
    });

    const targetA = candidateTarget(fx, {
      commitSha: fx.commit1,
      treeSha: fx.tree1,
      sourceDigest: fx.sourceDigest1,
    });
    const targetB = candidateTarget(fx, {
      commitSha: fx.commit2,
      treeSha: fx.tree2,
      sourceDigest: fx.sourceDigest2,
    });

    // 1. Ensure and lease commit A on normal pre-publication work shape.
    const jobA = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        stage: 'work',
        checkId: 'synthetic.check',
        target: targetA,
        transferKey: 'work-a-check',
      }),
    );
    expect(jobA.created).toBe(true);
    const leasedA = await service.allocateVerificationJobGeneration(
      generationInput(harness, jobA.job, 'lease-a'),
    );
    expect(leasedA.job.state).toBe('leased');

    // 2. Competing commit B on the SAME attempt with NO independent pin distinguishing B from A
    //    MUST fail closed without superseding or fencing A.
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          stage: 'work',
          checkId: 'synthetic.check',
          target: targetB,
          transferKey: 'work-b-check',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const jobAAfterCompete = service.getVerificationJob('run-c1b', jobA.job.jobId)!;
    expect(jobAAfterCompete.state).toBe('leased');
    expect(jobAAfterCompete.eligibilityGeneration).toBe(1);
    expect(jobAAfterCompete.generations[0]?.state).toBe('active');
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(1);

    // 3. When B IS authoritatively pinned (attemptGit.reviewedSha = commit2), B cleanly supersedes A.
    const attemptGit = harness.store.getTaskAttemptGit(tenantId, 'run-c1b', 'task-1', 0)!;
    harness.store.upsertTaskAttemptGit({ ...attemptGit, reviewedSha: fx.commit2 });
    const jobB = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        stage: 'work',
        checkId: 'synthetic.check',
        target: targetB,
        transferKey: 'work-b-check',
      }),
    );
    expect(jobB.created).toBe(true);
    const jobASuperseded = service.getVerificationJob('run-c1b', jobA.job.jobId)!;
    expect(jobASuperseded.state).toBe('superseded');
    expect(jobASuperseded.eligibilityGeneration).toBe(2);
    expect(jobASuperseded.generations[0]?.state).toBe('fenced');

    const leasedB = await service.allocateVerificationJobGeneration(
      generationInput(harness, jobB.job, 'lease-b'),
    );
    expect(leasedB.job.state).toBe('leased');

    // 4. Even in the pre-publication shape (reviewedSha cleared / no work sourceDigest pin),
    //    replaying identical obsolete A returns the superseded record without disturbing B,
    //    and a delayed sibling check for obsolete A fails closed without creating a pending job or fencing B.
    harness.store.upsertTaskAttemptGit({ ...attemptGit, reviewedSha: null });

    const replayA = await service.ensurePendingVerificationJob(
      pendingJobInput(fx, {
        stage: 'work',
        checkId: 'synthetic.check',
        target: targetA,
        transferKey: 'work-a-check',
      }),
    );
    expect(replayA.created).toBe(false);
    expect(replayA.job.state).toBe('superseded');

    const jobBAfterReplay = service.getVerificationJob('run-c1b', jobB.job.jobId)!;
    expect(jobBAfterReplay.state).toBe('leased');
    expect(jobBAfterReplay.eligibilityGeneration).toBe(1);
    expect(jobBAfterReplay.generations[0]?.state).toBe('active');

    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(fx, {
          stage: 'work',
          checkId: 'synthetic.pending',
          target: targetA,
          transferKey: 'work-a-late-sibling',
        }),
      ),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });

    const jobBAfterLateSibling = service.getVerificationJob('run-c1b', jobB.job.jobId)!;
    expect(jobBAfterLateSibling.state).toBe('leased');
    expect(jobBAfterLateSibling.eligibilityGeneration).toBe(1);
    expect(jobBAfterLateSibling.generations[0]?.state).toBe('active');
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(2);
  });

  it(`rejects stale in-flight verification job creation and allocation when pinned stage checks grow without changing target or policyDigest`, async () => {
    const { harness, fx, service } = await openHarnessWithRepo(kind);
    const tenantId = harness.services.shared!.tenantId;
    const policy = makeEffectivePolicy({ includePathRule: true });
    seedSharedRun(harness, fx, {
      reviewedIntegrationSha: fx.qaShaA,
      reviewedIntegrationTreeSha: fx.qaTreeA,
      integrationSha: fx.qaShaA,
      effectiveVerificationPolicy: policy,
    });

    // Seed initial 2-check QA pin explicitly.
    const initialRun = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    harness.store.putSharedRun({
      ...initialRun,
      qaChecks: ['synthetic.check', 'synthetic.qa.other'],
    });
    const policyDigestBefore = initialRun.effectiveVerificationPolicy!.policyDigest;
    const twoCheckDigest = requiredChecksDigestFor(policy, 'qa', [
      'synthetic.check',
      'synthetic.qa.other',
    ]);

    // Pre-create synthetic.check on QA target A with the 2-check snapshot.
    const qaCheck = await service.ensurePendingVerificationJob(
      pendingJobInput(
        fx,
        {
          stage: 'qa',
          checkId: 'synthetic.check',
          target: qaTarget(fx),
          requiredChecksDigest: twoCheckDigest,
          transferKey: 'qa-a-check',
        },
        policy,
      ),
    );
    expect(qaCheck.created).toBe(true);

    // Deterministically simulate in-flight qaChecks growth (e.g. unionQaChecks)
    // after metadata snapshot read and before transaction commit, keeping target & policyDigest unchanged.
    const growQaChecksOnce = () => {
      const orig = harness.store.getRunGitState.bind(harness.store);
      return vi.spyOn(harness.store, 'getRunGitState').mockImplementationOnce((t, r) => {
        const live = harness.store.getSharedRun(tenantId, 'run-c1b')!;
        harness.store.putSharedRun({
          ...live,
          qaChecks: ['synthetic.check', 'synthetic.qa.other', 'synthetic.pending'],
        });
        return orig(t, r);
      });
    };

    // 1. Stale in-flight allocation for synthetic.check MUST fail closed with zero lease written.
    const allocSpy = growQaChecksOnce();
    await expect(
      service.allocateVerificationJobGeneration(
        generationInput(harness, qaCheck.job, 'stale-alloc'),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    allocSpy.mockRestore();

    const qaCheckAfter = service.getVerificationJob('run-c1b', qaCheck.job.jobId)!;
    expect(qaCheckAfter.state).toBe('pending');
    expect(qaCheckAfter.latestGeneration).toBe(0);
    expect(qaCheckAfter.generations).toEqual([]);

    // Confirm policyDigest and target are unchanged.
    expect(
      harness.store.getSharedRun(tenantId, 'run-c1b')!.effectiveVerificationPolicy!.policyDigest,
    ).toBe(policyDigestBefore);

    // Reset qaChecks to 2 checks, then trigger growth in-flight during creation of synthetic.qa.other.
    const resetRun = harness.store.getSharedRun(tenantId, 'run-c1b')!;
    harness.store.putSharedRun({
      ...resetRun,
      qaChecks: ['synthetic.check', 'synthetic.qa.other'],
    });
    const createSpy = growQaChecksOnce();
    await expect(
      service.ensurePendingVerificationJob(
        pendingJobInput(
          fx,
          {
            stage: 'qa',
            checkId: 'synthetic.qa.other',
            target: qaTarget(fx),
            requiredChecksDigest: twoCheckDigest,
            transferKey: 'qa-a-other-stale',
          },
          policy,
        ),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    createSpy.mockRestore();

    // No stale pending job was created for synthetic.qa.other.
    expect(service.listVerificationJobs('run-c1b')).toHaveLength(1);
    expect(service.listVerificationJobs('run-c1b')[0]!.jobId).toBe(qaCheck.job.jobId);
  });
});

it('persists exact pending and leased verification job metadata across actual SQLite close and reopen', async () => {
  const { harness, fx, service } = await openHarnessWithRepo('sqlite');
  seedSharedRun(harness, fx);

  const pendingJob = await service.ensurePendingVerificationJob(
    pendingJobInput(fx, { checkId: 'synthetic.pending', transferKey: 'pending-bundle' }),
  );
  const leasedSeed = await service.ensurePendingVerificationJob(pendingJobInput(fx));
  const allocated = await service.allocateVerificationJobGeneration(
    generationInput(harness, leasedSeed.job, 'restart-host'),
  );
  const dbPath = harness.dbPath;
  const config = harness.services.config;
  const clock = harness.clock;

  // Actually close the original SQLite connection before reopening the database file.
  harness.store.close();

  const reopened = new SqliteStore(dbPath);
  const restartedServices = buildServices(config, reopened, clock, new FakeSpawner());
  try {
    const restarted = restartedServices.shared as unknown as C1bSharedService;

    const reloadedPending = restarted.getVerificationJob('run-c1b', pendingJob.job.jobId);
    expect(reloadedPending).toEqual(pendingJob.job);
    expect(reloadedPending?.state).toBe('pending');
    expect(reloadedPending?.latestGeneration).toBe(0);
    expect(reloadedPending?.generations).toEqual([]);

    const reloadedLeased = restarted.getVerificationJob('run-c1b', leasedSeed.job.jobId);
    expect(reloadedLeased).toEqual(allocated.job);
    expect(reloadedLeased?.state).toBe('leased');
    expect(reloadedLeased?.latestGeneration).toBe(1);
    expect(reloadedLeased?.generations).toHaveLength(1);
    expect(reloadedLeased?.generations[0]).toEqual(allocated.generation);

    // Duplicate creation after restart returns exact existing records without duplication.
    const dupPending = await restarted.ensurePendingVerificationJob(
      pendingJobInput(fx, { checkId: 'synthetic.pending', transferKey: 'pending-bundle' }),
    );
    const dupLeased = await restarted.ensurePendingVerificationJob(pendingJobInput(fx));
    expect(dupPending.created).toBe(false);
    expect(dupPending.job).toEqual(pendingJob.job);
    expect(dupLeased.created).toBe(false);
    expect(dupLeased.job).toEqual(allocated.job);
    expect(restarted.listVerificationJobs('run-c1b')).toHaveLength(2);
    expect(reopened.listTasks('run-c1b')).toHaveLength(1);
    expect(reopened.listTasks('run-c1b')[0]!.attempt).toBe(0);
  } finally {
    reopened.close();
  }
});

// ─── C2: Authenticated check receipt acceptance, coordinate pinning & atomic close ───

interface C2VerifierKeyPair {
  keyId: string;
  publicKeyPem: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}

function makeVerifierKeyPair(keyId = 'verifier-key-1'): C2VerifierKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function makeC2ReprobeReceipt(
  nowMs: number,
  job: SharedVerificationJobRecord,
  overrides: Record<string, unknown> = {},
) {
  const core = {
    probeDigest: sha256('reprobe-c2-' + job.jobId),
    probedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + 120_000).toISOString(),
    profileDigest: job.profileDigest,
    inputsDigest: job.inputsDigest,
    status: 'ready' as const,
    outcome: 'pass' as const,
    reason: 'verified_pass' as const,
    trusted: true,
    ...overrides,
  };
  const receiptDigest = sha256(
    canonicalCrewPayload({
      probeDigest: core.probeDigest,
      probedAt: core.probedAt,
      expiresAt: core.expiresAt,
      profileDigest: core.profileDigest,
      inputsDigest: core.inputsDigest,
      status: core.status,
      outcome: core.outcome,
      reason: core.reason,
      trusted: core.trusted,
    }),
  );
  return { ...core, receiptDigest };
}

function makeSignedC2Report(params: {
  keyPair: C2VerifierKeyPair;
  job: SharedVerificationJobRecord;
  generation: SharedVerificationJobGeneration;
  sessionId: string;
  sessionGeneration: number;
  leaseToken: string;
  claimNonce: string;
  nowMs: number;
  issuedAt?: string;
  requestId?: string;
  correlationId?: string;
  resultOverrides?: Record<string, unknown>;
  reprobeOverrides?: Record<string, unknown>;
  attestationOverrides?: Record<string, unknown>;
  evidence?: Array<{ kind: string; digests: Record<string, string> }>;
  inputBundleDigest?: string;
  executorRef?: string;
  sandboxBoundaryId?: string;
  signWithKey?: ReturnType<typeof generateKeyPairSync>['privateKey'];
}) {
  const evidence = params.evidence ?? [
    { kind: 'synthetic_output', digests: { log: sha256('synthetic-log-' + params.job.jobId) } },
  ];
  const evidenceBundleDigest = sha256(canonicalCrewPayload(evidence));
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
    outcome: 'pass' as const,
    reason: 'verified_pass' as const,
    ...params.resultOverrides,
  } as VerificationCheckResult;
  const reprobe = makeC2ReprobeReceipt(params.nowMs, params.job, params.reprobeOverrides);
  const issuedAt = params.issuedAt ?? new Date(params.nowMs).toISOString();
  const executorRef = params.executorRef ?? 'synthetic-executor:v1';
  const sandboxBoundaryId = params.sandboxBoundaryId ?? 'sandbox-boundary-1';
  const inputBundleDigest = params.inputBundleDigest ?? sha256('bundle-' + params.job.jobId);
  const attestationPayload = {
    jobId: params.job.jobId,
    generation: params.generation.generation,
    leaseId: params.generation.leaseId,
    nonce: params.claimNonce,
    stage: result.stage,
    target: result.target,
    checkId: result.checkId,
    profileVersion: result.profileVersion,
    profileDigest: result.profileDigest,
    policyDigest: result.policyDigest,
    inputsDigest: params.job.inputsDigest,
    inputDigest: result.inputDigest,
    requiredChecksDigest: result.requiredChecksDigest,
    inputBundleDigest,
    reprobeReceiptDigest: reprobe.receiptDigest,
    reprobeProbeDigest: reprobe.probeDigest,
    reprobeProbedAt: reprobe.probedAt,
    reprobeExpiresAt: reprobe.expiresAt,
    reprobeStatus: reprobe.status,
    reprobeOutcome: reprobe.outcome,
    reprobeReason: reprobe.reason,
    reprobeTrusted: reprobe.trusted,
    executorRef,
    sandboxBoundaryId,
    environmentId: params.generation.environmentId,
    resultOutcome: result.outcome,
    resultReason: result.reason,
    resultEvidenceDigest: result.evidenceDigest,
    evidenceBundleDigest,
    issuedAt,
  };
  const canonicalPayload = canonicalCrewPayload(attestationPayload);
  const attestationDigest = sha256(canonicalPayload);
  const signature = ed25519Sign(
    null,
    Buffer.from(canonicalPayload),
    params.signWithKey ?? params.keyPair.privateKey,
  ).toString('base64');

  return {
    contractVersion: '1.0',
    correlationId: params.correlationId ?? 'corr-c2',
    requestId: params.requestId ?? 'req-c2-report',
    runId: params.job.runId,
    sessionId: params.sessionId,
    generation: params.generation.generation,
    sessionGeneration: params.sessionGeneration,
    processInstanceId: params.generation.processInstanceId,
    jobId: params.job.jobId,
    leaseId: params.generation.leaseId,
    token: params.leaseToken,
    result,
    reprobe,
    attestation: {
      keyId: params.keyPair.keyId,
      algorithm: 'ed25519',
      nonce: params.claimNonce,
      issuedAt,
      executorRef,
      sandboxBoundaryId,
      environmentId: params.generation.environmentId,
      inputBundleDigest,
      reprobeReceiptDigest: reprobe.receiptDigest,
      evidenceBundleDigest,
      attestationDigest,
      signature,
      ...params.attestationOverrides,
    },
    evidence,
  };
}

function makeVerificationGrant(
  overrides: Partial<SharedVerificationGrant> = {},
): SharedVerificationGrant {
  return {
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: ['synthetic.check', 'synthetic.pending', 'synthetic.qa.other'],
    profileDigests: [DIGEST_PROFILE_1, DIGEST_PROFILE_2],
    allowBundleRead: true,
    allowBundleUpload: true,
    ...overrides,
  };
}

async function openC2Harness(
  kind: 'memory' | 'sqlite',
  options: {
    verifierKeys?: Array<{
      keyId: string;
      publicKey: string;
      tenantId: string;
      scopeId: string;
      poolId: string;
      hostId: string;
      allowedProfileDigests: string[];
      allowedSandboxBoundaryIds: string[];
      expiresAt: string;
      revokedAt: string | null;
    }>;
    credentialOverrides?: Partial<SharedCredential>;
    includeGrant?: boolean;
    protocolCapabilities?: string[];
    approvedProfileManifests?: ApprovedProfileManifest[];
    qaAndReviewerGrant?: SharedVerificationGrant;
    extraCredentials?: SharedCredential[];
  } = {},
) {
  const fx = await createSyntheticFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c2-')));
  tempDirs.push(root);
  const dbPath = join(root, 'c2.db');
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(dbPath);
  const clock = new FakeClock();
  const tenantId = 'shared:c2-collab';
  const verifierKey = makeVerifierKeyPair('verifier-key-1');
  const otherKey = makeVerifierKeyPair('verifier-key-other');
  const operatorToken = 'op-token-c2';
  const workerToken = 'worker-token-c2';
  const reviewerToken = 'reviewer-token-c2';
  const qaToken = 'qa-token-c2';
  const noGrantToken = 'nogrant-token-c2';
  const wrongScopeToken = 'wrongscope-token-c2';
  const defaultManifestCheck = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
  const defaultManifestPending = makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' });
  const defaultManifestQaOther = makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' });
  const defaultManifests = options.approvedProfileManifests ?? [
    defaultManifestCheck,
    defaultManifestPending,
    defaultManifestQaOther,
  ];
  const defaultProfileDigests = [
    ...new Set([
      DIGEST_PROFILE_1,
      DIGEST_PROFILE_2,
      ...defaultManifests.map((m) => m.profileDigest),
    ]),
  ];
  const defaultPolicy = deriveEffectiveVerificationPolicy(
    {
      policyVersion: '1.0.0',
      checks: {
        'synthetic.check': {
          profileVersion: defaultManifestCheck.profileVersion,
          profileDigest: defaultManifestCheck.profileDigest,
          inputsDigest: defaultManifestCheck.inputsDigest,
        },
        'synthetic.pending': {
          profileVersion: defaultManifestPending.profileVersion,
          profileDigest: defaultManifestPending.profileDigest,
          inputsDigest: defaultManifestPending.inputsDigest,
        },
        'synthetic.qa.other': {
          profileVersion: defaultManifestQaOther.profileVersion,
          profileDigest: defaultManifestQaOther.profileDigest,
          inputsDigest: defaultManifestQaOther.inputsDigest,
        },
      },
      rules: [
        {
          id: 'base-work',
          match: { labels: ['synthetic'], roles: ['dev'] },
          requireChecks: ['synthetic.check', 'synthetic.pending'],
        },
        {
          id: 'base-review',
          match: { labels: ['synthetic'], roles: ['reviewer'] },
          requireChecks: ['synthetic.check'],
        },
        {
          id: 'base-qa',
          match: { labels: ['synthetic'], roles: ['qa'] },
          requireChecks: ['synthetic.check', 'synthetic.qa.other'],
        },
      ],
    },
    { issueLabels: ['synthetic'] },
  );

  const baseRepo = { installationId: '10', repositoryId: REPOSITORY_ID };
  const wsA = { id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const };
  const wsB = { id: 'ws-b', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const };
  const wsQa = { id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const };

  const credentials: SharedCredential[] = [
    {
      id: 'cred-op',
      audience: 'shared-v1',
      tokenHash: sha256(operatorToken),
      userId: 'user-op',
      poolId: null,
      scopeIds: ['scope'],
      permissions: ['operator', 'audit'],
      repositories: [baseRepo],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [wsA],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-worker',
      audience: 'shared-v1',
      tokenHash: sha256(workerToken),
      userId: 'user-worker',
      poolId: 'pool-a',
      scopeIds: ['scope'],
      permissions: ['contribute', 'plan'],
      repositories: [baseRepo],
      roles: ['planner', 'worker'],
      capabilities: ['typescript'],
      workspaces: [wsA],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      ...(options.credentialOverrides?.verificationGrant !== undefined
        ? {}
        : { verificationGrant: makeVerificationGrant({ profileDigests: defaultProfileDigests }) }),
      ...options.credentialOverrides,
    } as SharedCredential,
    {
      id: 'cred-reviewer',
      audience: 'shared-v1',
      tokenHash: sha256(reviewerToken),
      userId: 'user-reviewer',
      poolId: 'pool-b',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['reviewer'],
      capabilities: ['typescript'],
      workspaces: [wsB],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant:
        options.qaAndReviewerGrant ??
        makeVerificationGrant({ profileDigests: defaultProfileDigests }),
    } as SharedCredential,
    {
      id: 'cred-qa',
      audience: 'shared-v1',
      tokenHash: sha256(qaToken),
      userId: 'user-qa',
      poolId: 'pool-qa',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [wsQa],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant:
        options.qaAndReviewerGrant ??
        makeVerificationGrant({ profileDigests: defaultProfileDigests }),
    } as SharedCredential,
    {
      id: 'cred-nogrant',
      audience: 'shared-v1',
      tokenHash: sha256(noGrantToken),
      userId: 'user-nogrant',
      poolId: 'pool-nogrant',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaces: [{ id: 'ws-ng', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-wrongscope',
      audience: 'shared-v1',
      tokenHash: sha256(wrongScopeToken),
      userId: 'user-wrong',
      poolId: 'pool-wrong',
      scopeIds: ['other-scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaces: [{ id: 'ws-w', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    ...(options.extraCredentials ?? []),
  ];

  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${fx.repo}`;

  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared: {
      collaborationId: 'c2-collab',
      keyId: 'c2-replay-key',
      artifactOrigins: ['https://example.invalid'],
      replayKey: Buffer.alloc(32, 9),
      credentials,
      verifierKeys: options.verifierKeys ?? [
        {
          keyId: verifierKey.keyId,
          publicKey: verifierKey.publicKeyPem,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: defaultProfileDigests,
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          keyId: 'verifier-key-qa',
          publicKey: otherKey.publicKeyPem,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-qa',
          hostId: 'host-qa',
          allowedProfileDigests: defaultProfileDigests,
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      approvedProfileManifests: defaultManifests,
      async verifyRepository(identity: {
        installationId: string;
        repositoryId: string;
        owner: string;
        repository: string;
      }) {
        return identity;
      },
    },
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
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  await services.shared?.webhooks.stop();

  const mcpClients: Array<{ client: McpClient; server: ReturnType<typeof createMcpServer> }> = [];
  async function mcpFor(bearer: string) {
    const server = createMcpServer(services, {
      tenantId: 'default',
      actorId: null,
      sharedBearer: bearer,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new McpClient({ name: 'c2-test', version: '1.0' });
    await client.connect(ct);
    mcpClients.push({ client, server });
    return client;
  }

  async function callHttp(path: string, bearer: string, body: unknown) {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + bearer,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function callMcp(client: McpClient, name: string, args: Record<string, unknown>) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}';
    return { isError: Boolean(res.isError), body: JSON.parse(text) as Record<string, unknown> };
  }

  // Provision scope, grant, and session.
  const scopeChecksFrom = (manifests: readonly ApprovedProfileManifest[]) => {
    const checks: Record<
      string,
      {
        profileVersion: string;
        profileDigest: string;
        inputsDigest: string;
        requiredCapabilities: string[];
      }
    > = {};
    for (const m of manifests) {
      if (Object.hasOwn(checks, m.checkId)) continue;
      checks[m.checkId] = {
        profileVersion: m.profileVersion,
        profileDigest: m.profileDigest,
        inputsDigest: m.inputsDigest,
        requiredCapabilities: [...m.requiredCapabilities],
      };
    }
    return checks;
  };
  const scopePut = await callHttp('/v1/shared/scopes/put', operatorToken, {
    ...scopeInput('c2-scope'),
    allowedPoolIds: ['pool-a', 'pool-b', 'pool-qa', 'pool-nogrant'],
    plannerPoolIds: ['pool-a'],
    requiredChecks: ['synthetic.check'],
    qaStage: 'required',
    ...(options.includeGrant !== false &&
    (options.protocolCapabilities === undefined ||
      options.protocolCapabilities.includes('verification-jobs-v1'))
      ? {
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks: scopeChecksFrom(defaultManifests),
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        }
      : {}),
  });
  expect(scopePut.status).toBe(200);

  if (options.includeGrant !== false) {
    const gp = await callHttp('/v1/shared/grants/put', workerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-c2',
      requestId: 'c2-grant-a',
      scopeId: 'scope',
      poolId: 'pool-a',
      expectedRevision: 0,
      roles: ['planner', 'worker'],
      capabilities: ['typescript'],
      workspaces: [wsA],
      maxConcurrent: 4,
      enabled: true,
      verificationGrant: makeVerificationGrant({ profileDigests: defaultProfileDigests }),
    });
    expect(gp.status).toBe(200);
  }

  let offerSeq = 0;
  const makeReadinessOffers = (
    nowMs = clock.now().getTime(),
    manifests?: readonly ApprovedProfileManifest[],
  ) => {
    const source =
      manifests ??
      (config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
        .approvedProfileManifests ??
      defaultManifests;
    const seen = new Set<string>();
    const offers: Array<Record<string, unknown>> = [];
    for (const m of source) {
      if (seen.has(m.checkId)) continue;
      seen.add(m.checkId);
      offers.push({
        scopeId: 'scope',
        checkId: m.checkId,
        profileVersion: m.profileVersion,
        profileDigest: m.profileDigest,
        inputsDigest: m.inputsDigest,
        requiredCapabilities: [...m.requiredCapabilities],
        probeDigest: sha256('c2-offer-' + m.checkId + '-' + nowMs + '-' + ++offerSeq),
        probedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 120_000).toISOString(),
      });
    }
    return offers;
  };
  const derivedEnvForJob = (
    job: { checkId: string; profileVersion: string; profileDigest: string; inputsDigest: string },
    poolId = 'pool-a',
    hostId = 'host-a',
  ) => {
    const manifests =
      (config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
        .approvedProfileManifests ?? defaultManifests;
    const manifest = manifests.find(
      (m) =>
        m.checkId === job.checkId &&
        m.profileVersion === job.profileVersion &&
        m.profileDigest === job.profileDigest &&
        m.inputsDigest === job.inputsDigest,
    );
    if (!manifest) throw new Error('missing manifest for ' + job.checkId);
    return sha256(
      canonicalCrewPayload({
        hostId,
        poolId,
        sandboxBoundaryId: manifest.isolation.sandboxBoundary,
        executorRef: manifest.executorRef,
        profileDigest: job.profileDigest,
        inputsDigest: job.inputsDigest,
      }),
    );
  };
  const hasVerifCap =
    options.protocolCapabilities === undefined ||
    options.protocolCapabilities.includes('verification-jobs-v1');

  let workerSession = { sessionId: '', generation: 0 };
  if (options.includeGrant !== false) {
    const reg = await callHttp('/v1/shared/hosts/register', workerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-c2',
      requestId: 'c2-reg-a',
      scopeId: 'scope',
      hostId: 'host-a',
      agentId: 'agent-a',
      bootId: 'boot-a',
      roles: ['planner', 'worker'],
      capabilities: ['typescript'],
      workspaceIds: ['ws-a'],
      maxConcurrent: 4,
      runnerType: 'cli',
      provider: 'fake',
      ...(options.protocolCapabilities !== undefined
        ? { protocolCapabilities: options.protocolCapabilities }
        : { protocolCapabilities: ['verification-jobs-v1'] }),
      ...(hasVerifCap ? { readiness: makeReadinessOffers() } : {}),
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    workerSession = reg.body as { sessionId: string; generation: number };
  }

  const closeApp = async () => {
    for (const pair of mcpClients) {
      await pair.client.close();
      await pair.server.close();
    }
    await app.close();
  };

  const close = async () => {
    await closeApp();
    store.close();
  };

  return {
    fx,
    dbPath,
    store,
    clock,
    config,
    services,
    shared: services.shared! as unknown as C1bSharedService,
    tenantId,
    defaultManifestCheck,
    defaultManifestPending,
    defaultManifestQaOther,
    defaultManifests,
    defaultPolicy,
    verifierKey,
    otherKey,
    operatorToken,
    workerToken,
    reviewerToken,
    qaToken,
    noGrantToken,
    wrongScopeToken,
    workerSession,
    makeReadinessOffers,
    derivedEnvForJob,
    baseUrl,
    mcpFor,
    callHttp,
    callMcp,
    closeApp,
    close,
  };
}

function seedC2Run(
  ctx: Awaited<ReturnType<typeof openC2Harness>>,
  options: SeedSharedRunOptions = {},
) {
  seedSharedRun(
    {
      store: ctx.store,
      clock: ctx.clock,
      services: ctx.services,
    } as unknown as SharedHarness,
    ctx.fx,
    { effectiveVerificationPolicy: ctx.defaultPolicy, ...options },
  );
}

describe.each(['memory', 'sqlite'] as const)(
  '%s C2 authenticated receipt acceptance, coordinate pinning, and replay',
  (kind) => {
    it('atomically closes a leased verification job on valid Ed25519 receipt with HTTP/MCP parity, idempotent replay, zero auto-verdict, and SQLite durability', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            },
            ctx.defaultPolicy,
          ),
        );
        seedC2BundleRecord(ctx, created.job, sha256('bundle-' + created.job.jobId));
        const leaseToken = 'L'.repeat(43);
        const claimNonce = 'N'.repeat(43);
        const alloc = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          leaseId: 'lease-c2-1',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          processInstanceId: 'proc-c2-1',
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: ctx.derivedEnvForJob(created.job),
          attemptFingerprint: sha256('fp-c2-1'),
        });

        const payload = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          requestId: 'req-c2-ok-http',
        });

        const res = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, payload);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({
          jobId: created.job.jobId,
          runId: 'run-c1b',
          generation: 1,
          state: 'passed',
          generationState: 'passed',
          outcome: 'pass',
          reason: 'verified_pass',
          replayed: false,
        });
        expect(res.body.acceptedReportDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(res.body.acceptedEvidenceRef).toContain(created.job.jobId);
        expect(res.body.acceptedAttestation).toMatchObject({
          keyId: ctx.verifierKey.keyId,
          algorithm: 'ed25519',
          nonceHash: sha256(claimNonce),
        });
        expect(JSON.stringify(res.body.acceptedAttestation)).not.toContain(claimNonce);

        // Zero auto-verdict / PR publication: task stays claimed, no reviews/QA reports/PR.
        const task = ctx.store.getTask(ctx.tenantId, 'task-1')!;
        expect(task.state).toBe('claimed');
        expect(ctx.store.listReviewsForTask('task-1')).toEqual([]);
        const runAfter = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        expect(runAfter.qaReports ?? []).toEqual([]);
        expect(runAfter.deliveryPr).toBeUndefined();

        // Exact retry replay via MCP returns identical accepted receipt idempotently.
        const mcpClient = await ctx.mcpFor(ctx.workerToken);
        const replay = await ctx.callMcp(mcpClient, 'postbox_shared_verification_report', {
          ...payload,
          requestId: 'req-c2-ok-mcp-replay',
        });
        expect(replay.isError).toBe(false);
        expect(replay.body).toMatchObject({
          jobId: created.job.jobId,
          state: 'passed',
          acceptedReportDigest: res.body.acceptedReportDigest,
          replayed: true,
        });

        // Conflicting replay (different outcome/evidenceDigest) rejects with CONFLICT and preserves stored receipt.
        const conflicting = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          requestId: 'req-c2-conflict-replay',
          resultOverrides: { outcome: 'assertion_failure', reason: 'assertion_failed' },
        });
        const conflictHttp = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          conflicting,
        );
        const conflictMcp = await ctx.callMcp(
          mcpClient,
          'postbox_shared_verification_report',
          conflicting,
        );
        expect(conflictHttp.status).toBe(409);
        expect(conflictHttp.body.code).toBe('CONFLICT');
        expect(conflictMcp.isError).toBe(true);
        expect(conflictMcp.body.code).toBe('CONFLICT');

        const persisted = ctx.shared.getVerificationJob('run-c1b', created.job.jobId)!;
        expect(persisted.state).toBe('passed');
        expect(persisted.acceptedReportDigest).toBe(res.body.acceptedReportDigest);

        if (kind === 'sqlite') {
          await ctx.closeApp();
          ctx.store.close();
          const reopened = new SqliteStore(ctx.dbPath);
          const restarted = buildServices(
            ctx.config,
            reopened,
            ctx.clock,
            new FakeSpawner(),
            new FakeWaker(),
            new FakeThreadResolver(),
            new FakeProjectResolver(),
          );
          try {
            const reloaded = (restarted.shared! as unknown as C1bSharedService).getVerificationJob(
              'run-c1b',
              created.job.jobId,
            )!;
            expect(reloaded).toEqual(persisted);
          } finally {
            reopened.close();
          }
          // Re-skip double close in finally
          return;
        }
      } finally {
        if (kind === 'memory') await ctx.close();
      }
    });

    it('fails closed on missing grants, missing protocolCapabilities, bad keys/signatures/nonces, stale/superseded/late reports, bad reprobe/evidence, and mismatched pins', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            },
            ctx.defaultPolicy,
          ),
        );
        seedC2BundleRecord(ctx, created.job, sha256('bundle-' + created.job.jobId));
        const leaseToken = 'M'.repeat(43);
        const claimNonce = 'C'.repeat(43);
        const alloc = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          leaseId: 'lease-c2-neg',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          processInstanceId: 'proc-c2-neg',
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: ctx.derivedEnvForJob(created.job),
          attemptFingerprint: sha256('fp-c2-neg'),
        });

        const baseReport = () =>
          makeSignedC2Report({
            keyPair: ctx.verifierKey,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
          });

        // Wrong bearer / wrong scope / no grant
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', 'bad-bearer', baseReport())).status,
        ).toBe(401);
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.wrongScopeToken, baseReport()))
            .status,
        ).toBe(404);
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.noGrantToken, baseReport()))
            .status,
        ).toBe(403);

        // Wrong token / leaseId / processInstanceId
        const badToken = { ...baseReport(), token: 'Z'.repeat(43) };
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, badToken)).status,
        ).toBe(409);

        // Wrong signature (signed by untrusted key)
        const forgedSig = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          signWithKey: ctx.otherKey.privateKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
        });
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, forgedSig)).status,
        ).toBe(403);

        // Wrong host keyId
        const wrongHostKey = makeSignedC2Report({
          keyPair: { ...ctx.otherKey, keyId: 'verifier-key-qa' },
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
        });
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, wrongHostKey))
            .status,
        ).toBe(403);

        // Wrong nonce
        const badNonce = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce: 'W'.repeat(43),
          nowMs: ctx.clock.now().getTime(),
        });
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, badNonce)).status,
        ).toBe(403);

        // Tampered evidence manifest (evidenceDigest does not match evidence hash)
        const tamperedEvidence = baseReport();
        tamperedEvidence.evidence = [
          { kind: 'synthetic_output', digests: { log: sha256('tampered') } },
        ];
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, tamperedEvidence))
            .status,
        ).toBe(409);

        // Expired reprobe
        const expiredReprobe = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          reprobeOverrides: {
            probedAt: new Date(ctx.clock.now().getTime() - 10_000).toISOString(),
            expiresAt: new Date(ctx.clock.now().getTime() - 1_000).toISOString(),
          },
        });
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, expiredReprobe))
            .status,
        ).toBe(409);

        // Mismatched target commitSha / policyDigest / profileDigest / requiredChecksDigest
        for (const resultOverrides of [
          { target: { ...alloc.job.target, commitSha: ctx.fx.commit2 } },
          { policyDigest: DIGEST_POLICY_2 },
          { profileDigest: DIGEST_PROFILE_2 },
          { requiredChecksDigest: DIGEST_REQUIRED_2 },
        ]) {
          const bad = makeSignedC2Report({
            keyPair: ctx.verifierKey,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
            resultOverrides,
          });
          expect(
            (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, bad)).status,
          ).toBe(409);
        }

        // Verify job remained untouched in leased state after all rejections.
        expect(ctx.shared.getVerificationJob('run-c1b', created.job.jobId)!.state).toBe('leased');

        // Late report after suspect/fenced/superseded fails closed with STALE_ASSIGNMENT.
        const runMut = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const jobMut = runMut.coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!;
        jobMut.state = 'suspect';
        jobMut.generations[0]!.state = 'suspect';
        ctx.store.putSharedRun(runMut);
        const late = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          baseReport(),
        );
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('STALE_ASSIGNMENT');
      } finally {
        await ctx.close();
      }
    });

    it('rejects callers missing protocolCapabilities verification-jobs-v1 or positive verificationGrant', async () => {
      const ctxNoProto = await openC2Harness(kind, { protocolCapabilities: [] });
      try {
        seedC2Run(ctxNoProto);
        const created = await ctxNoProto.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctxNoProto.fx,
            {
              profileDigest: ctxNoProto.defaultManifestCheck.profileDigest,
              inputsDigest: ctxNoProto.defaultManifestCheck.inputsDigest,
            },
            ctxNoProto.defaultPolicy,
          ),
        );
        seedC2BundleRecord(ctxNoProto, created.job, sha256('bundle-' + created.job.jobId));
        const leaseToken = 'P'.repeat(43);
        const claimNonce = 'Q'.repeat(43);
        const alloc = await ctxNoProto.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          leaseId: 'lease-noproto',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctxNoProto.workerSession.sessionId,
          sessionGeneration: ctxNoProto.workerSession.generation,
          processInstanceId: 'proc-noproto',
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctxNoProto.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctxNoProto.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctxNoProto.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctxNoProto.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: sha256('env-noproto'),
          attemptFingerprint: sha256('fp-noproto'),
        });
        const report = makeSignedC2Report({
          keyPair: ctxNoProto.verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: ctxNoProto.workerSession.sessionId,
          sessionGeneration: ctxNoProto.workerSession.generation,
          leaseToken,
          claimNonce,
          nowMs: ctxNoProto.clock.now().getTime(),
        });
        const res = await ctxNoProto.callHttp(
          '/v1/shared/verification/report',
          ctxNoProto.workerToken,
          report,
        );
        expect(res.status).toBe(403);
        expect(ctxNoProto.shared.getVerificationJob('run-c1b', created.job.jobId)!.state).toBe(
          'leased',
        );
      } finally {
        await ctxNoProto.close();
      }
    });

    it('classifies reprobe pin divergence and unknown reprobe fail-closed to escalated (never waiting_unavailable), while trusted unavailable transitions to waiting_unavailable', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const makeJobAndReport = async (
          checkId: string,
          suffix: string,
          reprobeOverrides: Record<string, unknown>,
          resultOverrides: Record<string, unknown>,
        ) => {
          const manifest =
            checkId === 'synthetic.pending' ? ctx.defaultManifestPending : ctx.defaultManifestCheck;
          const created = await ctx.shared.ensurePendingVerificationJob(
            pendingJobInput(
              ctx.fx,
              {
                checkId,
                profileDigest: manifest.profileDigest,
                inputsDigest: manifest.inputsDigest,
                transferKey: 'bundle-' + suffix,
              },
              ctx.defaultPolicy,
            ),
          );
          seedC2BundleRecord(ctx, created.job, sha256('bundle-' + created.job.jobId));
          const leaseToken = ('T' + suffix).padEnd(43, 'X').slice(0, 43);
          const claimNonce = ('N' + suffix).padEnd(43, 'Y').slice(0, 43);
          const alloc = await ctx.shared.allocateVerificationJobGeneration({
            runId: 'run-c1b',
            jobId: created.job.jobId,
            expectedEligibilityGeneration: created.job.eligibilityGeneration,
            leaseId: 'lease-' + suffix,
            credentialId: 'cred-worker',
            userId: 'user-worker',
            poolId: 'pool-a',
            hostId: 'host-a',
            agentId: 'agent-a',
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            processInstanceId: 'proc-' + suffix,
            tokenHash: sha256(leaseToken),
            claimNonceHash: sha256(claimNonce),
            leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
            renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
            noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
            continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
            probeDigest: DIGEST_PROBE,
            environmentId: ctx.derivedEnvForJob(created.job),
            attemptFingerprint: sha256('fp-' + suffix),
          });
          const payload = makeSignedC2Report({
            keyPair: ctx.verifierKey,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
            requestId: 'req-reprobe-' + suffix,
            reprobeOverrides,
            resultOverrides,
          });
          return ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, payload);
        };

        // 1. Reprobe pin divergence MUST classify fail-closed unknown -> escalated (NOT waiting_unavailable).
        const diverged = await makeJobAndReport(
          'synthetic.check',
          'div',
          {
            inputsDigest: DIGEST_INPUTS_2,
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'dependency_unavailable',
            trusted: true,
          },
          { outcome: 'unavailable', reason: 'dependency_unavailable' },
        );
        expect(diverged.status).toBe(200);
        expect(diverged.body).toMatchObject({
          state: 'escalated',
          generationState: 'unknown',
          outcome: 'unknown',
        });

        // 2. Trusted unavailable with matching pins transitions to waiting_unavailable.
        const unavail = await makeJobAndReport(
          'synthetic.pending',
          'una',
          {
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'dependency_unavailable',
            trusted: true,
          },
          { outcome: 'unavailable', reason: 'dependency_unavailable' },
        );
        expect(unavail.status).toBe(200);
        expect(unavail.body).toMatchObject({
          state: 'waiting_unavailable',
          generationState: 'unavailable',
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
        });

        // 3. Unknown reprobe (trusted: false / untrusted_observation) MUST classify to escalated (never waiting_unavailable).
        const runUnknown = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const unknownCreated = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage: 'qa',
              checkId: 'synthetic.check',
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              target: qaTarget(ctx.fx),
              requiredChecksDigest: requiredChecksDigestFor(
                runUnknown.effectiveVerificationPolicy!,
                'qa',
              ),
              transferKey: 'qa-unknown',
            },
            runUnknown.effectiveVerificationPolicy!,
          ),
        );
        seedC2BundleRecord(ctx, unknownCreated.job, sha256('bundle-' + unknownCreated.job.jobId));
        const leaseU = 'U'.repeat(43);
        const nonceU = 'V'.repeat(43);
        const allocU = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: unknownCreated.job.jobId,
          expectedEligibilityGeneration: unknownCreated.job.eligibilityGeneration,
          leaseId: 'lease-unknown',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          processInstanceId: 'proc-unknown',
          tokenHash: sha256(leaseU),
          claimNonceHash: sha256(nonceU),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: sha256('env-unknown'),
          attemptFingerprint: sha256('fp-unknown'),
        });
        const unknownPayload = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: allocU.job,
          generation: allocU.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: leaseU,
          claimNonce: nonceU,
          nowMs: ctx.clock.now().getTime(),
          requestId: 'req-reprobe-unknown',
          reprobeOverrides: {
            status: 'unknown',
            outcome: 'unknown',
            reason: 'untrusted_observation',
            trusted: false,
          },
          resultOverrides: { outcome: 'unknown', reason: 'untrusted_observation' },
        });
        const unknownRes = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          unknownPayload,
        );
        expect(unknownRes.status).toBe(200);
        expect(unknownRes.body).toMatchObject({
          state: 'escalated',
          generationState: 'unknown',
          outcome: 'unknown',
          reason: 'untrusted_observation',
        });
      } finally {
        await ctx.close();
      }
    });

    it('rejects revoked/expired verifier keys, wrong sandbox boundary, fenced/expired/superseded late reports, and keeps verdict/PR gates closed on partial pass', async () => {
      const revokedKey = makeVerifierKeyPair('key-revoked');
      const expiredKey = makeVerifierKeyPair('key-expired');
      const goodKey = makeVerifierKeyPair('key-good');
      const mKeyCheck = makeSyntheticApprovedManifest({
        checkId: 'synthetic.check',
        sandboxBoundary: 'allowed-boundary',
      });
      const mKeyPending = makeSyntheticApprovedManifest({
        checkId: 'synthetic.pending',
        sandboxBoundary: 'allowed-boundary',
      });
      const mKeyQaOther = makeSyntheticApprovedManifest({
        checkId: 'synthetic.qa.other',
        sandboxBoundary: 'allowed-boundary',
      });
      const keyPinFor = (m: ApprovedProfileManifest) => ({
        profileVersion: m.profileVersion,
        profileDigest: m.profileDigest,
        inputsDigest: m.inputsDigest,
      });
      const keyPolicy = deriveEffectiveVerificationPolicy(
        {
          policyVersion: '1.0.0',
          checks: {
            'synthetic.check': keyPinFor(mKeyCheck),
            'synthetic.pending': keyPinFor(mKeyPending),
            'synthetic.qa.other': keyPinFor(mKeyQaOther),
          },
          rules: [
            {
              id: 'base-work',
              match: { labels: ['synthetic'], roles: ['dev'] },
              requireChecks: ['synthetic.check', 'synthetic.pending'],
            },
            {
              id: 'base-review',
              match: { labels: ['synthetic'], roles: ['reviewer'] },
              requireChecks: ['synthetic.check'],
            },
            {
              id: 'base-qa',
              match: { labels: ['synthetic'], roles: ['qa'] },
              requireChecks: ['synthetic.check', 'synthetic.qa.other'],
            },
          ],
        },
        { issueLabels: ['synthetic'] },
      );
      const ctx = await openC2Harness(kind, {
        approvedProfileManifests: [mKeyCheck, mKeyPending, mKeyQaOther],
        verifierKeys: [
          {
            keyId: goodKey.keyId,
            publicKey: goodKey.publicKeyPem,
            tenantId: 'shared:c2-collab',
            scopeId: 'scope',
            poolId: 'pool-a',
            hostId: 'host-a',
            allowedProfileDigests: [mKeyCheck.profileDigest],
            allowedSandboxBoundaryIds: ['allowed-boundary'],
            expiresAt: '2099-01-01T00:00:00.000Z',
            revokedAt: null,
          },
          {
            keyId: revokedKey.keyId,
            publicKey: revokedKey.publicKeyPem,
            tenantId: 'shared:c2-collab',
            scopeId: 'scope',
            poolId: 'pool-a',
            hostId: 'host-a',
            allowedProfileDigests: [mKeyCheck.profileDigest],
            allowedSandboxBoundaryIds: ['allowed-boundary'],
            expiresAt: '2099-01-01T00:00:00.000Z',
            revokedAt: '2020-01-01T00:00:00.000Z',
          },
          {
            keyId: expiredKey.keyId,
            publicKey: expiredKey.publicKeyPem,
            tenantId: 'shared:c2-collab',
            scopeId: 'scope',
            poolId: 'pool-a',
            hostId: 'host-a',
            allowedProfileDigests: [mKeyCheck.profileDigest],
            allowedSandboxBoundaryIds: ['allowed-boundary'],
            expiresAt: '2020-01-01T00:00:00.000Z',
            revokedAt: null,
          },
        ],
      });
      try {
        seedC2Run(ctx, { effectiveVerificationPolicy: keyPolicy });
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            { profileDigest: mKeyCheck.profileDigest, inputsDigest: mKeyCheck.inputsDigest },
            keyPolicy,
          ),
        );
        seedC2BundleRecord(ctx, created.job, sha256('bundle-' + created.job.jobId));
        const leaseToken = 'K'.repeat(43);
        const claimNonce = 'J'.repeat(43);
        const alloc = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          leaseId: 'lease-keys',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          processInstanceId: 'proc-keys',
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: ctx.derivedEnvForJob(created.job),
          attemptFingerprint: sha256('fp-keys'),
        });

        for (const [keyPair, boundary] of [
          [revokedKey, 'allowed-boundary'],
          [expiredKey, 'allowed-boundary'],
          [goodKey, 'wrong-boundary'],
        ] as const) {
          const payload = makeSignedC2Report({
            keyPair,
            sandboxBoundaryId: boundary,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
          });
          const res = await ctx.callHttp(
            '/v1/shared/verification/report',
            ctx.workerToken,
            payload,
          );
          expect(res.status).toBeGreaterThanOrEqual(400);
        }

        // Valid report closes ONLY synthetic.check while synthetic.pending stays unpassed.
        const ok = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          makeSignedC2Report({
            keyPair: goodKey,
            sandboxBoundaryId: 'allowed-boundary',
            job: alloc.job,
            generation: alloc.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
          }),
        );
        expect(ok.status).toBe(200);
        expect(ok.body.state).toBe('passed');

        // Late reports after fenced / expired / superseded fail closed with STALE_ASSIGNMENT.
        for (const [jobState, genState] of [
          ['leased', 'fenced'],
          ['leased', 'expired'],
          ['superseded', 'fenced'],
        ] as const) {
          const runMut = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
          const jobMut = runMut.coordination!.verificationJobs!.find(
            (j) => j.jobId === created.job.jobId,
          )!;
          jobMut.state = jobState;
          jobMut.generations[0]!.state = genState;
          ctx.store.putSharedRun(runMut);
          const late = await ctx.callHttp(
            '/v1/shared/verification/report',
            ctx.workerToken,
            makeSignedC2Report({
              keyPair: goodKey,
              sandboxBoundaryId: 'allowed-boundary',
              job: alloc.job,
              generation: alloc.generation,
              sessionId: ctx.workerSession.sessionId,
              sessionGeneration: ctx.workerSession.generation,
              leaseToken,
              claimNonce,
              nowMs: ctx.clock.now().getTime(),
            }),
          );
          expect(late.status).toBe(409);
          expect(late.body.code).toBe('STALE_ASSIGNMENT');
        }

        // Subset-of-required-checks: work/review/QA verdict gates stay closed (no PR, task stays claimed).
        const runFinal = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        expect(runFinal.deliveryPr).toBeUndefined();
        expect(ctx.store.getTask(ctx.tenantId, 'task-1')!.state).toBe('claimed');
      } finally {
        await ctx.close();
      }
    });

    it('rejects insufficient verificationGrant scope (stage/checkId/profileDigest) and prevents grant escalation on grant_put', async () => {
      const ctx = await openC2Harness(kind, {
        credentialOverrides: {
          verificationGrant: makeVerificationGrant({
            stages: ['review'],
            checkIds: ['synthetic.check'],
            profileDigests: [DIGEST_PROFILE_2],
          }),
        },
        includeGrant: false,
      });
      try {
        // Attempting to escalate grant_put above credential.verificationGrant fails closed.
        const escalated = await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-esc',
          requestId: 'req-esc',
          scopeId: 'scope',
          poolId: 'pool-a',
          expectedRevision: 0,
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 4,
          enabled: true,
          verificationGrant: makeVerificationGrant(),
        });
        expect(escalated.status).toBe(403);

        // Grant within credential ceiling succeeds, then report for disallowed stage/profile fails closed.
        const narrowGrant = await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-narrow',
          requestId: 'req-narrow',
          scopeId: 'scope',
          poolId: 'pool-a',
          expectedRevision: 0,
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 4,
          enabled: true,
          verificationGrant: makeVerificationGrant({
            stages: ['review'],
            checkIds: ['synthetic.check'],
            profileDigests: [DIGEST_PROFILE_2],
          }),
        });
        expect(narrowGrant.status).toBe(200);
        const regNarrow = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-narrow',
          requestId: 'req-reg-narrow',
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: 'boot-a',
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 4,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
        });
        expect(regNarrow.status).toBe(200);
        const narrowSession = regNarrow.body as { sessionId: string; generation: number };

        seedC2Run(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            },
            ctx.defaultPolicy,
          ),
        );
        seedC2BundleRecord(ctx, created.job, sha256('bundle-' + created.job.jobId));
        const leaseToken = 'R'.repeat(43);
        const claimNonce = 'S'.repeat(43);
        const alloc = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          leaseId: 'lease-narrow',
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: narrowSession.sessionId,
          sessionGeneration: narrowSession.generation,
          processInstanceId: 'proc-narrow',
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: sha256('env-narrow'),
          attemptFingerprint: sha256('fp-narrow'),
        });
        const denied = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          makeSignedC2Report({
            keyPair: ctx.verifierKey,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: narrowSession.sessionId,
            sessionGeneration: narrowSession.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
          }),
        );
        expect(denied.status).toBe(403);
      } finally {
        await ctx.close();
      }
    });

    it('rejects #74 QA/outcome/review outer-vs-nested verification coordinate mismatches at runtime', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx, {
          qaAttempt: 0,
          qaState: 'in_qa',
          reviewedIntegrationSha: ctx.fx.qaShaA,
          reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
          integrationSha: ctx.fx.qaShaA,
        });

        // Grant pool-qa first, then register QA session.
        const gpQa = await ctx.callHttp('/v1/shared/grants/put', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-qa',
          requestId: 'c2-grant-qa',
          scopeId: 'scope',
          poolId: 'pool-qa',
          expectedRevision: 0,
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 2,
          enabled: true,
          verificationGrant: makeVerificationGrant(),
        });
        expect(gpQa.status).toBe(200);

        const regQa = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-qa',
          requestId: 'c2-reg-qa',
          scopeId: 'scope',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          bootId: 'boot-qa',
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
        });
        expect(regQa.status).toBe(200);
        const qaSession = regQa.body as { sessionId: string; generation: number };

        const qaLeaseToken = 'Q'.repeat(43);
        const runRecord = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        runRecord.coordination!.assignments.push({
          assignmentId: 'assign-qa-0',
          kind: 'qa',
          runId: 'run-c1b',
          scopeId: 'scope',
          attempt: 0,
          reviewedIntegrationSha: ctx.fx.qaShaA,
          credentialId: 'cred-qa',
          userId: 'user-qa',
          poolId: 'pool-qa',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          sessionId: qaSession.sessionId,
          generation: qaSession.generation,
          memberId: 'member-qa',
          workspaceId: 'ws-qa',
          tokenHash: sha256(qaLeaseToken),
          processInstanceId: 'proc-qa-0',
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          state: 'active',
          requiredChecks: ['synthetic.check'],
          createdAt: ctx.clock.now().toISOString(),
          updatedAt: ctx.clock.now().toISOString(),
          invitationMessageId: 'inv-qa-0',
        });
        ctx.store.putSharedRun(runRecord);

        // #74 mismatch: outer qaBase (attempt 0, qaShaA, qaTreeA) vs nested qaIdentity (qaAttempt 1, qaShaB, qaTreeC).
        const badQa = await ctx.callHttp('/v1/shared/qa/verdicts', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-qa',
          requestId: 'req-qa-mismatch',
          runId: 'run-c1b',
          sessionId: qaSession.sessionId,
          generation: qaSession.generation,
          processInstanceId: 'proc-qa-0',
          assignmentId: 'assign-qa-0',
          token: qaLeaseToken,
          attempt: 0,
          reviewedIntegrationSha: ctx.fx.qaShaA,
          headSha: ctx.fx.qaShaA,
          observedTreeSha: ctx.fx.qaTreeA,
          worktreeDirty: false,
          verdict: 'QA_FAIL',
          criteriaChecks: [{ criterion: 'works', passed: false }],
          commandEvidence: [{ command: 'check', exitCode: 1 }],
          findings: [],
          requiredChecksDigest: sha256('req-digest'),
          verificationResults: [
            {
              target: {
                kind: 'integrated_qa',
                scopeId: 'scope',
                runId: 'run-c1b',
                qaAttempt: 1,
                integratedCommitSha: ctx.fx.qaShaB,
                integratedTreeSha: ctx.fx.qaTreeC,
              },
              stage: 'qa',
              checkId: 'synthetic.check',
              profileVersion: '1.0.0',
              profileDigest: DIGEST_PROFILE_1,
              policyDigest: runRecord.effectiveVerificationPolicy!.policyDigest,
              inputDigest: sha256('in'),
              assignmentGeneration: 0,
              requiredChecksDigest: sha256('req-digest'),
              evidenceDigest: sha256('ev'),
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
            },
          ],
        });
        expect(badQa.status).toBe(409);
        expect(badQa.body.code).toBe('CONFLICT');

        // Work outcome #74 mismatch (mismatched workAttempt/commitSha in verificationResults & checks[].verification).
        const workLeaseToken = 'W'.repeat(43);
        const runMut = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        runMut.coordination!.assignments.push({
          assignmentId: 'assign-work-0',
          kind: 'work',
          runId: 'run-c1b',
          scopeId: 'scope',
          taskId: 'task-1',
          attempt: 0,
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: ctx.workerSession.sessionId,
          generation: ctx.workerSession.generation,
          memberId: 'member-producer',
          workspaceId: 'ws-a',
          tokenHash: sha256(workLeaseToken),
          processInstanceId: 'proc-work-0',
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          state: 'active',
          requiredChecks: ['synthetic.check'],
          sourceDigest: ctx.fx.sourceDigest1,
          createdAt: ctx.clock.now().toISOString(),
          updatedAt: ctx.clock.now().toISOString(),
          invitationMessageId: 'inv-work-0',
        });
        ctx.store.putSharedRun(runMut);

        const badOutcome = await ctx.callHttp('/v1/shared/outcomes', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-out',
          requestId: 'req-out-mismatch',
          runId: 'run-c1b',
          sessionId: ctx.workerSession.sessionId,
          generation: ctx.workerSession.generation,
          processInstanceId: 'proc-work-0',
          taskId: 'task-1',
          assignmentId: 'assign-work-0',
          attempt: 0,
          token: workLeaseToken,
          outcome: 'failed',
          note: 'synthetic mismatch test',
          sourceDigest: ctx.fx.sourceDigest1,
          evidenceDigest: sha256('ev-out'),
          requiredChecksDigest: sha256('req-out'),
          verificationResults: [
            {
              target: {
                kind: 'candidate',
                scopeId: 'scope',
                runId: 'run-c1b',
                taskId: 'task-1',
                workAttempt: 1, // mismatches outer attempt 0
                originalProducerMemberId: 'member-producer',
                originalProducerUserId: 'user-worker',
                baseSha: ctx.fx.baseSha,
                commitSha: ctx.fx.commit1,
                treeSha: ctx.fx.tree1,
                sourceDigest: ctx.fx.sourceDigest1,
              },
              stage: 'work',
              checkId: 'synthetic.check',
              profileVersion: '1.0.0',
              profileDigest: DIGEST_PROFILE_1,
              policyDigest: runMut.effectiveVerificationPolicy!.policyDigest,
              inputDigest: sha256('in-out'),
              assignmentGeneration: 0,
              requiredChecksDigest: sha256('req-out'),
              evidenceDigest: sha256('ev-out'),
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
            },
          ],
        });
        expect(badOutcome.status).toBe(409);
        expect(badOutcome.body.code).toBe('CONFLICT');

        // Review #74 mismatch (mismatched originalProducerUserId in verificationResults).
        const gpRev = await ctx.callHttp('/v1/shared/grants/put', ctx.reviewerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-rev',
          requestId: 'c2-grant-rev',
          scopeId: 'scope',
          poolId: 'pool-b',
          expectedRevision: 0,
          roles: ['reviewer'],
          capabilities: ['typescript'],
          workspaces: [{ id: 'ws-b', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 2,
          enabled: true,
          verificationGrant: makeVerificationGrant(),
        });
        expect(gpRev.status).toBe(200);
        const regRev = await ctx.callHttp('/v1/shared/hosts/register', ctx.reviewerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-rev',
          requestId: 'c2-reg-rev',
          scopeId: 'scope',
          hostId: 'host-b',
          agentId: 'agent-b',
          bootId: 'boot-b',
          roles: ['reviewer'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-b'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
        });
        expect(regRev.status).toBe(200);
        const revSession = regRev.body as { sessionId: string; generation: number };

        const revLeaseToken = 'B'.repeat(43);
        ctx.store.updateTask({
          ...ctx.store.getTask(ctx.tenantId, 'task-1')!,
          state: 'completed',
        });
        const runRev = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        runRev.coordination!.outcomes.push({
          taskId: 'task-1',
          attempt: 0,
          assignmentId: 'assign-work-0',
          outcome: 'completed',
          sourceDigest: ctx.fx.sourceDigest1,
          evidenceDigest: sha256('ev-prod'),
          checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: sha256('ev-chk') }],
          checksDigest: sha256('chks'),
          artifacts: [
            {
              uri: 'https://example.invalid/source',
              digest: ctx.fx.sourceDigest1,
              shareWithTaskIds: ['task-1'],
              kind: 'source',
            },
            {
              uri: 'https://example.invalid/ev-prod',
              digest: sha256('ev-prod'),
              shareWithTaskIds: ['task-1'],
              kind: 'evidence',
            },
            {
              uri: 'https://example.invalid/ev-chk',
              digest: sha256('ev-chk'),
              shareWithTaskIds: ['task-1'],
              kind: 'evidence',
            },
          ],
          completedAt: ctx.clock.now().toISOString(),
        });
        runRev.coordination!.assignments.push({
          assignmentId: 'assign-rev-0',
          kind: 'review',
          runId: 'run-c1b',
          scopeId: 'scope',
          taskId: 'task-1',
          attempt: 0,
          credentialId: 'cred-reviewer',
          userId: 'user-reviewer',
          poolId: 'pool-b',
          hostId: 'host-b',
          agentId: 'agent-b',
          sessionId: revSession.sessionId,
          generation: revSession.generation,
          memberId: 'member-reviewer',
          workspaceId: 'ws-b',
          tokenHash: sha256(revLeaseToken),
          processInstanceId: 'proc-rev-0',
          leaseRevision: 0,
          renewSequence: 0,
          progressSequence: 0,
          progressDigest: null,
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          state: 'active',
          requiredChecks: ['synthetic.check'],
          sourceDigest: ctx.fx.sourceDigest1,
          checksDigest: sha256('chks'),
          createdAt: ctx.clock.now().toISOString(),
          updatedAt: ctx.clock.now().toISOString(),
          invitationMessageId: 'inv-rev-0',
        });
        ctx.store.putSharedRun(runRev);

        const badReview = await ctx.callHttp('/v1/shared/reviews', ctx.reviewerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-rev',
          requestId: 'req-rev-mismatch',
          runId: 'run-c1b',
          sessionId: revSession.sessionId,
          generation: revSession.generation,
          processInstanceId: 'proc-rev-0',
          taskId: 'task-1',
          assignmentId: 'assign-rev-0',
          attempt: 0,
          token: revLeaseToken,
          sourceDigest: ctx.fx.sourceDigest1,
          evidenceDigest: sha256('ev-rev'),
          decision: 'NEEDS_WORK',
          feedback: 'synthetic mismatch test',
          requiredChecksDigest: sha256('req-rev'),
          verificationResults: [
            {
              target: {
                kind: 'candidate',
                scopeId: 'scope',
                runId: 'run-c1b',
                taskId: 'task-1',
                workAttempt: 0,
                originalProducerMemberId: 'member-producer',
                originalProducerUserId: 'wrong-user', // mismatches producer userId
                baseSha: ctx.fx.baseSha,
                commitSha: ctx.fx.commit1,
                treeSha: ctx.fx.tree1,
                sourceDigest: ctx.fx.sourceDigest1,
              },
              stage: 'review',
              checkId: 'synthetic.check',
              profileVersion: '1.0.0',
              profileDigest: DIGEST_PROFILE_1,
              policyDigest: runRev.effectiveVerificationPolicy!.policyDigest,
              inputDigest: sha256('in-rev'),
              assignmentGeneration: 0,
              requiredChecksDigest: sha256('req-rev'),
              evidenceDigest: sha256('ev-rev'),
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
            },
          ],
        });
        expect(badReview.status).toBe(409);
        expect(badReview.body.code).toBe('CONFLICT');
      } finally {
        await ctx.close();
      }
    });
  },
);

function makeSyntheticApprovedManifest(params: {
  checkId: string;
  profileVersion?: string;
  inputs?: Record<string, string | number | boolean | null>;
  executorRef?: string;
  sandboxBoundary?: string;
  expectedEvidence?: Array<{ kind: string; requiredDigests: string[] }>;
}): ApprovedProfileManifest {
  const inputs = params.inputs ?? { mode: 'synthetic' };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId: params.checkId,
    profileVersion: params.profileVersion ?? '1.0.0',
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
      sandboxBoundary: params.sandboxBoundary ?? 'sandbox-boundary-1',
    },
    expectedEvidence: params.expectedEvidence ?? [
      { kind: 'synthetic_output', requiredDigests: ['log'] },
    ],
    probeRef: 'synthetic-probe:v1',
    executorRef: params.executorRef ?? 'synthetic-executor:v1',
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

function seedC2BundleRecord(
  ctx: Awaited<ReturnType<typeof openC2Harness>>,
  job: SharedVerificationJobRecord,
  bundleDigest: string,
) {
  const run = ctx.store.getSharedRun(ctx.tenantId, job.runId)!;
  const coord = run.coordination as unknown as {
    verificationBundles?: Array<{
      transferKey: string;
      bundleDigest: string;
      scopeId: string;
      runId: string;
      stage: VerificationStage;
      target: SharedVerificationJobRecord['target'];
      createdAt: string;
    }>;
  };
  coord.verificationBundles ??= [];
  coord.verificationBundles.push({
    transferKey: job.transferKey!,
    bundleDigest,
    scopeId: job.scopeId,
    runId: job.runId,
    stage: job.stage,
    target: job.target,
    createdAt: ctx.clock.now().toISOString(),
  });
  ctx.store.putSharedRun(run);
}

describe.each(['memory', 'sqlite'] as const)('%s C2 review-1 regression controls', (kind) => {
  it('enforces ApprovedProfileManifest, required sandboxBoundary, coordinator bundleDigest, expectedEvidence, and retained evidence behind acceptedEvidenceRef', async () => {
    const mCheck = makeSyntheticApprovedManifest({
      checkId: 'synthetic.check',
      executorRef: 'synthetic-executor:v1',
      sandboxBoundary: 'boundary-required',
      expectedEvidence: [{ kind: 'junit_report', requiredDigests: ['xml', 'summary'] }],
    });
    const mPending = makeSyntheticApprovedManifest({
      checkId: 'synthetic.pending',
      sandboxBoundary: 'boundary-required',
    });
    const mQaOther = makeSyntheticApprovedManifest({
      checkId: 'synthetic.qa.other',
      sandboxBoundary: 'boundary-required',
    });
    const pinFor = (m: ApprovedProfileManifest) => ({
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
    });
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': pinFor(mCheck),
          'synthetic.pending': pinFor(mPending),
          'synthetic.qa.other': pinFor(mQaOther),
        },
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check', 'synthetic.qa.other'],
          },
        ],
      },
      { issueLabels: ['synthetic'] },
    );

    const grant = makeVerificationGrant({
      profileDigests: [mCheck.profileDigest, mPending.profileDigest, mQaOther.profileDigest],
    });
    const verifierKey = makeVerifierKeyPair('vk-manifest');
    const ctx = await openC2Harness(kind, {
      credentialOverrides: { verificationGrant: grant },
      verifierKeys: [
        {
          keyId: verifierKey.keyId,
          publicKey: verifierKey.publicKeyPem,
          tenantId: 'shared:c2-collab',
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [
            mCheck.profileDigest,
            mPending.profileDigest,
            mQaOther.profileDigest,
          ],
          // Key allows BOTH boundaries, but manifest requires boundary-required.
          allowedSandboxBoundaryIds: ['boundary-required', 'boundary-wrong'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      includeGrant: false,
    });
    try {
      (ctx.config.shared as Record<string, unknown>).approvedProfileManifests = [
        mCheck,
        mPending,
        mQaOther,
      ];
      const gp = await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-r1',
        requestId: 'req-r1-gp',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: grant,
      });
      expect(gp.status).toBe(200);
      {
        const curScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
        const activeManifests =
          (ctx.config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
            .approvedProfileManifests ?? ctx.defaultManifests;
        const checks: Record<
          string,
          {
            profileVersion: string;
            profileDigest: string;
            inputsDigest: string;
            requiredCapabilities: string[];
          }
        > = {};
        for (const m of activeManifests) {
          if (Object.hasOwn(checks, m.checkId)) continue;
          checks[m.checkId] = {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: [...m.requiredCapabilities],
          };
        }
        ctx.store.putSharedScope({
          ...curScope,
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks,
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        });
      }
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-r1',
        requestId: 'req-r1-reg',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      expect(reg.status).toBe(200);
      const session = reg.body as { sessionId: string; generation: number };

      seedC2Run(ctx, { effectiveVerificationPolicy: policy });
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            transferKey: 'bundle-r1',
          },
          policy,
        ),
      );
      const expectedBundleDigest = sha256('expected-bundle-r1');
      const leaseToken = 'A'.repeat(43);
      const claimNonce = 'B'.repeat(43);
      const alloc = await ctx.shared.allocateVerificationJobGeneration({
        runId: 'run-c1b',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        leaseId: 'lease-r1-manifest',
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-r1-manifest',
        tokenHash: sha256(leaseToken),
        claimNonceHash: sha256(claimNonce),
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        probeDigest: DIGEST_PROBE,
        environmentId: ctx.derivedEnvForJob(created.job),
        attemptFingerprint: sha256('fp-r1-manifest'),
      });
      const validEvidence = [
        {
          kind: 'junit_report',
          digests: { xml: sha256('xml-1'), summary: sha256('sum-1') },
        },
      ];

      // Missing coordinator bundle record fails closed even when validly signed.
      const noBundle = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: expectedBundleDigest,
          evidence: validEvidence,
        }),
      );
      expect(noBundle.status).toBeGreaterThanOrEqual(400);

      seedC2BundleRecord(ctx, alloc.job, expectedBundleDigest);

      // Validly signed reports with unconfigured executor, wrong boundary (still in key allowlist),
      // wrong bundle digest, unrelated evidence kind, or missing required digest key ALL fail closed.
      const badCases = [
        {
          executorRef: 'unconfigured-executor:v9',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: expectedBundleDigest,
          evidence: validEvidence,
        },
        {
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-wrong',
          inputBundleDigest: expectedBundleDigest,
          evidence: validEvidence,
        },
        {
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: sha256('unrelated-bundle'),
          evidence: validEvidence,
        },
        {
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: expectedBundleDigest,
          evidence: [
            { kind: 'other_kind', digests: { xml: sha256('xml-1'), summary: sha256('sum-1') } },
          ],
        },
        {
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: expectedBundleDigest,
          evidence: [{ kind: 'junit_report', digests: { xml: sha256('xml-1') } }],
        },
      ];
      for (const bad of badCases) {
        const res = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          makeSignedC2Report({
            keyPair: verifierKey,
            job: alloc.job,
            generation: alloc.generation,
            sessionId: session.sessionId,
            sessionGeneration: session.generation,
            leaseToken,
            claimNonce,
            nowMs: ctx.clock.now().getTime(),
            ...bad,
          }),
        );
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(ctx.shared.getVerificationJob('run-c1b', created.job.jobId)!.state).toBe('leased');
      }

      // Valid matching report succeeds AND retains bounded evidence manifest behind acceptedEvidenceRef.
      const ok = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: verifierKey,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          executorRef: 'synthetic-executor:v1',
          sandboxBoundaryId: 'boundary-required',
          inputBundleDigest: expectedBundleDigest,
          evidence: validEvidence,
        }),
      );
      expect(ok.status).toBe(200);
      expect(ok.body.state).toBe('passed');
      const runAfter = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const retained = (
        runAfter.coordination as unknown as {
          verificationEvidence?: Array<{
            evidenceRef: string;
            jobId: string;
            generation: number;
            evidenceDigest: string;
            entries: Array<{ kind: string; digests: Record<string, string> }>;
          }>;
        }
      ).verificationEvidence?.find((e) => e.evidenceRef === ok.body.acceptedEvidenceRef);
      expect(retained).toBeDefined();
      expect(retained!.entries).toEqual(validEvidence);
      expect(retained!.evidenceDigest).toBe(
        (ok.body.acceptedResult as VerificationCheckResult).evidenceDigest,
      );
      if (kind === 'sqlite') {
        await ctx.closeApp();
        ctx.store.close();
        const reopened = new SqliteStore(ctx.dbPath);
        try {
          const reloadedRun = reopened.getSharedRun(ctx.tenantId, 'run-c1b')!;
          const reloadedEv = reloadedRun.coordination?.verificationEvidence?.find(
            (e) => e.evidenceRef === ok.body.acceptedEvidenceRef,
          );
          expect(reloadedEv).toEqual(retained);
        } finally {
          reopened.close();
        }
        return;
      }
    } finally {
      if (kind === 'memory') await ctx.close();
    }
  });

  it('re-validates current C1a/C1b stage authority at close (sourceDigest, RunGitState.integrationSha, QA check expansion)', async () => {
    const mCheck = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
    const mPending = makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' });
    const mQaOther = makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' });
    const pinFor = (m: ApprovedProfileManifest) => ({
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
    });
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': pinFor(mCheck),
          'synthetic.pending': pinFor(mPending),
          'synthetic.qa.other': pinFor(mQaOther),
        },
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check', 'synthetic.qa.other'],
          },
        ],
      },
      { issueLabels: ['synthetic'] },
    );
    const grant = makeVerificationGrant({
      profileDigests: [mCheck.profileDigest, mPending.profileDigest, mQaOther.profileDigest],
    });
    const vk = makeVerifierKeyPair('vk-auth');
    const ctx = await openC2Harness(kind, {
      credentialOverrides: { verificationGrant: grant },
      verifierKeys: [
        {
          keyId: vk.keyId,
          publicKey: vk.publicKeyPem,
          tenantId: 'shared:c2-collab',
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [
            mCheck.profileDigest,
            mPending.profileDigest,
            mQaOther.profileDigest,
          ],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      includeGrant: false,
    });
    try {
      (ctx.config.shared as Record<string, unknown>).approvedProfileManifests = [
        mCheck,
        mPending,
        mQaOther,
      ];
      await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-auth',
        requestId: 'req-auth-gp',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: grant,
      });
      {
        const curScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
        const activeManifests =
          (ctx.config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
            .approvedProfileManifests ?? ctx.defaultManifests;
        const checks: Record<
          string,
          {
            profileVersion: string;
            profileDigest: string;
            inputsDigest: string;
            requiredCapabilities: string[];
          }
        > = {};
        for (const m of activeManifests) {
          if (Object.hasOwn(checks, m.checkId)) continue;
          checks[m.checkId] = {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: [...m.requiredCapabilities],
          };
        }
        ctx.store.putSharedScope({
          ...curScope,
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks,
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        });
      }
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-auth',
        requestId: 'req-auth-reg',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      const session = reg.body as { sessionId: string; generation: number };

      seedC2Run(ctx, {
        effectiveVerificationPolicy: policy,
        qaState: 'in_qa',
        qaAttempt: 0,
        reviewedIntegrationSha: ctx.fx.qaShaA,
        reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
        integrationSha: ctx.fx.qaShaA,
      });

      const allocJob = async (job: SharedVerificationJobRecord, tag: string) => {
        const leaseToken = (tag + 'T').padEnd(43, 'X').slice(0, 43);
        const claimNonce = (tag + 'N').padEnd(43, 'Y').slice(0, 43);
        const bundleDigest = sha256('bundle-' + tag);
        seedC2BundleRecord(ctx, job, bundleDigest);
        const alloc = await ctx.shared.allocateVerificationJobGeneration({
          runId: 'run-c1b',
          jobId: job.jobId,
          expectedEligibilityGeneration: job.eligibilityGeneration,
          leaseId: 'lease-' + tag,
          credentialId: 'cred-worker',
          userId: 'user-worker',
          poolId: 'pool-a',
          hostId: 'host-a',
          agentId: 'agent-a',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-' + tag,
          tokenHash: sha256(leaseToken),
          claimNonceHash: sha256(claimNonce),
          leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
          noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
          continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
          probeDigest: DIGEST_PROBE,
          environmentId: ctx.derivedEnvForJob(job),
          attemptFingerprint: sha256('fp-' + tag),
        });
        return { alloc, leaseToken, claimNonce, bundleDigest };
      };

      // 1. Work stage: mutating ONLY workAssignment.sourceDigest after allocation rejects close.
      const workCreated = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            transferKey: 'bundle-auth-work',
          },
          policy,
        ),
      );
      const w = await allocJob(workCreated.job, 'wauth');
      const runW = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const workAssign = runW.coordination!.assignments.find((a) => a.kind === 'work')!;
      workAssign.sourceDigest = ctx.fx.sourceDigest2;
      ctx.store.putSharedRun(runW);
      const wRes = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: w.alloc.job,
          generation: w.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: w.leaseToken,
          claimNonce: w.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: w.bundleDigest,
        }),
      );
      expect(wRes.status).toBe(409);
      expect(ctx.shared.getVerificationJob('run-c1b', workCreated.job.jobId)!.state).toBe('leased');
      // Restore sourceDigest so later valid QA tests start clean.
      const runWRestore = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runWRestore.coordination!.assignments.find((a) => a.kind === 'work')!.sourceDigest =
        ctx.fx.sourceDigest1;
      ctx.store.putSharedRun(runWRestore);

      // 2. QA stage: advancing ONLY RunGitState.integrationSha from qaShaA to qaShaB rejects close.
      const qaCreated = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            stage: 'qa',
            target: qaTarget(ctx.fx, { qaAttempt: 0 }),
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            requiredChecksDigest: requiredChecksDigestFor(policy, 'qa'),
            transferKey: 'bundle-auth-qa',
          },
          policy,
        ),
      );
      const q = await allocJob(qaCreated.job, 'qauth');
      ctx.store.upsertRunGitState({
        ...ctx.store.getRunGitState(ctx.tenantId, 'run-c1b')!,
        integrationSha: ctx.fx.qaShaB,
        updatedAt: ctx.clock.now().toISOString(),
      });
      const qShaRes = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: q.alloc.job,
          generation: q.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: q.leaseToken,
          claimNonce: q.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: q.bundleDigest,
        }),
      );
      expect(qShaRes.status).toBe(409);
      expect(ctx.shared.getVerificationJob('run-c1b', qaCreated.job.jobId)!.state).toBe('leased');

      // Restore integrationSha, then grow QA checks from 2 to 3 without changing policyDigest.
      ctx.store.upsertRunGitState({
        ...ctx.store.getRunGitState(ctx.tenantId, 'run-c1b')!,
        integrationSha: ctx.fx.qaShaA,
        updatedAt: ctx.clock.now().toISOString(),
      });
      const runQChecks = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runQChecks.qaChecks = ['synthetic.check', 'synthetic.qa.other', 'synthetic.pending'];
      ctx.store.putSharedRun(runQChecks);
      const qChecksRes = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: q.alloc.job,
          generation: q.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: q.leaseToken,
          claimNonce: q.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: q.bundleDigest,
        }),
      );
      expect(qChecksRes.status).toBe(409);
      expect(ctx.shared.getVerificationJob('run-c1b', qaCreated.job.jobId)!.state).toBe('leased');

      // Restore qaChecks and verify unchanged valid QA close succeeds.
      const runQRestore = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      delete runQRestore.qaChecks;
      ctx.store.putSharedRun(runQRestore);
      const qOk = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: q.alloc.job,
          generation: q.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: q.leaseToken,
          claimNonce: q.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: q.bundleDigest,
        }),
      );
      expect(qOk.status).toBe(200);
      expect(qOk.body.state).toBe('passed');

      // Valid unchanged work close succeeds.
      const wOk = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: w.alloc.job,
          generation: w.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: w.leaseToken,
          claimNonce: w.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: w.bundleDigest,
        }),
      );
      expect(wOk.status).toBe(200);
      expect(wOk.body.state).toBe('passed');

      // 3. Review stage: mutating completed outcome.sourceDigest after allocation rejects close; restoring succeeds.
      const runRevPrep = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const wAssign = runRevPrep.coordination!.assignments.find((a) => a.kind === 'work')!;
      wAssign.state = 'completed';
      runRevPrep.coordination!.outcomes.push({
        taskId: 'task-1',
        attempt: 0,
        assignmentId: wAssign.assignmentId,
        outcome: 'completed',
        sourceDigest: ctx.fx.sourceDigest1,
        evidenceDigest: sha256('ev-rev-prep'),
        checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: sha256('ev-rev-c') }],
        checksDigest: sha256('chks-rev-prep'),
        artifacts: [],
        completedAt: ctx.clock.now().toISOString(),
      });
      ctx.store.putSharedRun(runRevPrep);
      const revPolicy = deriveEffectiveVerificationPolicy(
        {
          policyVersion: '1.0.0',
          checks: {
            'synthetic.check': pinFor(mCheck),
            'synthetic.pending': pinFor(mPending),
            'synthetic.qa.other': pinFor(mQaOther),
          },
          rules: [
            {
              id: 'base-work',
              match: { labels: ['synthetic'], roles: ['dev'] },
              requireChecks: ['synthetic.check', 'synthetic.pending'],
            },
            {
              id: 'base-review',
              match: { labels: ['synthetic'], roles: ['reviewer'] },
              requireChecks: ['synthetic.check'],
            },
            {
              id: 'base-qa',
              match: { labels: ['synthetic'], roles: ['qa'] },
              requireChecks: ['synthetic.check', 'synthetic.qa.other'],
            },
          ],
        },
        { issueLabels: ['synthetic'] },
      );
      const runRevPol = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runRevPol.effectiveVerificationPolicy = revPolicy;
      ctx.store.putSharedRun(runRevPol);
      ctx.store.upsertTaskAttemptGit({
        tenantId: ctx.tenantId,
        crewRunId: 'run-c1b',
        taskId: 'task-1',
        attempt: 0,
        baseSha: ctx.fx.baseSha,
        reviewedSha: ctx.fx.commit1,
        integratedSha: null,
        rescueRef: null,
        updatedAt: ctx.clock.now().toISOString(),
      });
      const revCreated = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            stage: 'review',
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            requiredChecksDigest: requiredChecksDigestFor(revPolicy, 'review'),
            transferKey: 'bundle-auth-rev',
          },
          revPolicy,
        ),
      );
      const r = await allocJob(revCreated.job, 'rauth');
      const runRevDrift = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runRevDrift.coordination!.outcomes[0]!.sourceDigest = ctx.fx.sourceDigest2;
      ctx.store.putSharedRun(runRevDrift);
      const rDrift = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: r.alloc.job,
          generation: r.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: r.leaseToken,
          claimNonce: r.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: r.bundleDigest,
        }),
      );
      expect(rDrift.status).toBe(409);
      expect(ctx.shared.getVerificationJob('run-c1b', revCreated.job.jobId)!.state).toBe('leased');

      const runRevFix = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runRevFix.coordination!.outcomes[0]!.sourceDigest = ctx.fx.sourceDigest1;
      ctx.store.putSharedRun(runRevFix);
      const rOk = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: r.alloc.job,
          generation: r.alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: r.leaseToken,
          claimNonce: r.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: r.bundleDigest,
        }),
      );
      expect(rOk.status).toBe(200);
      expect(rOk.body.state).toBe('passed');
    } finally {
      await ctx.close();
    }
  });

  it('rejects late or stale closed replay (real clock expiry on 45s lease with live 60s session, task.attempt advance, newer generation, terminal run)', async () => {
    const mCheck = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
    const mPending = makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' });
    const mQaOther = makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' });
    const pinFor = (m: ApprovedProfileManifest) => ({
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
    });
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': pinFor(mCheck),
          'synthetic.pending': pinFor(mPending),
          'synthetic.qa.other': pinFor(mQaOther),
        },
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check', 'synthetic.qa.other'],
          },
        ],
      },
      { issueLabels: ['synthetic'] },
    );
    const grant = makeVerificationGrant({
      profileDigests: [mCheck.profileDigest, mPending.profileDigest, mQaOther.profileDigest],
    });
    const vk = makeVerifierKeyPair('vk-replay');
    const ctx = await openC2Harness(kind, {
      credentialOverrides: { verificationGrant: grant },
      verifierKeys: [
        {
          keyId: vk.keyId,
          publicKey: vk.publicKeyPem,
          tenantId: 'shared:c2-collab',
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [
            mCheck.profileDigest,
            mPending.profileDigest,
            mQaOther.profileDigest,
          ],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      includeGrant: false,
    });
    try {
      (ctx.config.shared as Record<string, unknown>).approvedProfileManifests = [
        mCheck,
        mPending,
        mQaOther,
      ];
      await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rep',
        requestId: 'req-rep-gp',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: grant,
      });
      {
        const curScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
        const activeManifests =
          (ctx.config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
            .approvedProfileManifests ?? ctx.defaultManifests;
        const checks: Record<
          string,
          {
            profileVersion: string;
            profileDigest: string;
            inputsDigest: string;
            requiredCapabilities: string[];
          }
        > = {};
        for (const m of activeManifests) {
          if (Object.hasOwn(checks, m.checkId)) continue;
          checks[m.checkId] = {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: [...m.requiredCapabilities],
          };
        }
        ctx.store.putSharedScope({
          ...curScope,
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks,
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        });
      }
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rep',
        requestId: 'req-rep-reg',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      const session = reg.body as { sessionId: string; generation: number };

      seedC2Run(ctx, { effectiveVerificationPolicy: policy });
      ctx.store.putSharedSession({
        tenantId: ctx.tenantId,
        scopeId: 'scope',
        sessionId: 'session-producer',
        generation: 1,
        credentialId: 'cred-producer',
        userId: 'user-producer',
        poolId: 'pool-producer',
        hostId: 'host-producer',
        agentId: 'agent-producer',
        bootId: 'boot-producer',
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-producer'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        status: 'active',
        expiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        actorId: 'actor-producer',
        activity: 'working',
        createdAt: ctx.clock.now().toISOString(),
        updatedAt: ctx.clock.now().toISOString(),
      });
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            transferKey: 'bundle-rep',
          },
          policy,
        ),
      );
      const bundleDigest = sha256('bundle-rep');
      seedC2BundleRecord(ctx, created.job, bundleDigest);
      const leaseToken = 'R'.repeat(43);
      const claimNonce = 'S'.repeat(43);
      const startMs = ctx.clock.now().getTime();
      const alloc = await ctx.shared.allocateVerificationJobGeneration({
        runId: 'run-c1b',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        leaseId: 'lease-rep',
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-rep',
        tokenHash: sha256(leaseToken),
        claimNonceHash: sha256(claimNonce),
        leaseExpiresAt: new Date(startMs + 45_000).toISOString(),
        renewBy: new Date(startMs + 20_000).toISOString(),
        noProgressDeadlineAt: new Date(startMs + 45_000).toISOString(),
        continuousDeadlineAt: new Date(startMs + 120_000).toISOString(),
        probeDigest: DIGEST_PROBE,
        environmentId: ctx.derivedEnvForJob(created.job),
        attemptFingerprint: sha256('fp-rep'),
      });
      const payload = makeSignedC2Report({
        keyPair: vk,
        job: alloc.job,
        generation: alloc.generation,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken,
        claimNonce,
        nowMs: startMs,
        inputBundleDigest: bundleDigest,
      });
      const first = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, payload);
      expect(first.status).toBe(200);
      expect(first.body.state).toBe('passed');

      // Monotonic clock t=16s (inside 45s lease): exact replay succeeds on HTTP and after SQLite reopen.
      ctx.clock.advanceMs(16_000);
      const okReplay = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, {
        ...payload,
        requestId: 'req-rep-ok',
      });
      expect(okReplay.status).toBe(200);
      expect(okReplay.body.replayed).toBe(true);

      // Stale task.attempt rejects replay.
      const task = ctx.store.getTask(ctx.tenantId, 'task-1')!;
      ctx.store.updateTask({ ...task, attempt: 1 });
      const staleAttemptReplay = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        { ...payload, requestId: 'req-rep-attempt' },
      );
      expect(staleAttemptReplay.status).toBe(409);
      ctx.store.updateTask({ ...task, attempt: 0 });

      // Newer generation rejects replay for generation 1.
      const runNewGen = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runNewGen.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!.latestGeneration = 2;
      ctx.store.putSharedRun(runNewGen);
      const staleGenReplay = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, {
        ...payload,
        requestId: 'req-rep-gen',
      });
      expect(staleGenReplay.status).toBe(409);
      expect(staleGenReplay.body.code).toBe('STALE_ASSIGNMENT');
      const runRestoreGen = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runRestoreGen.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!.latestGeneration = 1;
      ctx.store.putSharedRun(runRestoreGen);

      // Terminal run state rejects replay.
      const crewRun = ctx.store.getCrewRun(ctx.tenantId, 'run-c1b')!;
      ctx.store.updateCrewRun({ ...crewRun, state: 'stopped' });
      const termRunReplay = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, {
        ...payload,
        requestId: 'req-rep-term',
      });
      expect(termRunReplay.status).toBe(409);
      expect(termRunReplay.body.code).toBe('STALE_ASSIGNMENT');
      ctx.store.updateCrewRun({ ...crewRun, state: 'executing' });

      if (kind === 'sqlite') {
        await ctx.closeApp();
        ctx.store.close();
        const reopened = new SqliteStore(ctx.dbPath);
        const restarted = buildServices(
          ctx.config,
          reopened,
          ctx.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        const app2 = buildApp(restarted);
        const url2 = await app2.listen({ port: 0, host: '127.0.0.1' });
        await restarted.shared?.webhooks.stop();
        try {
          const post = async (body: unknown) => {
            const res = await fetch(url2 + '/v1/shared/verification/report', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + ctx.workerToken,
              },
              body: JSON.stringify(body),
            });
            return { status: res.status, body: (await res.json()) as Record<string, unknown> };
          };
          const inWindow = await post({ ...payload, requestId: 'req-rep-restart-ok' });
          expect(inWindow.status, JSON.stringify(inWindow.body)).toBe(200);
          expect(inWindow.body.replayed).toBe(true);

          // Advance monotonically to t=46s (past 45s lease, while 60s session is still active!).
          ctx.clock.advanceMs(30_000);
          const expiredAfterRestart = await post({ ...payload, requestId: 'req-rep-restart-exp' });
          expect(expiredAfterRestart.status).toBe(409);
          expect(expiredAfterRestart.body.code).toBe('STALE_ASSIGNMENT');
        } finally {
          await app2.close();
          reopened.close();
        }
        return;
      }

      // Memory backend: advance monotonically to t=46s (past 45s lease, while 60s session is still active!).
      ctx.clock.advanceMs(30_000);
      const lateReplay = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, {
        ...payload,
        requestId: 'req-rep-late',
      });
      expect(lateReplay.status).toBe(409);
      expect(lateReplay.body.code).toBe('STALE_ASSIGNMENT');
    } finally {
      if (kind === 'memory') await ctx.close();
    }
  });

  it('rejects contradictory unavailable reprobe/result reason mismatch and ready+unavailable without entering waiting_unavailable', async () => {
    const mCheck = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
    const mPending = makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' });
    const mQaOther = makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' });
    const pinFor = (m: ApprovedProfileManifest) => ({
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
    });
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': pinFor(mCheck),
          'synthetic.pending': pinFor(mPending),
          'synthetic.qa.other': pinFor(mQaOther),
        },
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check', 'synthetic.qa.other'],
          },
        ],
      },
      { issueLabels: ['synthetic'] },
    );
    const grant = makeVerificationGrant({
      profileDigests: [mCheck.profileDigest, mPending.profileDigest, mQaOther.profileDigest],
    });
    const vk = makeVerifierKeyPair('vk-contra');
    const ctx = await openC2Harness(kind, {
      credentialOverrides: { verificationGrant: grant },
      verifierKeys: [
        {
          keyId: vk.keyId,
          publicKey: vk.publicKeyPem,
          tenantId: 'shared:c2-collab',
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [
            mCheck.profileDigest,
            mPending.profileDigest,
            mQaOther.profileDigest,
          ],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      includeGrant: false,
    });
    try {
      (ctx.config.shared as Record<string, unknown>).approvedProfileManifests = [
        mCheck,
        mPending,
        mQaOther,
      ];
      await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-c',
        requestId: 'req-c-gp',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: grant,
      });
      {
        const curScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
        const activeManifests =
          (ctx.config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
            .approvedProfileManifests ?? ctx.defaultManifests;
        const checks: Record<
          string,
          {
            profileVersion: string;
            profileDigest: string;
            inputsDigest: string;
            requiredCapabilities: string[];
          }
        > = {};
        for (const m of activeManifests) {
          if (Object.hasOwn(checks, m.checkId)) continue;
          checks[m.checkId] = {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: [...m.requiredCapabilities],
          };
        }
        ctx.store.putSharedScope({
          ...curScope,
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks,
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        });
      }
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-c',
        requestId: 'req-c-reg',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      const session = reg.body as { sessionId: string; generation: number };

      seedC2Run(ctx, { effectiveVerificationPolicy: policy });
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            transferKey: 'bundle-contra',
          },
          policy,
        ),
      );
      const bundleDigest = sha256('bundle-contra');
      seedC2BundleRecord(ctx, created.job, bundleDigest);
      const leaseToken = 'C'.repeat(43);
      const claimNonce = 'D'.repeat(43);
      const alloc = await ctx.shared.allocateVerificationJobGeneration({
        runId: 'run-c1b',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        leaseId: 'lease-contra',
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-contra',
        tokenHash: sha256(leaseToken),
        claimNonceHash: sha256(claimNonce),
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        probeDigest: DIGEST_PROBE,
        environmentId: ctx.derivedEnvForJob(created.job),
        attemptFingerprint: sha256('fp-contra'),
      });

      // 1. unavailable reprobe runtime_unavailable + result dependency_unavailable -> MUST NOT enter waiting_unavailable.
      const mismatchReason = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: bundleDigest,
          reprobeOverrides: {
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            trusted: true,
          },
          resultOverrides: {
            outcome: 'unavailable',
            reason: 'dependency_unavailable',
          },
        }),
      );
      expect(mismatchReason.body.state).not.toBe('waiting_unavailable');
      expect(mismatchReason.status).toBe(409);

      // 2. ready reprobe + unavailable result -> MUST NOT enter waiting_unavailable.
      const readyUnavailable = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: bundleDigest,
          resultOverrides: {
            outcome: 'unavailable',
            reason: 'dependency_unavailable',
          },
        }),
      );
      expect(readyUnavailable.body.state).not.toBe('waiting_unavailable');
      expect(readyUnavailable.status).toBe(409);

      // 3. Control: valid assertion_failure closes cleanly without entering waiting_unavailable.
      const assertFail = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: alloc.job,
          generation: alloc.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken,
          claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: bundleDigest,
          resultOverrides: {
            outcome: 'assertion_failure',
            reason: 'assertion_failed',
          },
        }),
      );
      expect(assertFail.status).toBe(200);
      expect(assertFail.body).toMatchObject({
        state: 'assertion_failed',
        generationState: 'assertion_failed',
        outcome: 'assertion_failure',
        reason: 'assertion_failed',
      });
    } finally {
      await ctx.close();
    }
  });

  it('blocks actual positive gates (outcome completed, review SHIP, qa_submit QA_PASS) on partial pass and rejects stale gen/source/empty evidence on both HTTP and MCP', async () => {
    const mCheck = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
    const mPending = makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' });
    const mQaOther = makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' });
    const pinFor = (m: ApprovedProfileManifest) => ({
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
    });
    const policy = deriveEffectiveVerificationPolicy(
      {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': pinFor(mCheck),
          'synthetic.pending': pinFor(mPending),
          'synthetic.qa.other': pinFor(mQaOther),
        },
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-review',
            match: { labels: ['synthetic'], roles: ['reviewer'] },
            requireChecks: ['synthetic.check'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check', 'synthetic.qa.other'],
          },
        ],
      },
      { issueLabels: ['synthetic'] },
    );
    const grant = makeVerificationGrant({
      profileDigests: [mCheck.profileDigest, mPending.profileDigest, mQaOther.profileDigest],
    });
    const vk = makeVerifierKeyPair('vk-gates');
    const ctx = await openC2Harness(kind, {
      credentialOverrides: { verificationGrant: grant },
      qaAndReviewerGrant: grant,
      approvedProfileManifests: [mCheck, mPending, mQaOther],
      verifierKeys: [
        {
          keyId: vk.keyId,
          publicKey: vk.publicKeyPem,
          tenantId: 'shared:c2-collab',
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [
            mCheck.profileDigest,
            mPending.profileDigest,
            mQaOther.profileDigest,
          ],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      includeGrant: false,
    });
    try {
      await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-g-gp',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: grant,
      });
      {
        const curScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
        const activeManifests =
          (ctx.config.shared as { approvedProfileManifests?: readonly ApprovedProfileManifest[] })
            .approvedProfileManifests ?? ctx.defaultManifests;
        const checks: Record<
          string,
          {
            profileVersion: string;
            profileDigest: string;
            inputsDigest: string;
            requiredCapabilities: string[];
          }
        > = {};
        for (const m of activeManifests) {
          if (Object.hasOwn(checks, m.checkId)) continue;
          checks[m.checkId] = {
            profileVersion: m.profileVersion,
            profileDigest: m.profileDigest,
            inputsDigest: m.inputsDigest,
            requiredCapabilities: [...m.requiredCapabilities],
          };
        }
        ctx.store.putSharedScope({
          ...curScope,
          verificationPolicy: {
            policyVersion: '1.0.0',
            checks,
            rules: [
              {
                id: 'base-work',
                match: { labels: ['synthetic'], roles: ['dev'] },
                requireChecks: ['synthetic.check', 'synthetic.pending'],
              },
            ],
          },
        });
      }
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-g-reg',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      const session = reg.body as { sessionId: string; generation: number };

      seedC2Run(ctx, {
        effectiveVerificationPolicy: policy,
        qaState: 'in_qa',
        qaAttempt: 0,
        reviewedIntegrationSha: ctx.fx.qaShaA,
        reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
        integrationSha: ctx.fx.qaShaA,
      });

      const workJob = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            profileDigest: mCheck.profileDigest,
            inputsDigest: mCheck.inputsDigest,
            transferKey: 'bundle-g',
          },
          policy,
        ),
      );
      const bundleDigest = sha256('bundle-g');
      seedC2BundleRecord(ctx, workJob.job, bundleDigest);
      const t1 = 'E'.repeat(43);
      const n1 = 'F'.repeat(43);
      const alloc1 = await ctx.shared.allocateVerificationJobGeneration({
        runId: 'run-c1b',
        jobId: workJob.job.jobId,
        expectedEligibilityGeneration: workJob.job.eligibilityGeneration,
        leaseId: 'lease-g-1',
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-g-1',
        tokenHash: sha256(t1),
        claimNonceHash: sha256(n1),
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        probeDigest: DIGEST_PROBE,
        environmentId: ctx.derivedEnvForJob(workJob.job),
        attemptFingerprint: sha256('fp-g-1'),
      });

      const mcpClient = await ctx.mcpFor(ctx.workerToken);

      // Omitted evidence on pass rejects on BOTH HTTP and MCP.
      const emptyEv = makeSignedC2Report({
        keyPair: vk,
        job: alloc1.job,
        generation: alloc1.generation,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken: t1,
        claimNonce: n1,
        nowMs: ctx.clock.now().getTime(),
        inputBundleDigest: bundleDigest,
        evidence: [],
      });
      expect(
        (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, emptyEv)).status,
      ).toBe(409);
      expect(
        (await ctx.callMcp(mcpClient, 'postbox_shared_verification_report', emptyEv)).isError,
      ).toBe(true);

      // Changed treeSha / sourceDigest rejects on BOTH HTTP and MCP.
      const badSource = makeSignedC2Report({
        keyPair: vk,
        job: alloc1.job,
        generation: alloc1.generation,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken: t1,
        claimNonce: n1,
        nowMs: ctx.clock.now().getTime(),
        inputBundleDigest: bundleDigest,
        resultOverrides: {
          target: {
            ...alloc1.job.target,
            treeSha: ctx.fx.tree2,
            sourceDigest: ctx.fx.sourceDigest2,
          },
        },
      });
      expect(
        (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, badSource)).status,
      ).toBe(409);
      expect(
        (await ctx.callMcp(mcpClient, 'postbox_shared_verification_report', badSource)).isError,
      ).toBe(true);

      // Pass synthetic.check ONLY while synthetic.pending remains missing.
      const passOne = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        makeSignedC2Report({
          keyPair: vk,
          job: alloc1.job,
          generation: alloc1.generation,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: t1,
          claimNonce: n1,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: bundleDigest,
        }),
      );
      expect(passOne.status).toBe(200);
      expect(passOne.body.state).toBe('passed');

      // Stale generation (generation 1 after latestGeneration becomes 2) rejects on BOTH HTTP and MCP.
      const runMutGen = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const jobMutGen = runMutGen.coordination!.verificationJobs!.find(
        (j) => j.jobId === workJob.job.jobId,
      )!;
      jobMutGen.latestGeneration = 2;
      ctx.store.putSharedRun(runMutGen);
      const staleGenReport = makeSignedC2Report({
        keyPair: vk,
        job: alloc1.job,
        generation: alloc1.generation,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken: t1,
        claimNonce: n1,
        nowMs: ctx.clock.now().getTime(),
        inputBundleDigest: bundleDigest,
      });
      const staleHttp = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        staleGenReport,
      );
      const staleMcp = await ctx.callMcp(
        mcpClient,
        'postbox_shared_verification_report',
        staleGenReport,
      );
      expect(staleHttp.status).toBe(409);
      expect(staleHttp.body.code).toBe('STALE_ASSIGNMENT');
      expect(staleMcp.isError).toBe(true);
      expect(staleMcp.body.code).toBe('STALE_ASSIGNMENT');

      // Attempt actual positive work outcome gate (completed) -> DEPENDENCY_BLOCKED.
      const workLeaseToken = 'W'.repeat(43);
      const runGate = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runGate.coordination!.assignments.push({
        assignmentId: 'assign-gate-work',
        kind: 'work',
        runId: 'run-c1b',
        scopeId: 'scope',
        taskId: 'task-1',
        attempt: 0,
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: session.sessionId,
        generation: session.generation,
        memberId: 'member-producer',
        workspaceId: 'ws-a',
        tokenHash: sha256(workLeaseToken),
        processInstanceId: 'proc-gate-work',
        leaseRevision: 0,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        state: 'active',
        requiredChecks: ['synthetic.check', 'synthetic.pending'],
        sourceDigest: ctx.fx.sourceDigest1,
        createdAt: ctx.clock.now().toISOString(),
        updatedAt: ctx.clock.now().toISOString(),
        invitationMessageId: 'inv-gate-work',
      });
      ctx.store.putSharedRun(runGate);
      const outBlocked = await ctx.callHttp('/v1/shared/outcomes', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-out',
        runId: 'run-c1b',
        sessionId: session.sessionId,
        generation: session.generation,
        processInstanceId: 'proc-gate-work',
        taskId: 'task-1',
        assignmentId: 'assign-gate-work',
        attempt: 0,
        token: workLeaseToken,
        outcome: 'completed',
        note: 'attempt positive gate',
        sourceDigest: ctx.fx.sourceDigest1,
        evidenceDigest: sha256('ev-g-out'),
        checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: sha256('ev-g-c1') }],
        artifacts: [
          {
            uri: 'https://example.invalid/source',
            digest: ctx.fx.sourceDigest1,
            shareWithTaskIds: ['task-1'],
            kind: 'source',
          },
          {
            uri: 'https://example.invalid/ev-out',
            digest: sha256('ev-g-out'),
            shareWithTaskIds: ['task-1'],
            kind: 'evidence',
          },
          {
            uri: 'https://example.invalid/ev-c1',
            digest: sha256('ev-g-c1'),
            shareWithTaskIds: ['task-1'],
            kind: 'evidence',
          },
        ],
      });
      expect(outBlocked.status).toBe(409);
      expect(outBlocked.body.code).toBe('DEPENDENCY_BLOCKED');

      // Attempt actual positive QA_PASS gate -> DEPENDENCY_BLOCKED.
      await ctx.callHttp('/v1/shared/grants/put', ctx.qaToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-qa-gp',
        scopeId: 'scope',
        poolId: 'pool-qa',
        expectedRevision: 0,
        roles: ['qa'],
        capabilities: ['typescript', 'qa'],
        workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        verificationGrant: grant,
      });
      const regQa = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-qa-reg',
        scopeId: 'scope',
        hostId: 'host-qa',
        agentId: 'agent-qa',
        bootId: 'boot-qa',
        roles: ['qa'],
        capabilities: ['typescript', 'qa'],
        workspaceIds: ['ws-qa'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
      });
      const qaSession = regQa.body as { sessionId: string; generation: number };
      const qaLeaseToken = 'Q'.repeat(43);
      const runQaGate = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runQaGate.coordination!.assignments.push({
        assignmentId: 'assign-gate-qa',
        kind: 'qa',
        runId: 'run-c1b',
        scopeId: 'scope',
        attempt: 0,
        reviewedIntegrationSha: ctx.fx.qaShaA,
        credentialId: 'cred-qa',
        userId: 'user-qa',
        poolId: 'pool-qa',
        hostId: 'host-qa',
        agentId: 'agent-qa',
        sessionId: qaSession.sessionId,
        generation: qaSession.generation,
        memberId: 'member-qa',
        workspaceId: 'ws-qa',
        tokenHash: sha256(qaLeaseToken),
        processInstanceId: 'proc-gate-qa',
        leaseRevision: 0,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        state: 'active',
        requiredChecks: ['synthetic.check', 'synthetic.qa.other'],
        createdAt: ctx.clock.now().toISOString(),
        updatedAt: ctx.clock.now().toISOString(),
        invitationMessageId: 'inv-gate-qa',
      });
      ctx.store.putSharedRun(runQaGate);
      const qaBlocked = await ctx.callHttp('/v1/shared/qa/verdicts', ctx.qaToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-qa',
        runId: 'run-c1b',
        sessionId: qaSession.sessionId,
        generation: qaSession.generation,
        processInstanceId: 'proc-gate-qa',
        assignmentId: 'assign-gate-qa',
        token: qaLeaseToken,
        attempt: 0,
        reviewedIntegrationSha: ctx.fx.qaShaA,
        headSha: ctx.fx.qaShaA,
        observedTreeSha: ctx.fx.qaTreeA,
        worktreeDirty: false,
        verdict: 'QA_PASS',
        criteriaChecks: [{ criterion: 'works', passed: true }],
        commandEvidence: [{ command: 'check', exitCode: 0 }],
        findings: [],
      });
      expect(qaBlocked.status, JSON.stringify(qaBlocked.body)).toBe(409);
      expect(qaBlocked.body.code).toBe('DEPENDENCY_BLOCKED');

      // Attempt actual positive review SHIP gate -> DEPENDENCY_BLOCKED.
      await ctx.callHttp('/v1/shared/grants/put', ctx.reviewerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-rev-gp',
        scopeId: 'scope',
        poolId: 'pool-b',
        expectedRevision: 0,
        roles: ['reviewer'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-b', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        verificationGrant: grant,
      });
      const regRev = await ctx.callHttp('/v1/shared/hosts/register', ctx.reviewerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-rev-reg',
        scopeId: 'scope',
        hostId: 'host-b',
        agentId: 'agent-b',
        bootId: 'boot-b',
        roles: ['reviewer'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-b'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
      });
      const revSession = regRev.body as { sessionId: string; generation: number };
      ctx.store.updateTask({ ...ctx.store.getTask(ctx.tenantId, 'task-1')!, state: 'completed' });
      const runRevGate = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      runRevGate.coordination!.outcomes.push({
        taskId: 'task-1',
        attempt: 0,
        assignmentId: 'assign-gate-work',
        outcome: 'completed',
        sourceDigest: ctx.fx.sourceDigest1,
        evidenceDigest: sha256('ev-g-out'),
        checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: sha256('ev-g-c1') }],
        checksDigest: sha256('chks-g'),
        artifacts: [
          {
            uri: 'https://example.invalid/source',
            digest: ctx.fx.sourceDigest1,
            shareWithTaskIds: ['task-1'],
            kind: 'source',
          },
          {
            uri: 'https://example.invalid/ev-out',
            digest: sha256('ev-g-out'),
            shareWithTaskIds: ['task-1'],
            kind: 'evidence',
          },
          {
            uri: 'https://example.invalid/ev-c1',
            digest: sha256('ev-g-c1'),
            shareWithTaskIds: ['task-1'],
            kind: 'evidence',
          },
        ],
        completedAt: ctx.clock.now().toISOString(),
      });
      const revLeaseToken = 'B'.repeat(43);
      runRevGate.coordination!.assignments.push({
        assignmentId: 'assign-gate-rev',
        kind: 'review',
        runId: 'run-c1b',
        scopeId: 'scope',
        taskId: 'task-1',
        attempt: 0,
        credentialId: 'cred-reviewer',
        userId: 'user-reviewer',
        poolId: 'pool-b',
        hostId: 'host-b',
        agentId: 'agent-b',
        sessionId: revSession.sessionId,
        generation: revSession.generation,
        memberId: 'member-reviewer',
        workspaceId: 'ws-b',
        tokenHash: sha256(revLeaseToken),
        processInstanceId: 'proc-gate-rev',
        leaseRevision: 0,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        renewBy: new Date(ctx.clock.now().getTime() + 30_000).toISOString(),
        noProgressDeadlineAt: new Date(ctx.clock.now().getTime() + 60_000).toISOString(),
        continuousDeadlineAt: new Date(ctx.clock.now().getTime() + 120_000).toISOString(),
        state: 'active',
        requiredChecks: ['synthetic.check'],
        sourceDigest: ctx.fx.sourceDigest1,
        checksDigest: sha256('chks-g'),
        createdAt: ctx.clock.now().toISOString(),
        updatedAt: ctx.clock.now().toISOString(),
        invitationMessageId: 'inv-gate-rev',
      });
      ctx.store.putSharedRun(runRevGate);
      const revBlocked = await ctx.callHttp('/v1/shared/reviews', ctx.reviewerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-g',
        requestId: 'req-gate-rev',
        runId: 'run-c1b',
        sessionId: revSession.sessionId,
        generation: revSession.generation,
        processInstanceId: 'proc-gate-rev',
        taskId: 'task-1',
        assignmentId: 'assign-gate-rev',
        attempt: 0,
        token: revLeaseToken,
        sourceDigest: ctx.fx.sourceDigest1,
        evidenceDigest: sha256('ev-g-rev'),
        decision: 'SHIP',
        feedback: 'attempt ship while partial pass',
      });
      expect(revBlocked.status).toBe(409);
      expect(revBlocked.body.code).toBe('DEPENDENCY_BLOCKED');
    } finally {
      await ctx.close();
    }
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s C2 review-2 receipt freshness controls',
  (kind) => {
    async function setupFreshnessJob(
      ctx: Awaited<ReturnType<typeof openC2Harness>>,
      suffix: string,
      nowMs: number,
      options: { ttlMs?: number; bundleSeed?: string; checkId?: string } = {},
    ) {
      const ttlMs = options.ttlMs ?? 120_000;
      const bundleDigest = sha256(options.bundleSeed ?? 'bundle-fresh-' + suffix);
      const checkId = options.checkId ?? ctx.defaultManifestCheck.checkId;
      const pinned = ctx.defaultPolicy.checks[checkId]!;
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId,
            profileVersion: pinned.profileVersion,
            profileDigest: pinned.profileDigest,
            inputsDigest: pinned.inputsDigest,
            transferKey: 'bundle-key-' + suffix,
          },
          ctx.defaultPolicy,
        ),
      );
      seedC2BundleRecord(ctx, created.job, bundleDigest);
      const leaseToken = suffix.padEnd(43, 'L').slice(0, 43);
      const claimNonce = suffix.padEnd(43, 'N').slice(0, 43);
      const alloc = await ctx.shared.allocateVerificationJobGeneration({
        runId: 'run-c1b',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        leaseId: 'lease-fresh-' + suffix,
        credentialId: 'cred-worker',
        userId: 'user-worker',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        sessionId: ctx.workerSession.sessionId,
        sessionGeneration: ctx.workerSession.generation,
        processInstanceId: 'proc-fresh-' + suffix,
        tokenHash: sha256(leaseToken),
        claimNonceHash: sha256(claimNonce),
        leaseExpiresAt: new Date(nowMs + ttlMs).toISOString(),
        renewBy: new Date(nowMs + Math.floor(ttlMs / 2)).toISOString(),
        noProgressDeadlineAt: new Date(nowMs + ttlMs).toISOString(),
        continuousDeadlineAt: new Date(nowMs + ttlMs * 2).toISOString(),
        probeDigest: DIGEST_PROBE,
        environmentId: ctx.derivedEnvForJob(created.job),
        attemptFingerprint: sha256('fp-fresh-' + suffix),
      });
      return { ...alloc, leaseToken, claimNonce, bundleDigest };
    }

    it('rejects unordered and zero-length reprobe intervals without mutating state', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const t0 = ctx.clock.now().getTime();
        const job = await setupFreshnessJob(ctx, 'Unord1', t0);

        // (1) Review #1 repro: probedAt=now+4s, expiresAt=now+1s, issuedAt=now+4s.
        const reversed = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: job.job,
          generation: job.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: job.leaseToken,
          claimNonce: job.claimNonce,
          nowMs: t0,
          issuedAt: new Date(t0 + 4_000).toISOString(),
          requestId: 'req-fresh-reversed',
          inputBundleDigest: job.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0 + 4_000).toISOString(),
            expiresAt: new Date(t0 + 1_000).toISOString(),
          },
        });
        const r1 = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, reversed);
        expect(r1.status).toBe(409);

        // Zero-length interval: expiresAt === probedAt.
        const zeroLen = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: job.job,
          generation: job.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: job.leaseToken,
          claimNonce: job.claimNonce,
          nowMs: t0,
          issuedAt: new Date(t0).toISOString(),
          requestId: 'req-fresh-zerolen',
          inputBundleDigest: job.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0).toISOString(),
            expiresAt: new Date(t0).toISOString(),
          },
        });
        const r2 = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, zeroLen);
        expect(r2.status).toBe(409);

        // No writes on rejection.
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === job.job.jobId,
        )!;
        expect(afterJob.state).toBe('leased');
        expect(afterJob.generations[0]!.state).toBe('active');
        expect(afterRun.coordination!.verificationEvidence ?? []).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    });

    it('rejects incoherent signed issuedAt timestamps before generation/probe or in the future', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const t0 = ctx.clock.now().getTime();
        const job = await setupFreshnessJob(ctx, 'Issued1', t0);

        // Advance clock so genCreatedAt (t0) < probedAt (t0 + 2s) allows testing issuedAt between them.
        ctx.clock.advanceMs(2_000);
        const now = ctx.clock.now().getTime();

        const cases = [
          {
            reqId: 'req-issued-before-gen',
            issuedAt: new Date(t0 - 60_000).toISOString(),
            probedAt: new Date(now).toISOString(),
          },
          {
            reqId: 'req-issued-before-probe',
            issuedAt: new Date(now - 1_000).toISOString(),
            probedAt: new Date(now).toISOString(),
          },
          {
            reqId: 'req-issued-plus-1day',
            issuedAt: new Date(now + 86_400_000).toISOString(),
            probedAt: new Date(now).toISOString(),
          },
          {
            reqId: 'req-issued-beyond-skew',
            issuedAt: new Date(now + 6_000).toISOString(),
            probedAt: new Date(now).toISOString(),
          },
        ];

        for (const tc of cases) {
          const rep = makeSignedC2Report({
            keyPair: ctx.verifierKey,
            job: job.job,
            generation: job.generation,
            sessionId: ctx.workerSession.sessionId,
            sessionGeneration: ctx.workerSession.generation,
            leaseToken: job.leaseToken,
            claimNonce: job.claimNonce,
            nowMs: now,
            issuedAt: tc.issuedAt,
            requestId: tc.reqId,
            inputBundleDigest: job.bundleDigest,
            reprobeOverrides: {
              probedAt: tc.probedAt,
              expiresAt: new Date(now + 60_000).toISOString(),
            },
          });
          const res = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep);
          expect(res.status, tc.reqId).toBe(409);
        }

        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === job.job.jobId,
        )!;
        expect(afterJob.state).toBe('leased');
        expect(afterJob.generations[0]!.state).toBe('active');
        expect(afterRun.coordination!.verificationEvidence ?? []).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    });

    it('enforces the #79 300s max reprobe TTL while allowing exact max-TTL and fresh probes on renewed sessions', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const t0 = ctx.clock.now().getTime();
        const jobMaxTtl = await setupFreshnessJob(ctx, 'MaxTtl1', t0, { ttlMs: 420_000 });
        const jobOverTtl = await setupFreshnessJob(ctx, 'OverTtl1', t0, {
          ttlMs: 420_000,
          checkId: 'synthetic.pending',
        });

        // Keep session alive via real heartbeats while advancing to T+299s.
        for (let i = 1; i <= 9; i++) {
          ctx.clock.advanceMs(30_000);
          await ctx.shared.execute('heartbeat', ctx.workerToken, {
            contractVersion: '1.0',
            correlationId: 'corr-hb',
            requestId: 'req-hb-a-' + i,
            scopeId: 'scope',
            sessionId: ctx.workerSession.sessionId,
            generation: ctx.workerSession.generation,
            activity: 'verifying',
            readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
          });
        }
        ctx.clock.advanceMs(29_000);
        const t299 = ctx.clock.now().getTime();
        expect(t299 - t0).toBe(299_000);

        // Exact #79 max-TTL (300_000ms) probed at T and still unexpired at T+299s succeeds.
        const exactMaxReport = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobMaxTtl.job,
          generation: jobMaxTtl.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobMaxTtl.leaseToken,
          claimNonce: jobMaxTtl.claimNonce,
          nowMs: t299,
          issuedAt: new Date(t299).toISOString(),
          requestId: 'req-exact-max-ttl',
          inputBundleDigest: jobMaxTtl.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0).toISOString(),
            expiresAt: new Date(t0 + 300_000).toISOString(),
          },
        });
        const rExact = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          exactMaxReport,
        );
        expect(rExact.status).toBe(200);
        expect(rExact.body.state).toBe('passed');

        // Advance to T+301s and renew host session.
        ctx.clock.advanceMs(2_000);
        const t301 = ctx.clock.now().getTime();
        expect(t301 - t0).toBe(301_000);
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb',
          requestId: 'req-hb-301',
          scopeId: 'scope',
          sessionId: ctx.workerSession.sessionId,
          generation: ctx.workerSession.generation,
          activity: 'verifying',
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });

        // (3) Overlong probe from T claiming expiry T+360s (>300s max TTL) must reject.
        const overlong = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobOverTtl.job,
          generation: jobOverTtl.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobOverTtl.leaseToken,
          claimNonce: jobOverTtl.claimNonce,
          nowMs: t301,
          issuedAt: new Date(t301).toISOString(),
          requestId: 'req-overlong-ttl',
          inputBundleDigest: jobOverTtl.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0).toISOString(),
            expiresAt: new Date(t0 + 360_000).toISOString(),
          },
        });
        const rOver = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          overlong,
        );
        expect(rOver.status).toBe(409);

        // Normal 300s probe from T is expired at T+301s and must reject.
        const expiredNormal = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobOverTtl.job,
          generation: jobOverTtl.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobOverTtl.leaseToken,
          claimNonce: jobOverTtl.claimNonce,
          nowMs: t301,
          issuedAt: new Date(t301).toISOString(),
          requestId: 'req-expired-normal-ttl',
          inputBundleDigest: jobOverTtl.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0).toISOString(),
            expiresAt: new Date(t0 + 300_000).toISOString(),
          },
        });
        const rExp = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          expiredNormal,
        );
        expect(rExp.status).toBe(409);

        // Verify no premature close on rejections.
        const midRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const midJob = midRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === jobOverTtl.job.jobId,
        )!;
        expect(midJob.state).toBe('leased');

        // Fresh probe at T+301s succeeds.
        const fresh = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobOverTtl.job,
          generation: jobOverTtl.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobOverTtl.leaseToken,
          claimNonce: jobOverTtl.claimNonce,
          nowMs: t301,
          issuedAt: new Date(t301).toISOString(),
          requestId: 'req-fresh-301',
          inputBundleDigest: jobOverTtl.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t301).toISOString(),
            expiresAt: new Date(t301 + 60_000).toISOString(),
          },
        });
        const rFresh = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, fresh);
        expect(rFresh.status).toBe(200);
        expect(rFresh.body.state).toBe('passed');
      } finally {
        await ctx.close();
      }
    });

    it('preserves coherent replay past reprobe expiry and signed negative handling without readiness', async () => {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx);
        const t0 = ctx.clock.now().getTime();
        const jobPass = await setupFreshnessJob(ctx, 'SeqPass', t0, { ttlMs: 180_000 });
        const jobNeg = await setupFreshnessJob(ctx, 'SeqNeg1', t0, {
          ttlMs: 180_000,
          checkId: 'synthetic.pending',
        });

        // Coherent generation(t0) -> probe(t0+1s) -> issuance(t0+2s).
        ctx.clock.advanceMs(2_000);
        const validPass = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobPass.job,
          generation: jobPass.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobPass.leaseToken,
          claimNonce: jobPass.claimNonce,
          nowMs: t0 + 2_000,
          issuedAt: new Date(t0 + 2_000).toISOString(),
          requestId: 'req-seq-pass',
          inputBundleDigest: jobPass.bundleDigest,
          reprobeOverrides: {
            probedAt: new Date(t0 + 1_000).toISOString(),
            expiresAt: new Date(t0 + 61_000).toISOString(),
          },
        });
        const rPass = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          validPass,
        );
        expect(rPass.status).toBe(200);
        expect(rPass.body.state).toBe('passed');

        // Advance past reprobe expiry (T+62s) while renewing host session; exact replay stays 200 replayed:true.
        ctx.clock.advanceMs(30_000);
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb',
          requestId: 'req-hb-r1',
          scopeId: 'scope',
          sessionId: ctx.workerSession.sessionId,
          generation: ctx.workerSession.generation,
          activity: 'verifying',
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        ctx.clock.advanceMs(30_000);
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb',
          requestId: 'req-hb-r2',
          scopeId: 'scope',
          sessionId: ctx.workerSession.sessionId,
          generation: ctx.workerSession.generation,
          activity: 'verifying',
          readiness: [],
        });
        const rReplay = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          validPass,
        );
        expect(rReplay.status).toBe(200);
        expect(rReplay.body.replayed).toBe(true);

        // Signed negative with unordered interval is rejected with no writes.
        const now = ctx.clock.now().getTime();
        const badNeg = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobNeg.job,
          generation: jobNeg.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobNeg.leaseToken,
          claimNonce: jobNeg.claimNonce,
          nowMs: now,
          issuedAt: new Date(now + 4_000).toISOString(),
          requestId: 'req-neg-unordered',
          inputBundleDigest: jobNeg.bundleDigest,
          resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
          reprobeOverrides: {
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            trusted: true,
            probedAt: new Date(now + 4_000).toISOString(),
            expiresAt: new Date(now + 1_000).toISOString(),
          },
        });
        const rBadNeg = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          badNeg,
        );
        expect(rBadNeg.status).toBe(409);

        // Coherent signed negative transitions to waiting_unavailable without creating readiness/passed.
        const goodNeg = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: jobNeg.job,
          generation: jobNeg.generation,
          sessionId: ctx.workerSession.sessionId,
          sessionGeneration: ctx.workerSession.generation,
          leaseToken: jobNeg.leaseToken,
          claimNonce: jobNeg.claimNonce,
          nowMs: now,
          issuedAt: new Date(now).toISOString(),
          requestId: 'req-neg-valid',
          inputBundleDigest: jobNeg.bundleDigest,
          resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
          reprobeOverrides: {
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            trusted: true,
            probedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 60_000).toISOString(),
          },
        });
        const rGoodNeg = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          goodNeg,
        );
        expect(rGoodNeg.status).toBe(200);
        expect(rGoodNeg.body.state).toBe('waiting_unavailable');
        const sess = ctx.store.getSharedSession(ctx.tenantId, ctx.workerSession.sessionId);
        expect(sess?.readiness ?? []).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    });
  },
);

describe.each(['memory', 'sqlite'] as const)(
  '%s C2a dispatch, capacity, suspect fencing, renew & HTTP/MCP parity',
  (kind) => {
    async function setupC2aHarness(
      options: { maxConcurrent?: number; includeVerifierKey?: boolean } = {},
    ) {
      const ctx = await openC2Harness(kind, {
        includeGrant: false,
        ...(options.includeVerifierKey === false ? { verifierKeys: [] } : {}),
      });
      const maxC = options.maxConcurrent ?? 2;
      const scopePut = await ctx.callHttp('/v1/shared/scopes/put', ctx.operatorToken, {
        ...scopeInput('c2a-scope-upd'),
        expectedRevision: 1,
        allowedPoolIds: ['pool-a', 'pool-b', 'pool-qa', 'pool-nogrant'],
        plannerPoolIds: ['pool-a'],
        requiredChecks: ['synthetic.check'],
        qaStage: 'required',
        maxConcurrent: maxC,
        verificationPolicy: {
          policyVersion: '1.0',
          checks: Object.fromEntries(
            Object.entries(ctx.defaultPolicy.checks).map(([k, v]) => [
              k,
              {
                profileVersion: v.profileVersion,
                profileDigest: v.profileDigest,
                ...(v.inputsDigest !== undefined ? { inputsDigest: v.inputsDigest } : {}),
              },
            ]),
          ),
          rules: [
            {
              id: 'base-work',
              match: { labels: ['synthetic'], roles: ['dev'] },
              requireChecks: ['synthetic.check', 'synthetic.pending'],
            },
          ],
        },
      });
      expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

      const profileDigests = Object.values(ctx.defaultPolicy.checks).map((c) => c.profileDigest);
      const grantPut = await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-c2a',
        requestId: 'c2a-grant-a',
        scopeId: 'scope',
        poolId: 'pool-a',
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: maxC,
        enabled: true,
        verificationGrant: makeVerificationGrant({ profileDigests }),
      });
      expect(grantPut.status, JSON.stringify(grantPut.body)).toBe(200);

      const makeOffer = (
        checkId: string,
        nowMs: number,
        overrides: Record<string, unknown> = {},
      ) => {
        const pin = ctx.defaultPolicy.checks[checkId]!;
        return {
          scopeId: 'scope',
          checkId,
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
          inputsDigest: pin.inputsDigest,
          requiredCapabilities: ['typescript'],
          probeDigest: sha256('probe-' + checkId + '-' + nowMs),
          probedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 120_000).toISOString(),
          ...overrides,
        };
      };

      const t0 = ctx.clock.now().getTime();
      const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-c2a',
        requestId: 'c2a-reg-a',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-a',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: maxC,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: [makeOffer('synthetic.check', t0), makeOffer('synthetic.pending', t0)],
      });
      expect(reg.status, JSON.stringify(reg.body)).toBe(200);
      const session = reg.body as { sessionId: string; generation: number };

      return { ctx, session, makeOffer };
    }

    it('supports full HTTP/MCP parity across inbox, claim, renew, and report with zero auto-verdict', async () => {
      const { ctx, session } = await setupC2aHarness();
      try {
        seedC2Run(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-c2a-parity',
            },
            ctx.defaultPolicy,
          ),
        );
        const bundleDigest = sha256('bundle-c2a-parity');
        seedC2BundleRecord(ctx, created.job, bundleDigest);

        const mcp = await ctx.mcpFor(ctx.workerToken);
        const inboxReq = {
          contractVersion: '1.0',
          correlationId: 'corr-c2a-in',
          requestId: 'req-c2a-in',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
        };
        const httpInbox = await ctx.callHttp(
          '/v1/shared/verification/inbox',
          ctx.workerToken,
          inboxReq,
        );
        const mcpInbox = await ctx.callMcp(mcp, 'postbox_shared_verification_inbox', inboxReq);
        expect(httpInbox.status).toBe(200);
        expect(mcpInbox.isError).toBe(false);
        expect(mcpInbox.body).toEqual(httpInbox.body);
        expect((httpInbox.body.items as Array<{ jobId: string }>).map((i) => i.jobId)).toEqual([
          created.job.jobId,
        ]);

        // Claim via MCP.
        const mcpClaim = await ctx.callMcp(mcp, 'postbox_shared_verification_claim', {
          contractVersion: '1.0',
          correlationId: 'corr-c2a-cl',
          requestId: 'req-c2a-cl-mcp',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-c2a-1',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
        });
        expect(mcpClaim.isError, JSON.stringify(mcpClaim.body)).toBe(false);
        const lease = mcpClaim.body as {
          generation: number;
          leaseId: string;
          token: string;
          claimNonce: string;
          environmentId: string;
          leaseRevision: number;
          renewSequence: number;
        };

        // Leased job is hidden from both HTTP and MCP inbox; second claim via HTTP fails 409.
        const httpInboxAfter = await ctx.callHttp(
          '/v1/shared/verification/inbox',
          ctx.workerToken,
          {
            ...inboxReq,
            requestId: 'req-c2a-in-after',
          },
        );
        expect(httpInboxAfter.body.items).toEqual([]);
        const httpDoubleClaim = await ctx.callHttp(
          '/v1/shared/verification/claim',
          ctx.workerToken,
          {
            contractVersion: '1.0',
            correlationId: 'corr-c2a-cl2',
            requestId: 'req-c2a-cl-http',
            runId: 'run-c1b',
            scopeId: 'scope',
            sessionId: session.sessionId,
            sessionGeneration: session.generation,
            processInstanceId: 'proc-c2a-2',
            jobId: created.job.jobId,
            expectedEligibilityGeneration: created.job.eligibilityGeneration,
          },
        );
        expect(httpDoubleClaim.status).toBe(409);

        // Renew via HTTP, reject stale replay via MCP.
        ctx.clock.advanceMs(10_000);
        const renewReq = {
          contractVersion: '1.0',
          correlationId: 'corr-c2a-ren',
          requestId: 'req-c2a-ren-1',
          runId: 'run-c1b',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-c2a-1',
          jobId: created.job.jobId,
          generation: lease.generation,
          leaseId: lease.leaseId,
          token: lease.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        };
        const httpRenew = await ctx.callHttp(
          '/v1/shared/verification/renew',
          ctx.workerToken,
          renewReq,
        );
        expect(httpRenew.status, JSON.stringify(httpRenew.body)).toBe(200);
        expect(httpRenew.body.leaseRevision).toBe(1);
        expect(httpRenew.body.renewSequence).toBe(1);

        const staleMcpRenew = await ctx.callMcp(mcp, 'postbox_shared_verification_renew', {
          ...renewReq,
          requestId: 'req-c2a-ren-stale',
        });
        expect(staleMcpRenew.isError).toBe(true);
        expect(staleMcpRenew.body.code).toBe('STALE_REVISION');

        // Report valid signed receipt via MCP.
        const currentRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const currentJob = currentRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!;
        const currentGen = currentJob.generations.find((g) => g.generation === lease.generation)!;
        const rep = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: currentJob,
          generation: currentGen,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: lease.token,
          claimNonce: lease.claimNonce,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: bundleDigest,
          requestId: 'req-c2a-rep-mcp',
        });
        const mcpRep = await ctx.callMcp(mcp, 'postbox_shared_verification_report', rep);
        expect(mcpRep.isError, JSON.stringify(mcpRep.body)).toBe(false);
        expect(mcpRep.body.state).toBe('passed');
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        expect(afterRun.coordination!.outcomes).toHaveLength(0);
      } finally {
        await ctx.close();
      }
    });

    it('fails closed on expired/withdrawn readiness offers and missing verifier key', async () => {
      const { ctx, session } = await setupC2aHarness();
      try {
        seedC2Run(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-c2a-ready',
            },
            ctx.defaultPolicy,
          ),
        );

        // Withdraw readiness via heartbeat -> inbox hides job, claim fails 409 DEPENDENCY_BLOCKED.
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb-wd',
          requestId: 'req-hb-wd',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          activity: 'verifying',
          readiness: [],
        });
        const wdInbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-wd-in',
          requestId: 'req-wd-in',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
        });
        expect(wdInbox.status).toBe(200);
        expect(wdInbox.body.items).toEqual([]);
        const wdClaim = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-wd-cl',
          requestId: 'req-wd-cl',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-wd',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
        });
        expect(wdClaim.status).toBe(409);
        expect(wdClaim.body.code).toBe('DEPENDENCY_BLOCKED');
      } finally {
        await ctx.close();
      }

      // Missing verifier key fails closed on inbox and claim.
      const noKey = await setupC2aHarness({ includeVerifierKey: false });
      try {
        seedC2Run(noKey.ctx);
        const created = await noKey.ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            noKey.ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: noKey.ctx.defaultManifestCheck.profileVersion,
              profileDigest: noKey.ctx.defaultManifestCheck.profileDigest,
              inputsDigest: noKey.ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-c2a-nokey',
            },
            noKey.ctx.defaultPolicy,
          ),
        );
        const nkInbox = await noKey.ctx.callHttp(
          '/v1/shared/verification/inbox',
          noKey.ctx.workerToken,
          {
            contractVersion: '1.0',
            correlationId: 'corr-nk-in',
            requestId: 'req-nk-in',
            scopeId: 'scope',
            sessionId: noKey.session.sessionId,
            sessionGeneration: noKey.session.generation,
          },
        );
        expect(nkInbox.status).toBe(200);
        expect(nkInbox.body.items).toEqual([]);
        const nkClaim = await noKey.ctx.callHttp(
          '/v1/shared/verification/claim',
          noKey.ctx.workerToken,
          {
            contractVersion: '1.0',
            correlationId: 'corr-nk-cl',
            requestId: 'req-nk-cl',
            runId: 'run-c1b',
            scopeId: 'scope',
            sessionId: noKey.session.sessionId,
            sessionGeneration: noKey.session.generation,
            processInstanceId: 'proc-nk',
            jobId: created.job.jobId,
            expectedEligibilityGeneration: created.job.eligibilityGeneration,
          },
        );
        expect(nkClaim.status).toBe(403);
      } finally {
        await noKey.ctx.close();
      }
    });

    it('shares capacity limits across assignments and verification jobs via heldCapacityUnits', async () => {
      // seedC2Run() holds 1 active work assignment unit on run-c1b, so maxConcurrent: 2 leaves 1 slot for a verification job.
      const { ctx, session } = await setupC2aHarness({ maxConcurrent: 2 });
      try {
        seedC2Run(ctx);
        const pinPending = ctx.defaultPolicy.checks['synthetic.pending']!;
        const job1 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-c2a-cap-1',
            },
            ctx.defaultPolicy,
          ),
        );
        const job2 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.pending',
              profileVersion: pinPending.profileVersion,
              profileDigest: pinPending.profileDigest,
              inputsDigest: pinPending.inputsDigest,
              transferKey: 'bundle-c2a-cap-2',
            },
            ctx.defaultPolicy,
          ),
        );
        const b1 = sha256('bundle-c2a-cap-1');
        seedC2BundleRecord(ctx, job1.job, b1);

        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-cap-1',
          requestId: 'req-cap-1',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-cap-1',
          jobId: job1.job.jobId,
          expectedEligibilityGeneration: job1.job.eligibilityGeneration,
        });
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);

        // Second check claim hits CAPACITY_EXCEEDED while job1 is active.
        const c2Blocked = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-cap-2',
          requestId: 'req-cap-2',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-cap-2',
          jobId: job2.job.jobId,
          expectedEligibilityGeneration: job2.job.eligibilityGeneration,
        });
        expect(c2Blocked.status).toBe(409);
        expect(c2Blocked.body.code).toBe('CAPACITY_EXCEEDED');

        // Complete job1 -> capacity freed -> job2 claim succeeds.
        const runNow = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const j1 = runNow.coordination!.verificationJobs!.find((j) => j.jobId === job1.job.jobId)!;
        const g1 = j1.generations[0]!;
        const rep1 = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: j1,
          generation: g1,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: c1.body.token as string,
          claimNonce: c1.body.claimNonce as string,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: b1,
          requestId: 'req-cap-rep-1',
        });
        expect(
          (await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep1)).status,
        ).toBe(200);

        const c2Ok = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-cap-2ok',
          requestId: 'req-cap-2ok',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-cap-2',
          jobId: job2.job.jobId,
          expectedEligibilityGeneration: job2.job.eligibilityGeneration,
        });
        expect(c2Ok.status, JSON.stringify(c2Ok.body)).toBe(200);
      } finally {
        await ctx.close();
      }
    });

    it('marks expired verification job leases suspect with quarantine in observeLeases, holds capacity, and rejects late renew/report', async () => {
      // seedC2Run() holds 1 active work assignment unit on run-c1b, so maxConcurrent: 2 leaves 1 slot for job1.
      const { ctx, session, makeOffer } = await setupC2aHarness({ maxConcurrent: 2 });
      try {
        seedC2Run(ctx);
        const pinPending = ctx.defaultPolicy.checks['synthetic.pending']!;
        const job1 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-c2a-susp-1',
            },
            ctx.defaultPolicy,
          ),
        );
        const job2 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.pending',
              profileVersion: pinPending.profileVersion,
              profileDigest: pinPending.profileDigest,
              inputsDigest: pinPending.inputsDigest,
              transferKey: 'bundle-c2a-susp-2',
            },
            ctx.defaultPolicy,
          ),
        );
        const b1 = sha256('bundle-c2a-susp-1');
        seedC2BundleRecord(ctx, job1.job, b1);

        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-susp-1',
          requestId: 'req-susp-1',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-susp-1',
          jobId: job1.job.jobId,
          expectedEligibilityGeneration: job1.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);
        const priorEligGen = job1.job.eligibilityGeneration;

        // Keep producer session/assignment alive so only the verification job lease expires.
        const keepAliveUntil = new Date(ctx.clock.now().getTime() + 300_000).toISOString();
        const prodNowIso = ctx.clock.now().toISOString();
        ctx.store.putSharedSession({
          tenantId: ctx.tenantId,
          scopeId: 'scope',
          sessionId: 'session-producer',
          generation: 1,
          credentialId: 'cred-producer',
          userId: 'user-producer',
          poolId: 'pool-producer',
          hostId: 'host-producer',
          agentId: 'agent-producer',
          bootId: 'boot-producer',
          roles: ['worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-producer'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          status: 'active',
          expiresAt: keepAliveUntil,
          actorId: 'actor-producer',
          activity: 'working',
          createdAt: prodNowIso,
          updatedAt: prodNowIso,
        });
        const preRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        ctx.store.putSharedRun({
          ...preRun,
          coordination: {
            ...preRun.coordination!,
            assignments: preRun.coordination!.assignments.map((a) =>
              a.assignmentId === 'assign-run-c1b-task-1-0'
                ? {
                    ...a,
                    leaseExpiresAt: keepAliveUntil,
                    renewBy: keepAliveUntil,
                    noProgressDeadlineAt: keepAliveUntil,
                    continuousDeadlineAt: keepAliveUntil,
                  }
                : a,
            ),
          },
        });

        // Keep host session alive with fresh readiness while advancing past 60s verification lease expiry.
        ctx.clock.advanceMs(30_000);
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb-s1',
          requestId: 'req-hb-s1',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          activity: 'verifying',
          readiness: [
            makeOffer('synthetic.check', ctx.clock.now().getTime()),
            makeOffer('synthetic.pending', ctx.clock.now().getTime()),
          ],
        });
        ctx.clock.advanceMs(31_000);
        await ctx.shared.execute('heartbeat', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-hb-s2',
          requestId: 'req-hb-s2',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          activity: 'verifying',
          readiness: [
            makeOffer('synthetic.check', ctx.clock.now().getTime()),
            makeOffer('synthetic.pending', ctx.clock.now().getTime()),
          ],
        });

        // Trigger observeLeases via real operator status operation.
        const st = await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-susp-st',
          runId: 'run-c1b',
        });
        expect(st.status).toBe(200);

        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const j1 = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === job1.job.jobId,
        )!;
        expect(j1.state).toBe('suspect');
        expect(j1.generations[0]!.state).toBe('suspect');
        expect(j1.eligibilityGeneration).toBe(priorEligGen + 1);
        const q = afterRun.coordination!.quarantines.find(
          (entry) => entry.assignmentId === `vjob:${job1.job.jobId}:g${c1.body.generation}`,
        );
        expect(q).toMatchObject({
          recordKind: 'verification_job',
          jobId: job1.job.jobId,
          generation: c1.body.generation,
          poolId: 'pool-a',
          hostId: 'host-a',
          workspaceId: 'ws-a',
        });

        // Capacity remains held by suspect generation -> job2 claim fails CAPACITY_EXCEEDED.
        const capHeld = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-susp-cap',
          requestId: 'req-susp-cap',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-susp-2',
          jobId: job2.job.jobId,
          expectedEligibilityGeneration: job2.job.eligibilityGeneration,
        });
        expect(capHeld.status).toBe(409);
        expect(capHeld.body.code).toBe('CAPACITY_EXCEEDED');

        // Late renew and report both fail closed with STALE_ASSIGNMENT.
        const lateRenew = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-susp-ren',
          requestId: 'req-susp-ren',
          runId: 'run-c1b',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-susp-1',
          jobId: job1.job.jobId,
          generation: c1.body.generation,
          leaseId: c1.body.leaseId,
          token: c1.body.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        });
        expect(lateRenew.status).toBe(409);
        expect(lateRenew.body.code).toBe('STALE_ASSIGNMENT');

        const lateRep = makeSignedC2Report({
          keyPair: ctx.verifierKey,
          job: j1,
          generation: j1.generations[0]!,
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          leaseToken: c1.body.token as string,
          claimNonce: c1.body.claimNonce as string,
          nowMs: ctx.clock.now().getTime(),
          inputBundleDigest: b1,
          requestId: 'req-susp-rep',
        });
        const lateRepRes = await ctx.callHttp(
          '/v1/shared/verification/report',
          ctx.workerToken,
          lateRep,
        );
        expect(lateRepRes.status).toBe(409);
        expect(lateRepRes.body.code).toBe('STALE_ASSIGNMENT');
      } finally {
        await ctx.close();
      }
    });
  },
);

describe.each(['memory', 'sqlite'] as const)('%s C2a review-1 regression controls', (kind) => {
  async function setupC2aReviewHarness(
    options: {
      maxConcurrent?: number;
      omitPolicyInputsDigest?: boolean;
      omitPolicyRequiredCapabilities?: boolean;
      manifestRequiredCapabilities?: string[];
      sessionCapabilities?: string[];
      grantCapabilities?: string[];
      extraCredentials?: SharedCredential[];
    } = {},
  ) {
    const baseManifest = makeSyntheticApprovedManifest({ checkId: 'synthetic.check' });
    const customManifest: ApprovedProfileManifest = options.manifestRequiredCapabilities
      ? { ...baseManifest, requiredCapabilities: options.manifestRequiredCapabilities }
      : baseManifest;
    const ctx = await openC2Harness(kind, {
      includeGrant: false,
      extraCredentials: options.extraCredentials,
      approvedProfileManifests: options.manifestRequiredCapabilities
        ? [
            customManifest,
            makeSyntheticApprovedManifest({ checkId: 'synthetic.pending' }),
            makeSyntheticApprovedManifest({ checkId: 'synthetic.qa.other' }),
          ]
        : undefined,
    });
    const maxC = options.maxConcurrent ?? 2;
    const scopePut = await ctx.callHttp('/v1/shared/scopes/put', ctx.operatorToken, {
      ...scopeInput('c2a-r1-scope'),
      expectedRevision: 1,
      allowedPoolIds: ['pool-a', 'pool-b', 'pool-qa', 'pool-nogrant'],
      plannerPoolIds: ['pool-a'],
      requiredChecks: ['synthetic.check'],
      qaStage: 'required',
      maxConcurrent: maxC,
      verificationPolicy: {
        policyVersion: '1.0',
        checks: Object.fromEntries(
          Object.entries(ctx.defaultPolicy.checks).map(([k, v]) => [
            k,
            {
              profileVersion: v.profileVersion,
              profileDigest: v.profileDigest,
              ...(!options.omitPolicyInputsDigest && v.inputsDigest !== undefined
                ? { inputsDigest: v.inputsDigest }
                : {}),
              ...(!options.omitPolicyRequiredCapabilities && options.manifestRequiredCapabilities
                ? { requiredCapabilities: options.manifestRequiredCapabilities }
                : {}),
            },
          ]),
        ),
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
        ],
      },
    });
    expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

    const grantCaps = options.grantCapabilities ?? ['typescript'];
    const sessCaps = options.sessionCapabilities ?? ['typescript'];
    const profileDigests = Object.values(ctx.defaultPolicy.checks).map((c) => c.profileDigest);
    const grantPut = await ctx.callHttp('/v1/shared/grants/put', ctx.workerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-c2a-r1',
      requestId: 'c2a-r1-grant',
      scopeId: 'scope',
      poolId: 'pool-a',
      expectedRevision: 0,
      roles: ['planner', 'worker'],
      capabilities: grantCaps,
      workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: maxC,
      enabled: true,
      verificationGrant: makeVerificationGrant({ profileDigests }),
    });
    expect(grantPut.status, JSON.stringify(grantPut.body)).toBe(200);

    const makeOffer = (checkId: string, nowMs: number, overrides: Record<string, unknown> = {}) => {
      const pin = ctx.defaultPolicy.checks[checkId]!;
      return {
        scopeId: 'scope',
        checkId,
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
        inputsDigest: pin.inputsDigest,
        requiredCapabilities: options.manifestRequiredCapabilities ?? ['typescript'],
        probeDigest: sha256('probe-r1-' + checkId + '-' + nowMs),
        probedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 120_000).toISOString(),
        ...overrides,
      };
    };

    const t0 = ctx.clock.now().getTime();
    const reg = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-c2a-r1',
      requestId: 'c2a-r1-reg',
      scopeId: 'scope',
      hostId: 'host-a',
      agentId: 'agent-a',
      bootId: 'boot-a',
      roles: ['planner', 'worker'],
      capabilities: sessCaps,
      workspaceIds: ['ws-a'],
      maxConcurrent: maxC,
      runnerType: 'cli',
      provider: 'fake',
      protocolCapabilities: ['verification-jobs-v1'],
      readiness: [
        makeOffer('synthetic.check', t0, { requiredCapabilities: sessCaps }),
        makeOffer('synthetic.pending', t0, { requiredCapabilities: sessCaps }),
      ],
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const session = reg.body as { sessionId: string; generation: number };

    return { ctx, session, makeOffer, customManifest };
  }

  function seedProducerSession(ctx: Awaited<ReturnType<typeof openC2Harness>>, ttlMs = 300_000) {
    const nowIso = ctx.clock.now().toISOString();
    const keepAliveUntil = new Date(ctx.clock.now().getTime() + ttlMs).toISOString();
    ctx.store.putSharedSession({
      tenantId: ctx.tenantId,
      scopeId: 'scope',
      sessionId: 'session-producer',
      generation: 1,
      credentialId: 'cred-producer',
      userId: 'user-producer',
      poolId: 'pool-producer',
      hostId: 'host-producer',
      agentId: 'agent-producer',
      bootId: 'boot-producer',
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaceIds: ['ws-producer'],
      maxConcurrent: 2,
      runnerType: 'cli',
      provider: 'fake',
      status: 'active',
      expiresAt: keepAliveUntil,
      actorId: 'actor-producer',
      activity: 'working',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const run = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
    ctx.store.putSharedRun({
      ...run,
      coordination: {
        ...run.coordination!,
        assignments: run.coordination!.assignments.map((a) =>
          a.assignmentId === 'assign-run-c1b-task-1-0'
            ? {
                ...a,
                leaseExpiresAt: keepAliveUntil,
                renewBy: keepAliveUntil,
                noProgressDeadlineAt: keepAliveUntil,
                continuousDeadlineAt: keepAliveUntil,
              }
            : a,
        ),
      },
    });
  }

  it('blocks reconciliation.blocked (opted_out/repository_revoked) across inbox/claim/renew/report/replay and hides stale task.attempt in inbox', async () => {
    const { ctx, session } = await setupC2aReviewHarness();
    try {
      seedC2Run(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-block',
          },
          ctx.defaultPolicy,
        ),
      );
      const bDigest = sha256('bundle-r1-block');
      seedC2BundleRecord(ctx, created.job, bDigest);

      for (const reason of ['opted_out', 'repository_revoked'] as const) {
        const r = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        ctx.store.putSharedRun({
          ...r,
          reconciliation: { blocked: reason, decisions: {} },
        });
        const inboxRes = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-blk-' + reason,
          requestId: 'req-blk-in-' + reason,
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
        });
        expect(inboxRes.status).toBe(200);
        expect(inboxRes.body.items).toEqual([]);

        const claimRes = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-blk-cl-' + reason,
          requestId: 'req-blk-cl-' + reason,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-blk',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
        });
        expect(claimRes.status, reason).toBeGreaterThanOrEqual(400);
      }

      // Clear block, claim, then block mid-flight before renew/report.
      const rClear = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const { reconciliation: _rec, ...unblocked } = rClear;
      void _rec;
      ctx.store.putSharedRun(unblocked);
      const leased = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-blk-ok',
        requestId: 'req-blk-ok',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-blk',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      });
      expect(leased.status, JSON.stringify(leased.body)).toBe(200);

      const rRevoked = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      ctx.store.putSharedRun({
        ...rRevoked,
        reconciliation: { blocked: 'repository_revoked', decisions: {} },
      });
      const blockedRenew = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-blk-ren',
        requestId: 'req-blk-ren',
        runId: 'run-c1b',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-blk',
        jobId: created.job.jobId,
        generation: leased.body.generation,
        leaseId: leased.body.leaseId,
        token: leased.body.token,
        expectedLeaseRevision: 0,
        renewSequence: 1,
      });
      expect(blockedRenew.status).toBeGreaterThanOrEqual(400);

      const runNow = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const jobNow = runNow.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!;
      const rep = makeSignedC2Report({
        keyPair: ctx.verifierKey,
        job: jobNow,
        generation: jobNow.generations[0]!,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken: leased.body.token as string,
        claimNonce: leased.body.claimNonce as string,
        nowMs: ctx.clock.now().getTime(),
        inputBundleDigest: bDigest,
        requestId: 'req-blk-rep',
      });
      const blockedRep = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep);
      expect(blockedRep.status).toBeGreaterThanOrEqual(400);
      expect(
        ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!.coordination!.verificationEvidence ?? [],
      ).toEqual([]);

      // Unblock, accept report, then block again and verify replay also fails closed.
      const rUnblk2 = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const { reconciliation: _rec2, ...unblocked2 } = rUnblk2;
      void _rec2;
      ctx.store.putSharedRun(unblocked2);
      const repOk = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep);
      expect(repOk.status, JSON.stringify(repOk.body)).toBe(200);

      const rBlkReplay = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      ctx.store.putSharedRun({
        ...rBlkReplay,
        reconciliation: { blocked: 'opted_out', decisions: {} },
      });
      const mcp = await ctx.mcpFor(ctx.workerToken);
      const blkReplay = await ctx.callMcp(mcp, 'postbox_shared_verification_report', rep);
      expect(blkReplay.isError).toBe(true);

      // Stale task.attempt must be hidden from verification_inbox even when run is unblocked.
      const rUnblk3 = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const { reconciliation: _rec3, ...unblocked3 } = rUnblk3;
      void _rec3;
      ctx.store.putSharedRun(unblocked3);
      const staleJob = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.pending',
            profileVersion: ctx.defaultPolicy.checks['synthetic.pending']!.profileVersion,
            profileDigest: ctx.defaultPolicy.checks['synthetic.pending']!.profileDigest,
            inputsDigest: ctx.defaultPolicy.checks['synthetic.pending']!.inputsDigest,
            transferKey: 'bundle-r1-stale-att',
          },
          ctx.defaultPolicy,
        ),
      );
      expect(staleJob.job.state).toBe('pending');
      const task = ctx.store.getTask(ctx.tenantId, 'task-1')!;
      ctx.store.updateTask({ ...task, attempt: task.attempt + 1 });
      const staleInbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-stale-att',
        requestId: 'req-stale-att',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
      });
      expect(staleInbox.status).toBe(200);
      expect(staleInbox.body.items).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('enforces live B4 readiness on executed verification_report while preserving signed negatives and closed replay', async () => {
    const { ctx, session, makeOffer } = await setupC2aReviewHarness();
    try {
      seedC2Run(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-ready',
          },
          ctx.defaultPolicy,
        ),
      );
      const bDigest = sha256('bundle-r1-ready');
      seedC2BundleRecord(ctx, created.job, bDigest);

      const leased = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rdy-cl',
        requestId: 'req-rdy-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-rdy',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      });
      expect(leased.status).toBe(200);
      const runNow = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const jobNow = runNow.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!;
      const rep = makeSignedC2Report({
        keyPair: ctx.verifierKey,
        job: jobNow,
        generation: jobNow.generations[0]!,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        leaseToken: leased.body.token as string,
        claimNonce: leased.body.claimNonce as string,
        nowMs: ctx.clock.now().getTime(),
        inputBundleDigest: bDigest,
        requestId: 'req-rdy-rep',
      });

      // 1. Withdrawn readiness rejects executed pass.
      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rdy-w',
        requestId: 'req-rdy-w',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'verifying',
        readiness: [],
      });
      const withdrawnRes = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        rep,
      );
      expect(withdrawnRes.status).toBe(409);

      // 2. Draining session with fresh offer rejects executed pass.
      ctx.clock.advanceMs(1_000);
      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rdy-d',
        requestId: 'req-rdy-d',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'draining',
        readiness: [makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      const drainingRes = await ctx.callHttp(
        '/v1/shared/verification/report',
        ctx.workerToken,
        rep,
      );
      expect(drainingRes.status).toBe(409);

      // 3. Restored live offer accepts executed pass, and replay still works even after readiness withdraws.
      ctx.clock.advanceMs(1_000);
      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rdy-ok',
        requestId: 'req-rdy-ok',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'verifying',
        readiness: [makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      const okRes = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep);
      expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);

      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rdy-after',
        requestId: 'req-rdy-after',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'verifying',
        readiness: [],
      });
      const replayRes = await ctx.callHttp('/v1/shared/verification/report', ctx.workerToken, rep);
      expect(replayRes.status, JSON.stringify(replayRes.body)).toBe(200);
      expect(replayRes.body.replayed).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('binds manifest/job inputsDigest and requiredCapabilities into B4 even when optional policy fields are omitted', async () => {
    // Variant A: policy inputsDigest omitted from BOTH scope policy AND stored run effectiveVerificationPolicy.
    const vA = await setupC2aReviewHarness({ omitPolicyInputsDigest: true });
    try {
      const policyWithoutInputsDigest: EffectiveVerificationPolicy = structuredClone(
        vA.ctx.defaultPolicy,
      );
      delete policyWithoutInputsDigest.checks['synthetic.check']!.inputsDigest;
      seedC2Run(vA.ctx, { effectiveVerificationPolicy: policyWithoutInputsDigest });
      const storedRunA = vA.ctx.store.getSharedRun(vA.ctx.tenantId, 'run-c1b')!;
      expect(
        storedRunA.effectiveVerificationPolicy?.checks['synthetic.check']?.inputsDigest,
      ).toBeUndefined();
      const created = await vA.ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          vA.ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: vA.ctx.defaultManifestCheck.profileVersion,
            profileDigest: vA.ctx.defaultManifestCheck.profileDigest,
            inputsDigest: vA.ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-inp',
          },
          policyWithoutInputsDigest,
        ),
      );
      // Sanity check: genuine manifest/inputsDigest offer is accepted initially.
      const inboxValidA = await vA.ctx.callHttp(
        '/v1/shared/verification/inbox',
        vA.ctx.workerToken,
        {
          contractVersion: '1.0',
          correlationId: 'corr-inp-ok',
          requestId: 'req-inp-ok',
          scopeId: 'scope',
          sessionId: vA.session.sessionId,
          sessionGeneration: vA.session.generation,
        },
      );
      expect(inboxValidA.body.items).toHaveLength(1);
      vA.ctx.clock.advanceMs(1_000);
      await vA.ctx.shared.execute('heartbeat', vA.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-inp',
        requestId: 'req-inp',
        scopeId: 'scope',
        sessionId: vA.session.sessionId,
        generation: vA.session.generation,
        activity: 'idle',
        readiness: [
          vA.makeOffer('synthetic.check', vA.ctx.clock.now().getTime(), {
            probeDigest: sha256('wrong-inputs-probe'),
            inputsDigest: sha256('wrong-inputs-digest'),
          }),
        ],
      });
      const inboxA = await vA.ctx.callHttp('/v1/shared/verification/inbox', vA.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-inp-in',
        requestId: 'req-inp-in',
        scopeId: 'scope',
        sessionId: vA.session.sessionId,
        sessionGeneration: vA.session.generation,
      });
      expect(inboxA.body.items).toEqual([]);
      const claimA = await vA.ctx.callHttp('/v1/shared/verification/claim', vA.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-inp-cl',
        requestId: 'req-inp-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: vA.session.sessionId,
        sessionGeneration: vA.session.generation,
        processInstanceId: 'proc-inp',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      });
      expect(claimA.status).toBe(409);
    } finally {
      await vA.ctx.close();
    }

    // Variant B: policy requiredCapabilities omitted, manifest requires typescript, session/offer have [].
    const vB = await setupC2aReviewHarness({
      omitPolicyRequiredCapabilities: true,
      manifestRequiredCapabilities: ['typescript'],
      grantCapabilities: [],
      sessionCapabilities: [],
    });
    try {
      seedC2Run(vB.ctx);
      const created = await vB.ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          vB.ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: vB.customManifest.profileVersion,
            profileDigest: vB.customManifest.profileDigest,
            inputsDigest: vB.customManifest.inputsDigest,
            transferKey: 'bundle-r1-cap',
          },
          vB.ctx.defaultPolicy,
        ),
      );
      vB.ctx.clock.advanceMs(1_000);
      await vB.ctx.shared.execute('heartbeat', vB.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-cap',
        requestId: 'req-cap',
        scopeId: 'scope',
        sessionId: vB.session.sessionId,
        generation: vB.session.generation,
        activity: 'idle',
        readiness: [
          vB.makeOffer('synthetic.check', vB.ctx.clock.now().getTime(), {
            probeDigest: sha256('missing-caps-probe'),
            requiredCapabilities: [],
          }),
        ],
      });
      const inboxB = await vB.ctx.callHttp('/v1/shared/verification/inbox', vB.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-cap-in',
        requestId: 'req-cap-in',
        scopeId: 'scope',
        sessionId: vB.session.sessionId,
        sessionGeneration: vB.session.generation,
      });
      expect(inboxB.body.items).toEqual([]);
      const claimB = await vB.ctx.callHttp('/v1/shared/verification/claim', vB.ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-cap-cl',
        requestId: 'req-cap-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: vB.session.sessionId,
        sessionGeneration: vB.session.generation,
        processInstanceId: 'proc-cap',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      });
      expect(claimB.status).toBe(409);
    } finally {
      await vB.ctx.close();
    }
  });

  it('derives stable §3.8 environmentId server-side, rejects caller override, and excludes churned agent/session on failed environment', async () => {
    const { ctx, session, makeOffer } = await setupC2aReviewHarness();
    try {
      seedC2Run(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-env',
          },
          ctx.defaultPolicy,
        ),
      );
      // Caller-supplied environmentId override must be rejected.
      const overrideRes = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-env-ovr',
        requestId: 'req-env-ovr',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-env-1',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        environmentId: sha256('caller-forged-env'),
      });
      expect(overrideRes.status).toBe(400);

      const expectedEnvId = sha256(
        canonicalCrewPayload({
          hostId: 'host-a',
          poolId: 'pool-a',
          sandboxBoundaryId: ctx.defaultManifestCheck.isolation.sandboxBoundary,
          executorRef: ctx.defaultManifestCheck.executorRef,
          profileDigest: ctx.defaultManifestCheck.profileDigest,
          inputsDigest: ctx.defaultManifestCheck.inputsDigest,
        }),
      );
      // Mark expectedEnvId as failed; churn agentId/sessionId/probeDigest on SAME host/pool/pins.
      const runNow = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      ctx.store.putSharedRun({
        ...runNow,
        coordination: {
          ...runNow.coordination!,
          verificationJobs: runNow.coordination!.verificationJobs!.map((j) =>
            j.jobId === created.job.jobId
              ? {
                  ...j,
                  recovery: {
                    ...j.recovery,
                    failedEnvironments: [
                      {
                        environmentId: expectedEnvId,
                        failedAt: ctx.clock.now().toISOString(),
                        failedGeneration: 1,
                        failureReason: 'runtime_unavailable' as const,
                        failedProbeDigest: sha256('old-probe'),
                        failedAtRepairEpoch: 0,
                      },
                    ],
                  },
                }
              : j,
          ),
        },
      });
      const regChurn = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-env-churn',
        requestId: 'req-env-churn',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a-restarted',
        bootId: 'boot-a-2',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: [
          makeOffer('synthetic.check', ctx.clock.now().getTime(), {
            probeDigest: sha256('brand-new-probe'),
          }),
        ],
      });
      expect(regChurn.status).toBe(200);
      const churnSess = regChurn.body as { sessionId: string; generation: number };
      const churnInbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-env-in',
        requestId: 'req-env-in',
        scopeId: 'scope',
        sessionId: churnSess.sessionId,
        sessionGeneration: churnSess.generation,
      });
      expect(churnInbox.body.items).toEqual([]);
      const churnClaim = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-env-cl',
        requestId: 'req-env-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: churnSess.sessionId,
        sessionGeneration: churnSess.generation,
        processInstanceId: 'proc-env-2',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      });
      expect(churnClaim.status).toBe(409);
      expect(churnClaim.body.code).toBe('DEPENDENCY_BLOCKED');
    } finally {
      await ctx.close();
    }
  });

  it('supports operator recovery of suspect vjob quarantine (auth, stale rev, valid proof, requeue, duplicate, restart)', async () => {
    const { ctx, session, makeOffer } = await setupC2aReviewHarness({ maxConcurrent: 2 });
    try {
      seedC2Run(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-rec',
          },
          ctx.defaultPolicy,
        ),
      );
      const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-cl',
        requestId: 'req-rec-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-rec-1',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c1.status).toBe(200);
      seedProducerSession(ctx);
      ctx.clock.advanceMs(30_000);
      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-hb1',
        requestId: 'req-rec-hb1',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'verifying',
        readiness: [makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      ctx.clock.advanceMs(31_000);
      await ctx.shared.execute('heartbeat', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-hb2',
        requestId: 'req-rec-hb2',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        activity: 'verifying',
        readiness: [makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      const st = await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-st',
        runId: 'run-c1b',
      });
      expect(st.status).toBe(200);
      const qId = `vjob:${created.job.jobId}:g${c1.body.generation}`;
      const runRev = ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!;
      const priorElig = ctx.store
        .getSharedRun(ctx.tenantId, 'run-c1b')!
        .coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!.eligibilityGeneration;

      // Unauthorized caller rejected 403.
      const unauthRec = await ctx.callHttp('/v1/shared/recoveries', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-u',
        requestId: 'req-rec-u',
        runId: 'run-c1b',
        expectedRevision: runRev,
        assignmentId: qId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-proof'),
        note: 'unauth',
        expectedLeaseRevision: 0,
      });
      expect(unauthRec.status).toBe(403);

      // Stale lease revision rejected 409.
      const staleRec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-s',
        requestId: 'req-rec-s',
        runId: 'run-c1b',
        expectedRevision: runRev,
        assignmentId: qId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-proof'),
        note: 'stale',
        expectedLeaseRevision: 99,
      });
      expect(staleRec.status).toBe(409);
      expect(staleRec.body.code).toBe('STALE_REVISION');

      // Valid operator recovery fences gen, clears quarantine, releases capacity, requeues pending.
      const okRec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-ok',
        requestId: 'req-rec-ok',
        runId: 'run-c1b',
        expectedRevision: runRev,
        assignmentId: qId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-proof'),
        note: 'verified process stopped',
        expectedLeaseRevision: 0,
      });
      expect(okRec.status, JSON.stringify(okRec.body)).toBe(200);
      const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const afterJob = afterRun.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!;
      expect(afterJob.state).toBe('pending');
      expect(afterJob.generations[0]!.state).toBe('fenced');
      expect(afterJob.eligibilityGeneration).toBe(priorElig + 1);
      expect(afterJob.recovery.replacementsUsed).toBe(0);
      expect(afterRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(false);

      // Duplicate recovery with new requestId rejected.
      const dupRec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-dup',
        requestId: 'req-rec-dup',
        runId: 'run-c1b',
        expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
        assignmentId: qId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-proof'),
        note: 'duplicate',
        expectedLeaseRevision: afterJob.generations[0]!.leaseRevision,
      });
      expect(dupRec.status).toBe(409);
      expect(dupRec.body.code).toBe('STALE_ASSIGNMENT');

      if (kind === 'sqlite') {
        await ctx.closeApp();
        ctx.store.close();
        const reopened = new SqliteStore(ctx.dbPath);
        try {
          const reloadedRun = reopened.getSharedRun(ctx.tenantId, 'run-c1b')!;
          const reloadedJob = reloadedRun.coordination!.verificationJobs!.find(
            (j) => j.jobId === created.job.jobId,
          )!;
          expect(reloadedJob.state).toBe('pending');
          expect(reloadedJob.generations[0]!.state).toBe('fenced');
          expect(reloadedJob.eligibilityGeneration).toBe(priorElig + 1);
          expect(reloadedJob.recovery.replacementsUsed).toBe(0);
          expect(reloadedRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(
            false,
          );
        } finally {
          reopened.close();
        }
        return;
      }
    } finally {
      if (kind === 'memory') await ctx.close();
    }
  });

  it('enforces 026 FR-008 exact durable sealed replay on verification_claim and verification_renew across HTTP/MCP', async () => {
    const { ctx, session } = await setupC2aReviewHarness();
    try {
      seedC2Run(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-replay',
          },
          ctx.defaultPolicy,
        ),
      );
      const claimReq = {
        contractVersion: '1.0',
        correlationId: 'corr-rep-cl',
        requestId: 'req-rep-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-rep-1',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
      };
      const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, claimReq);
      expect(c1.status, JSON.stringify(c1.body)).toBe(200);
      // Stored replay entry must be sealed (no plaintext token or claimNonce).
      const storedClaim = ctx.store.getSharedRequest(
        ctx.tenantId,
        'cred-worker',
        'verification_claim',
        'req-rep-cl',
      );
      expect(storedClaim).toBeDefined();
      const serializedClaim = JSON.stringify(storedClaim!.response);
      expect(serializedClaim).not.toContain(c1.body.token as string);
      expect(serializedClaim).not.toContain(c1.body.claimNonce as string);

      // Exact retry returns identical token + claimNonce without allocating a second generation.
      const mcp = await ctx.mcpFor(ctx.workerToken);
      const cRetry = await ctx.callMcp(mcp, 'postbox_shared_verification_claim', claimReq);
      expect(cRetry.isError, JSON.stringify(cRetry.body)).toBe(false);
      expect(cRetry.body).toEqual(c1.body);
      expect(
        ctx.store
          .getSharedRun(ctx.tenantId, 'run-c1b')!
          .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!.generations,
      ).toHaveLength(1);

      // Changed payload with same requestId -> 409 CONFLICT.
      const cConflict = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        ...claimReq,
        processInstanceId: 'proc-rep-changed',
      });
      expect(cConflict.status).toBe(409);

      // Renew exact HTTP -> MCP replay returns identical view without advancing revision.
      const renewReq = {
        contractVersion: '1.0',
        correlationId: 'corr-rep-ren',
        requestId: 'req-rep-ren',
        runId: 'run-c1b',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-rep-1',
        jobId: created.job.jobId,
        generation: c1.body.generation,
        leaseId: c1.body.leaseId,
        token: c1.body.token,
        expectedLeaseRevision: 0,
        renewSequence: 1,
      };
      const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, renewReq);
      expect(r1.status, JSON.stringify(r1.body)).toBe(200);
      ctx.clock.advanceMs(5_000);
      const rRetry = await ctx.callMcp(mcp, 'postbox_shared_verification_renew', renewReq);
      expect(rRetry.isError, JSON.stringify(rRetry.body)).toBe(false);
      expect(rRetry.body).toEqual(r1.body);

      // Changed payload with SAME requestId -> 409 CONFLICT (does not advance to revision 2).
      const rConflict = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
        ...renewReq,
        expectedLeaseRevision: 1,
        renewSequence: 2,
      });
      expect(rConflict.status).toBe(409);
      const jobAfter = ctx.store
        .getSharedRun(ctx.tenantId, 'run-c1b')!
        .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!;
      expect(jobAfter.generations[0]!.leaseRevision).toBe(1);

      if (kind === 'sqlite') {
        seedProducerSession(ctx);
        await ctx.closeApp();
        ctx.store.close();
        const reopened = new SqliteStore(ctx.dbPath);
        const restarted = buildServices(
          ctx.config,
          reopened,
          ctx.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        const restartedApp = buildApp(restarted);
        const restartedUrl = await restartedApp.listen({ port: 0, host: '127.0.0.1' });
        await restarted.shared?.webhooks.stop();
        try {
          const callRestarted = async (path: string, body: unknown) => {
            const res = await fetch(restartedUrl + path, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + ctx.workerToken,
              },
              body: JSON.stringify(body),
            });
            return { status: res.status, body: (await res.json()) as Record<string, unknown> };
          };
          const reopenedClaim = await callRestarted('/v1/shared/verification/claim', claimReq);
          expect(reopenedClaim.status, JSON.stringify(reopenedClaim.body)).toBe(200);
          expect(reopenedClaim.body).toEqual(c1.body);
          const reopenedRenew = await callRestarted('/v1/shared/verification/renew', renewReq);
          expect(reopenedRenew.status, JSON.stringify(reopenedRenew.body)).toBe(200);
          expect(reopenedRenew.body).toEqual(r1.body);
        } finally {
          await restartedApp.close();
          reopened.close();
        }
        return;
      }
    } finally {
      if (kind === 'memory') await ctx.close();
    }
  });

  it('hides obsolete pending invitations and refuses to requeue drifted targets on recovery (integrationSha, qaChecks, reviewedSha) while keeping healthy control requeueable', async () => {
    // Subcase 1: QA RunGitState.integrationSha drifts A -> B.
    {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx, {
          qaAttempt: 0,
          qaState: 'in_qa',
          reviewedIntegrationSha: ctx.fx.qaShaA,
          reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
          integrationSha: ctx.fx.qaShaA,
        });
        const gpQa = await ctx.callHttp('/v1/shared/grants/put', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa',
          requestId: 'req-drift-qa-grant',
          scopeId: 'scope',
          poolId: 'pool-qa',
          expectedRevision: 0,
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 2,
          enabled: true,
          verificationGrant: makeVerificationGrant({
            profileDigests: Object.values(ctx.defaultPolicy.checks).map((c) => c.profileDigest),
          }),
        });
        expect(gpQa.status).toBe(200);
        const regQa = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa',
          requestId: 'req-drift-qa-reg',
          scopeId: 'scope',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          bootId: 'boot-qa',
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(),
        });
        expect(regQa.status).toBe(200);
        const qaSession = regQa.body as { sessionId: string; generation: number };

        const pendingCheck = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-drift-qa-1',
            },
            ctx.defaultPolicy,
          ),
        );
        const otherPending = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.qa.other',
              profileVersion: ctx.defaultManifestQaOther.profileVersion,
              profileDigest: ctx.defaultManifestQaOther.profileDigest,
              inputsDigest: ctx.defaultManifestQaOther.inputsDigest,
              transferKey: 'bundle-drift-qa-2',
            },
            ctx.defaultPolicy,
          ),
        );

        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-cl',
          requestId: 'req-drift-qa-cl',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: 'proc-drift-qa',
          jobId: pendingCheck.job.jobId,
          expectedEligibilityGeneration: pendingCheck.job.eligibilityGeneration,
          workspaceId: 'ws-qa',
        });
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);
        const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-rn',
          requestId: 'req-drift-qa-rn',
          runId: 'run-c1b',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: 'proc-drift-qa',
          jobId: pendingCheck.job.jobId,
          generation: c1.body.generation,
          leaseId: c1.body.leaseId,
          token: c1.body.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        });
        expect(r1.status, JSON.stringify(r1.body)).toBe(200);

        // Drift RunGitState.integrationSha from qaShaA -> qaShaB.
        const runGit = ctx.store.getRunGitState(ctx.tenantId, 'run-c1b')!;
        ctx.store.upsertRunGitState({ ...runGit, integrationSha: ctx.fx.qaShaB });

        // Obsolete pending invitation must be hidden BEFORE recovery.
        const inboxObsolete = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-in0',
          requestId: 'req-drift-qa-in0',
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
        });
        expect(inboxObsolete.status).toBe(200);
        expect(
          (inboxObsolete.body.items as Array<{ jobId: string }>).some(
            (i) => i.jobId === otherPending.job.jobId,
          ),
        ).toBe(false);

        // Expire renewed lease -> suspect, then recover with verified_stop.
        ctx.clock.advanceMs(
          Math.max(
            1,
            Date.parse(r1.body.leaseExpiresAt as string) + 1_000 - ctx.clock.now().getTime(),
          ),
        );
        const st = await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-st',
          runId: 'run-c1b',
        });
        expect(st.status).toBe(200);
        const qId = `vjob:${pendingCheck.job.jobId}:g${c1.body.generation}`;
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-rec',
          requestId: 'req-drift-qa-rec',
          runId: 'run-c1b',
          expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-drift-qa'),
          note: 'qa integrationSha drifted',
          expectedLeaseRevision: 1,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === pendingCheck.job.jobId,
        )!;
        expect(afterJob.generations[0]!.state).toBe('fenced');
        expect(afterJob.state).toBe('superseded');
        expect(afterRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(false);

        // Refresh QA session offer so inbox/claim fail solely because target drifted.
        const regQa2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-2',
          requestId: 'req-drift-qa-reg-2',
          scopeId: 'scope',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          bootId: 'boot-qa-2',
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        expect(regQa2.status).toBe(200);
        const qaSession2 = regQa2.body as { sessionId: string; generation: number };
        const inboxAfter = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-in1',
          requestId: 'req-drift-qa-in1',
          scopeId: 'scope',
          sessionId: qaSession2.sessionId,
          sessionGeneration: qaSession2.generation,
        });
        expect(inboxAfter.body.items).toEqual([]);
        const claimAfter = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qa-cl2',
          requestId: 'req-drift-qa-cl2',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: qaSession2.sessionId,
          sessionGeneration: qaSession2.generation,
          processInstanceId: 'proc-drift-qa-2',
          jobId: pendingCheck.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-qa',
        });
        expect(claimAfter.status).toBe(409);
      } finally {
        await ctx.close();
      }
    }

    // Subcase 2: QA qaChecks grows 2 -> 3.
    {
      const ctx = await openC2Harness(kind);
      try {
        seedC2Run(ctx, {
          qaAttempt: 0,
          qaState: 'in_qa',
          reviewedIntegrationSha: ctx.fx.qaShaA,
          reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
          integrationSha: ctx.fx.qaShaA,
        });
        const seededQac = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        seededQac.qaChecks = ['synthetic.check', 'synthetic.qa.other'];
        ctx.store.putSharedRun(seededQac);
        const gpQa = await ctx.callHttp('/v1/shared/grants/put', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac',
          requestId: 'req-drift-qac-grant',
          scopeId: 'scope',
          poolId: 'pool-qa',
          expectedRevision: 0,
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 2,
          enabled: true,
          verificationGrant: makeVerificationGrant({
            profileDigests: Object.values(ctx.defaultPolicy.checks).map((c) => c.profileDigest),
          }),
        });
        expect(gpQa.status).toBe(200);
        const regQa = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac',
          requestId: 'req-drift-qac-reg',
          scopeId: 'scope',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          bootId: 'boot-qa',
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(),
        });
        expect(regQa.status).toBe(200);
        const qaSession = regQa.body as { sessionId: string; generation: number };

        const job1 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-drift-qac-1',
            },
            ctx.defaultPolicy,
          ),
        );
        const job2 = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.qa.other',
              profileVersion: ctx.defaultManifestQaOther.profileVersion,
              profileDigest: ctx.defaultManifestQaOther.profileDigest,
              inputsDigest: ctx.defaultManifestQaOther.inputsDigest,
              transferKey: 'bundle-drift-qac-2',
            },
            ctx.defaultPolicy,
          ),
        );
        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-cl',
          requestId: 'req-drift-qac-cl',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: 'proc-drift-qac',
          jobId: job1.job.jobId,
          expectedEligibilityGeneration: job1.job.eligibilityGeneration,
          workspaceId: 'ws-qa',
        });
        expect(c1.status).toBe(200);
        const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-rn',
          requestId: 'req-drift-qac-rn',
          runId: 'run-c1b',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: 'proc-drift-qac',
          jobId: job1.job.jobId,
          generation: c1.body.generation,
          leaseId: c1.body.leaseId,
          token: c1.body.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        });
        expect(r1.status).toBe(200);

        // Grow qaChecks 2 -> 3.
        const runMut = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        runMut.qaChecks = ['synthetic.check', 'synthetic.qa.other', 'synthetic.pending'];
        ctx.store.putSharedRun(runMut);

        const inboxObsolete = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-in0',
          requestId: 'req-drift-qac-in0',
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
        });
        expect(
          (inboxObsolete.body.items as Array<{ jobId: string }>).some(
            (i) => i.jobId === job2.job.jobId,
          ),
        ).toBe(false);

        ctx.clock.advanceMs(
          Math.max(
            1,
            Date.parse(r1.body.leaseExpiresAt as string) + 1_000 - ctx.clock.now().getTime(),
          ),
        );
        await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-st',
          runId: 'run-c1b',
        });
        const qId = `vjob:${job1.job.jobId}:g${c1.body.generation}`;
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-rec',
          requestId: 'req-drift-qac-rec',
          runId: 'run-c1b',
          expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-drift-qac'),
          note: 'qaChecks drifted',
          expectedLeaseRevision: 1,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === job1.job.jobId,
        )!;
        expect(afterJob.generations[0]!.state).toBe('fenced');
        expect(afterJob.state).toBe('superseded');
        expect(afterRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(false);
        const regQa2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-2',
          requestId: 'req-drift-qac-reg-2',
          scopeId: 'scope',
          hostId: 'host-qa',
          agentId: 'agent-qa',
          bootId: 'boot-qa-2',
          roles: ['qa'],
          capabilities: ['typescript', 'qa'],
          workspaceIds: ['ws-qa'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        const qaSession2 = regQa2.body as { sessionId: string; generation: number };
        const inboxAfter = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-in1',
          requestId: 'req-drift-qac-in1',
          scopeId: 'scope',
          sessionId: qaSession2.sessionId,
          sessionGeneration: qaSession2.generation,
        });
        expect(inboxAfter.body.items).toEqual([]);
        const claimAfter = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-qac-cl2',
          requestId: 'req-drift-qac-cl2',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: qaSession2.sessionId,
          sessionGeneration: qaSession2.generation,
          processInstanceId: 'proc-drift-qac-2',
          jobId: job1.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-qa',
        });
        expect(claimAfter.status).toBe(409);
      } finally {
        await ctx.close();
      }
    }

    // Subcase 3: Work taskAttemptGit.reviewedSha drifts commit1 -> commit2.
    {
      const { ctx, session } = await setupC2aReviewHarness();
      try {
        seedC2Run(ctx, { includeAttemptGit: true });
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-drift-rev-1',
            },
            ctx.defaultPolicy,
          ),
        );
        const pendingOther = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.pending',
              profileVersion: ctx.defaultManifestPending.profileVersion,
              profileDigest: ctx.defaultManifestPending.profileDigest,
              inputsDigest: ctx.defaultManifestPending.inputsDigest,
              transferKey: 'bundle-drift-rev-2',
            },
            ctx.defaultPolicy,
          ),
        );
        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-cl',
          requestId: 'req-drift-rev-cl',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-drift-rev',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status).toBe(200);
        const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-rn',
          requestId: 'req-drift-rev-rn',
          runId: 'run-c1b',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-drift-rev',
          jobId: created.job.jobId,
          generation: c1.body.generation,
          leaseId: c1.body.leaseId,
          token: c1.body.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        });
        expect(r1.status).toBe(200);

        const attemptGit = ctx.store.getTaskAttemptGit(ctx.tenantId, 'run-c1b', 'task-1', 0)!;
        expect(attemptGit).toBeDefined();
        ctx.store.upsertTaskAttemptGit({ ...attemptGit, reviewedSha: ctx.fx.commit2 });

        const inboxObsolete = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-in0',
          requestId: 'req-drift-rev-in0',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
        });
        expect(
          (inboxObsolete.body.items as Array<{ jobId: string }>).some(
            (i) => i.jobId === pendingOther.job.jobId,
          ),
        ).toBe(false);

        ctx.clock.advanceMs(
          Math.max(
            1,
            Date.parse(r1.body.leaseExpiresAt as string) + 1_000 - ctx.clock.now().getTime(),
          ),
        );
        await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-st',
          runId: 'run-c1b',
        });
        const qId = `vjob:${created.job.jobId}:g${c1.body.generation}`;
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-rec',
          requestId: 'req-drift-rev-rec',
          runId: 'run-c1b',
          expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-drift-rev'),
          note: 'attempt reviewedSha drifted',
          expectedLeaseRevision: 1,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!;
        expect(afterJob.generations[0]!.state).toBe('fenced');
        expect(afterJob.state).toBe('superseded');
        expect(afterRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(false);

        const regW2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-2',
          requestId: 'req-drift-rev-reg-2',
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: 'boot-a-2',
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        const wSession2 = regW2.body as { sessionId: string; generation: number };
        const inboxAfter = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-in1',
          requestId: 'req-drift-rev-in1',
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
        });
        expect(inboxAfter.body.items).toEqual([]);
        const claimAfter = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-rev-cl2',
          requestId: 'req-drift-rev-cl2',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
          processInstanceId: 'proc-drift-rev-2',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(claimAfter.status).toBe(409);
      } finally {
        await ctx.close();
      }
    }

    // Subcase 4: Healthy control — unchanged target & remaining budget requeues pending and re-claims.
    {
      const { ctx, session } = await setupC2aReviewHarness();
      try {
        seedC2Run(ctx);
        seedProducerSession(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: 'bundle-drift-ctrl',
            },
            ctx.defaultPolicy,
          ),
        );
        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-cl',
          requestId: 'req-drift-ctrl-cl',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-drift-ctrl',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status).toBe(200);
        const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-rn',
          requestId: 'req-drift-ctrl-rn',
          runId: 'run-c1b',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: 'proc-drift-ctrl',
          jobId: created.job.jobId,
          generation: c1.body.generation,
          leaseId: c1.body.leaseId,
          token: c1.body.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        });
        expect(r1.status).toBe(200);
        ctx.clock.advanceMs(
          Math.max(
            1,
            Date.parse(r1.body.leaseExpiresAt as string) + 1_000 - ctx.clock.now().getTime(),
          ),
        );
        await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-st',
          runId: 'run-c1b',
        });
        const qId = `vjob:${created.job.jobId}:g${c1.body.generation}`;
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-rec',
          requestId: 'req-drift-ctrl-rec',
          runId: 'run-c1b',
          expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-drift-ctrl'),
          note: 'healthy recovery control',
          expectedLeaseRevision: 1,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        const afterJob = ctx.store
          .getSharedRun(ctx.tenantId, 'run-c1b')!
          .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!;
        expect(afterJob.state).toBe('pending');
        const regW2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-2',
          requestId: 'req-drift-ctrl-reg-2',
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: 'boot-a-2',
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        const wSession2 = regW2.body as { sessionId: string; generation: number };
        const inboxAfter = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-in1',
          requestId: 'req-drift-ctrl-in1',
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
        });
        expect(
          (inboxAfter.body.items as Array<{ jobId: string }>).filter(
            (i) => i.jobId === created.job.jobId,
          ),
        ).toHaveLength(1);
        const claimAfter = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-drift-ctrl-cl2',
          requestId: 'req-drift-ctrl-cl2',
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
          processInstanceId: 'proc-drift-ctrl-2',
          jobId: created.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(claimAfter.status, JSON.stringify(claimAfter.body)).toBe(200);
      } finally {
        await ctx.close();
      }
    }
  });

  it('consults durable replacement budget during verification job recovery (exhausted escalates, remaining requeues, superseded stays superseded)', async () => {
    const runCase = async (mode: 'exhausted' | 'remaining' | 'superseded') => {
      const { ctx, session } = await setupC2aReviewHarness();
      try {
        seedC2Run(ctx);
        seedProducerSession(ctx);
        const created = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: `bundle-budget-${mode}`,
            },
            ctx.defaultPolicy,
          ),
        );
        const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-cl`,
          requestId: `req-bud-${mode}-cl`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: `proc-bud-${mode}`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status).toBe(200);
        // Configure durable replacement budget state before expiry.
        const mutRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const mutJob = mutRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!;
        mutJob.recovery.maxReplacements = 1;
        mutJob.recovery.replacementsUsed = mode === 'exhausted' ? 1 : 0;
        if (mode === 'superseded') {
          mutJob.state = 'superseded';
        }
        ctx.store.putSharedRun(mutRun);

        ctx.clock.advanceMs(121_000);
        await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-st`,
          runId: 'run-c1b',
        });
        const qId = `vjob:${created.job.jobId}:g${c1.body.generation}`;
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-rec`,
          requestId: `req-bud-${mode}-rec`,
          runId: 'run-c1b',
          expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c1b')!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256(`stop-bud-${mode}`),
          note: `budget case ${mode}`,
          expectedLeaseRevision: 0,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
        const afterJob = afterRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === created.job.jobId,
        )!;
        expect(afterJob.generations[0]!.state).toBe('fenced');
        expect(afterRun.coordination!.quarantines.some((q) => q.assignmentId === qId)).toBe(false);
        expect(afterJob.recovery.maxReplacements).toBe(1);
        expect(afterJob.recovery.replacementsUsed).toBe(mode === 'exhausted' ? 1 : 0);

        const regW2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-r2`,
          requestId: `req-bud-${mode}-r2`,
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: `boot-bud-${mode}-2`,
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        const wSession2 = regW2.body as { sessionId: string; generation: number };
        const inboxAfter = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-in`,
          requestId: `req-bud-${mode}-in`,
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
        });
        const matchingItems = (inboxAfter.body.items as Array<{ jobId: string }>).filter(
          (i) => i.jobId === created.job.jobId,
        );
        const claimAfter = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-bud-${mode}-cl2`,
          requestId: `req-bud-${mode}-cl2`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: wSession2.sessionId,
          sessionGeneration: wSession2.generation,
          processInstanceId: `proc-bud-${mode}-2`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-a',
        });

        if (mode === 'exhausted') {
          expect(afterJob.state).toBe('escalated');
          expect(afterJob.recovery.exhaustedEscalatedAt).toBeDefined();
          expect(matchingItems).toEqual([]);
          expect(claimAfter.status).toBe(409);
        } else if (mode === 'remaining') {
          expect(afterJob.state).toBe('pending');
          expect(matchingItems).toHaveLength(1);
          expect(claimAfter.status, JSON.stringify(claimAfter.body)).toBe(200);
        } else {
          expect(afterJob.state).toBe('superseded');
          expect(matchingItems).toEqual([]);
          expect(claimAfter.status).toBe(409);
        }
      } finally {
        await ctx.close();
      }
    };

    await runCase('exhausted');
    await runCase('remaining');
    await runCase('superseded');
  });

  it('exposes suspect verification job recovery coordinates solely to operator status across HTTP/MCP and SQLite restart', async () => {
    const auditToken = 'audit-token-c2a-r1';
    const { ctx, session } = await setupC2aReviewHarness({
      extraCredentials: [
        {
          id: 'cred-audit-only',
          audience: 'shared-v1',
          tokenHash: sha256(auditToken),
          userId: 'user-audit',
          poolId: null,
          scopeIds: ['scope'],
          permissions: ['audit'],
          repositories: [{ installationId: '10', repositoryId: REPOSITORY_ID }],
          roles: [],
          capabilities: [],
          workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 1,
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        } as SharedCredential,
      ],
    });
    try {
      seedC2Run(ctx);
      seedProducerSession(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-r1-status-disc',
          },
          ctx.defaultPolicy,
        ),
      );
      const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-disc-cl',
        requestId: 'req-disc-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-disc-lost',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c1.status).toBe(200);
      const r1 = await ctx.callHttp('/v1/shared/verification/renew', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-disc-rn',
        requestId: 'req-disc-rn',
        runId: 'run-c1b',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-disc-lost',
        jobId: created.job.jobId,
        generation: c1.body.generation,
        leaseId: c1.body.leaseId,
        token: c1.body.token,
        expectedLeaseRevision: 0,
        renewSequence: 1,
      });
      expect(r1.status).toBe(200);
      // Simulate lost runner after renewal: advance clock past renewed lease expiry without touching runner.
      ctx.clock.advanceMs(
        Math.max(
          1,
          Date.parse(r1.body.leaseExpiresAt as string) + 1_000 - ctx.clock.now().getTime(),
        ),
      );

      const verifyAndRecover = async (
        callStatusHttp: (
          bearer: string,
          body: unknown,
        ) => Promise<{ status: number; body: Record<string, unknown> }>,
        callRecoverHttp: (
          bearer: string,
          body: unknown,
        ) => Promise<{ status: number; body: Record<string, unknown> }>,
        callStatusMcp: (
          bearer: string,
          body: Record<string, unknown>,
        ) => Promise<{ isError: boolean; body: Record<string, unknown> }>,
      ) => {
        const opHttp = await callStatusHttp(ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-op-http',
          runId: 'run-c1b',
        });
        expect(opHttp.status, JSON.stringify(opHttp.body)).toBe(200);
        const opMcp = await callStatusMcp(ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-op-mcp',
          runId: 'run-c1b',
        });
        expect(opMcp.isError, JSON.stringify(opMcp.body)).toBe(false);
        expect(opMcp.body.suspectVerificationJobs).toEqual(opHttp.body.suspectVerificationJobs);

        const suspectList = opHttp.body.suspectVerificationJobs as Array<Record<string, unknown>>;
        expect(Array.isArray(suspectList)).toBe(true);
        expect(suspectList).toHaveLength(1);
        const coord = suspectList[0]!;
        expect(coord).toMatchObject({
          assignmentId: `vjob:${created.job.jobId}:g${c1.body.generation}`,
          jobId: created.job.jobId,
          generation: c1.body.generation,
          stage: 'work',
          checkId: 'synthetic.check',
          jobState: 'suspect',
          generationState: 'suspect',
          leaseRevision: 1,
          processInstanceId: 'proc-disc-lost',
          poolId: 'pool-a',
          hostId: 'host-a',
          workspaceId: 'ws-a',
          leaseExpiresAt: r1.body.leaseExpiresAt,
          replacementsUsed: 0,
        });
        expect(typeof coord.eligibilityGeneration).toBe('number');
        expect(typeof coord.maxReplacements).toBe('number');
        expect(typeof coord.reason).toBe('string');
        for (const forbidden of [
          'token',
          'tokenHash',
          'claimNonce',
          'claimNonceHash',
          'evidence',
          'attemptFingerprint',
          'probeDigest',
          'transferKey',
        ]) {
          expect(forbidden in coord).toBe(false);
        }
        // Ordinary leases must not be overloaded with verification jobs.
        expect(
          (opHttp.body.leases as Array<{ assignmentId?: string }>).some(
            (l) => l.assignmentId === coord.assignmentId,
          ),
        ).toBe(false);

        // Non-operator isolation: audit-only credential AND worker session omit suspectVerificationJobs.
        const auditStatus = await callStatusHttp(auditToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-audit',
          runId: 'run-c1b',
        });
        expect(auditStatus.status).toBe(200);
        expect('suspectVerificationJobs' in auditStatus.body).toBe(false);

        const workerStatus = await callStatusHttp(ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-worker',
          runId: 'run-c1b',
          sessionId: session.sessionId,
          generation: session.generation,
        });
        // Worker might be rejected if session expired or participate as member; either way no suspectVerificationJobs leak.
        if (workerStatus.status === 200) {
          expect('suspectVerificationJobs' in workerStatus.body).toBe(false);
        }

        // Recover using ONLY coordinates returned by operator status (no store reads, no runner response).
        const rec = await callRecoverHttp(ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-rec',
          requestId: 'req-disc-rec',
          runId: 'run-c1b',
          expectedRevision: opHttp.body.revision,
          assignmentId: coord.assignmentId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-disc-proof'),
          note: 'discovered solely from operator status',
          expectedLeaseRevision: coord.leaseRevision,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
        expect('suspectVerificationJobs' in rec.body).toBe(false);

        const opAfter = await callStatusHttp(ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-disc-op-after',
          runId: 'run-c1b',
        });
        expect(opAfter.status).toBe(200);
        expect('suspectVerificationJobs' in opAfter.body).toBe(false);
      };

      if (kind === 'sqlite') {
        await ctx.closeApp();
        ctx.store.close();
        const reopened = new SqliteStore(ctx.dbPath);
        const restarted = buildServices(
          ctx.config,
          reopened,
          ctx.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        );
        const restartedApp = buildApp(restarted);
        const restartedUrl = await restartedApp.listen({ port: 0, host: '127.0.0.1' });
        await restarted.shared?.webhooks.stop();
        const mcpServer = createMcpServer(restarted, {
          tenantId: 'default',
          actorId: null,
          sharedBearer: ctx.operatorToken,
        });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await mcpServer.connect(st);
        const mcpClient = new McpClient({ name: 'c2-disc-test', version: '1.0' });
        await mcpClient.connect(ct);
        try {
          const post = async (path: string, bearer: string, body: unknown) => {
            const res = await fetch(restartedUrl + path, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: 'Bearer ' + bearer,
              },
              body: JSON.stringify(body),
            });
            return { status: res.status, body: (await res.json()) as Record<string, unknown> };
          };
          await verifyAndRecover(
            (bearer, body) => post('/v1/shared/status', bearer, body),
            (bearer, body) => post('/v1/shared/recoveries', bearer, body),
            async (_bearer, body) => {
              const res = await mcpClient.callTool({
                name: 'postbox_shared_status',
                arguments: body,
              });
              const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}';
              return {
                isError: Boolean(res.isError),
                body: JSON.parse(text) as Record<string, unknown>,
              };
            },
          );
        } finally {
          await mcpClient.close();
          await mcpServer.close();
          await restartedApp.close();
          reopened.close();
        }
        return;
      }

      const opMcp = await ctx.mcpFor(ctx.operatorToken);
      await verifyAndRecover(
        (bearer, body) => ctx.callHttp('/v1/shared/status', bearer, body),
        (bearer, body) => ctx.callHttp('/v1/shared/recoveries', bearer, body),
        (_bearer, body) => ctx.callMcp(opMcp, 'postbox_shared_status', body),
      );
    } finally {
      if (kind === 'memory') await ctx.close();
    }
  });

  it('recovers cleanly to pending when an unrelated RunGitState.integrationSha advances concurrently during recoverAsync Git resolution', async () => {
    const { ctx, session } = await setupC2aReviewHarness();
    try {
      seedC2Run(ctx, { includeAttemptGit: true });
      seedProducerSession(ctx);
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-sb-conc-int',
          },
          ctx.defaultPolicy,
        ),
      );
      const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-conc-cl',
        requestId: 'req-sb-conc-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-sb-conc',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c1.status, JSON.stringify(c1.body)).toBe(200);
      ctx.clock.advanceMs(121_000);
      const st = await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-conc-st',
        runId: 'run-c1b',
      });
      expect(st.status).toBe(200);
      const coord = (st.body.suspectVerificationJobs as Array<Record<string, unknown>>)[0]!;

      // Advance the persisted integration pin after the snapshot captures its original value,
      // while Git resolution is awaiting I/O and before the committing transaction.
      const readRunGitState = ctx.store.getRunGitState.bind(ctx.store);
      let runGitReads = 0;
      let injected = false;
      const runGitSpy = vi
        .spyOn(ctx.store, 'getRunGitState')
        .mockImplementation((tenantId, runId) => {
          const runGit = readRunGitState(tenantId, runId);
          if (tenantId === ctx.tenantId && runId === 'run-c1b' && runGit) {
            runGitReads += 1;
            if (runGitReads === 1) {
              queueMicrotask(() => {
                ctx.store.upsertRunGitState({ ...runGit, integrationSha: ctx.fx.qaShaB });
                injected = true;
              });
            }
          }
          return runGit;
        });
      try {
        const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: 'corr-sb-conc-rec',
          requestId: 'req-sb-conc-rec',
          runId: 'run-c1b',
          expectedRevision: st.body.revision,
          assignmentId: coord.assignmentId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-sb-conc'),
          note: 'concurrent unrelated integrationSha advance',
          expectedLeaseRevision: coord.leaseRevision,
        });
        expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      } finally {
        runGitSpy.mockRestore();
      }
      expect(injected).toBe(true);
      // Both the stale snapshot and the retry must read and validate the run Git pins.
      expect(runGitReads).toBeGreaterThanOrEqual(4);

      const afterRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
      const afterJob = afterRun.coordination!.verificationJobs!.find(
        (j) => j.jobId === created.job.jobId,
      )!;
      expect(afterJob.generations[0]!.state).toBe('fenced');
      expect(afterJob.state).toBe('pending');
      expect(
        afterRun.coordination!.quarantines.some((q) => q.assignmentId === coord.assignmentId),
      ).toBe(false);

      const reg2 = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-conc-r2',
        requestId: 'req-sb-conc-r2',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-sb-conc-2',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      expect(reg2.status).toBe(200);
      const s2 = reg2.body as { sessionId: string; generation: number };
      const inbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-conc-in',
        requestId: 'req-sb-conc-in',
        scopeId: 'scope',
        sessionId: s2.sessionId,
        sessionGeneration: s2.generation,
      });
      expect(
        (inbox.body.items as Array<{ jobId: string }>).filter((i) => i.jobId === created.job.jobId),
      ).toHaveLength(1);
      const c2 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-conc-cl2',
        requestId: 'req-sb-conc-cl2',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: s2.sessionId,
        sessionGeneration: s2.generation,
        processInstanceId: 'proc-sb-conc-2',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: afterJob.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c2.status, JSON.stringify(c2.body)).toBe(200);
    } finally {
      await ctx.close();
    }
  });

  async function callHttpAt(baseUrl: string, path: string, bearer: string, body: unknown) {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + bearer,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  function makeProducerCredential(token: string): SharedCredential {
    return {
      id: 'cred-producer',
      audience: 'shared-v1',
      tokenHash: sha256(token),
      userId: 'user-producer',
      poolId: 'pool-producer',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [{ installationId: '10', repositoryId: REPOSITORY_ID }],
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaces: [{ id: 'ws-producer', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    };
  }

  async function startCoordinatorAt(
    ctx: Awaited<ReturnType<typeof openC2Harness>>,
    repoEnvValue: string | undefined,
  ) {
    const prevEnv = process.env[SHARED_REPO_PATHS_ENV];
    if (repoEnvValue === undefined) {
      delete process.env[SHARED_REPO_PATHS_ENV];
    } else {
      process.env[SHARED_REPO_PATHS_ENV] = repoEnvValue;
    }
    let services: ReturnType<typeof buildServices>;
    let app: ReturnType<typeof buildApp>;
    try {
      services = buildServices(
        ctx.config,
        ctx.store,
        ctx.clock,
        new FakeSpawner(),
        new FakeWaker(),
        new FakeThreadResolver(),
        new FakeProjectResolver(),
      );
      app = buildApp(services);
    } finally {
      if (prevEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
      else process.env[SHARED_REPO_PATHS_ENV] = prevEnv;
    }
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    await services.shared?.webhooks.stop();
    return {
      services,
      app,
      url,
      callHttp: (path: string, bearer: string, body: unknown) =>
        callHttpAt(url, path, bearer, body),
      close: () => app.close(),
    };
  }

  async function setupLiveProducer(
    ctx: Awaited<ReturnType<typeof openC2Harness>>,
    producerToken: string,
    callHttpFn: (
      path: string,
      bearer: string,
      body: unknown,
    ) => Promise<{
      status: number;
      body: Record<string, unknown>;
    }>,
    options: { runId?: string; taskId?: string; taskAttempt?: number } = {},
  ) {
    const runId = options.runId ?? 'run-c1b';
    const taskId = options.taskId ?? 'task-1';
    const taskAttempt = options.taskAttempt ?? 0;

    // Ensure scope allows pool-producer and has real mailbox actors.
    const scope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
    const currentScopeRev = scope.revision ?? 0;
    const scopeUpdate = await callHttpFn('/v1/shared/scopes/put', ctx.operatorToken, {
      ...scopeInput('c2a-live-producer-scope'),
      expectedRevision: currentScopeRev,
      allowedPoolIds: ['pool-a', 'pool-b', 'pool-qa', 'pool-nogrant', 'pool-producer'],
      plannerPoolIds: ['pool-a'],
      requiredChecks: ['synthetic.check'],
      qaStage: 'required',
      maxConcurrent: 4,
      verificationPolicy: {
        policyVersion: '1.0',
        checks: Object.fromEntries(
          Object.entries(ctx.defaultPolicy.checks).map(([k, v]) => [
            k,
            {
              profileVersion: v.profileVersion,
              profileDigest: v.profileDigest,
              ...(v.inputsDigest !== undefined ? { inputsDigest: v.inputsDigest } : {}),
            },
          ]),
        ),
        rules: [
          {
            id: 'base-work',
            match: { labels: ['synthetic'], roles: ['dev'] },
            requireChecks: ['synthetic.check', 'synthetic.pending'],
          },
          {
            id: 'base-review',
            match: { labels: ['synthetic'], roles: ['reviewer'] },
            requireChecks: ['synthetic.check'],
          },
        ],
      },
    });
    expect(scopeUpdate.status, JSON.stringify(scopeUpdate.body)).toBe(200);

    const now = ctx.clock.now().toISOString();
    const coordActorId = newId();
    const workerMailboxId = newId();
    const reviewerMailboxId = newId();
    for (const actorId of [coordActorId, workerMailboxId, reviewerMailboxId]) {
      ctx.store.insertActor({
        id: actorId,
        tenantId: ctx.tenantId,
        displayName: 'live producer fixture mailbox',
        kind: 'agent',
        createdAt: now,
      });
    }
    const updatedScope = ctx.store.getSharedScope(ctx.tenantId, 'scope')!;
    ctx.store.putSharedScope({
      ...updatedScope,
      mailboxes: { worker: workerMailboxId, reviewer: reviewerMailboxId },
    });

    const grantPut = await callHttpFn('/v1/shared/grants/put', producerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-prod-grant',
      requestId: 'req-prod-grant',
      scopeId: 'scope',
      poolId: 'pool-producer',
      expectedRevision: 0,
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaces: [{ id: 'ws-producer', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      enabled: true,
    });
    expect(grantPut.status, JSON.stringify(grantPut.body)).toBe(200);

    const regProd = await callHttpFn('/v1/shared/hosts/register', producerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-prod-reg',
      requestId: 'req-prod-reg',
      scopeId: 'scope',
      hostId: 'host-producer',
      agentId: 'agent-producer',
      bootId: 'boot-producer',
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaceIds: ['ws-producer'],
      maxConcurrent: 2,
      runnerType: 'cli',
      provider: 'fake',
      readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      protocolCapabilities: ['verification-jobs-v1'],
    });
    expect(regProd.status, JSON.stringify(regProd.body)).toBe(200);
    const session = regProd.body as { sessionId: string; generation: number };

    // Mark task ready and publish a real work_available invitation onto the bus.
    const existingTask = ctx.store.getTask(ctx.tenantId, taskId)!;
    ctx.store.updateTask({
      ...existingTask,
      role: 'worker',
      state: 'ready',
      claimedBy: null,
      updatedAt: now,
    });
    const run = ctx.store.getSharedRun(ctx.tenantId, runId)!;
    const sent = sharedServiceAccess(
      { credentialId: 'cred-op', userId: 'user-op', poolId: null, tenantId: ctx.tenantId },
      'scope',
      'scope_put',
    )(() =>
      ctx.services.bus.send(
        { tenantId: ctx.tenantId, actorId: coordActorId },
        {
          destKind: 'actor',
          dest: workerMailboxId,
          body: {
            scopeId: 'scope',
            runId,
            kind: 'work_available',
            taskId,
            attempt: taskAttempt,
            summary: 'Synthetic work task',
            capabilities: ['typescript'],
            createdAt: now,
          },
          type: 'event',
          correlationId: 'corr-prod-invite',
        },
      ),
    );
    ctx.store.putSharedRun({
      ...run,
      coordination: {
        ...run.coordination!,
        coordinatorActorId: coordActorId,
        invitations: [
          ...run.coordination!.invitations,
          {
            messageId: sent.messageId,
            mailboxActorId: workerMailboxId,
            kind: 'work',
            taskId,
            attempt: taskAttempt,
            state: 'active',
            eligibilityGeneration: (run.coordination!.invitationGeneration ?? 0) + 1,
          },
        ],
        invitationGeneration: (run.coordination!.invitationGeneration ?? 0) + 1,
      },
    });

    const inboxRes = await callHttpFn('/v1/shared/inbox', producerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-prod-inbox',
      scopeId: 'scope',
      sessionId: session.sessionId,
      generation: session.generation,
      role: 'worker',
      limit: 10,
      waitMs: 0,
    });
    expect(inboxRes.status, JSON.stringify(inboxRes.body)).toBe(200);
    const deliveries = inboxRes.body.deliveries as Array<{
      messageId: string;
      runId: string;
      taskId: string;
      attempt: number;
    }>;
    const invite = deliveries.find((d) => d.runId === runId && d.taskId === taskId);
    expect(invite).toBeDefined();

    const claimRes = await callHttpFn('/v1/shared/claims', producerToken, {
      contractVersion: '1.0',
      correlationId: 'corr-prod-claim',
      requestId: 'req-prod-claim',
      runId,
      sessionId: session.sessionId,
      generation: session.generation,
      kind: 'work',
      taskId,
      expectedAttempt: taskAttempt,
      processInstanceId: 'proc-producer-live',
      invitationMessageId: invite!.messageId,
    });
    expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);
    const assignment = claimRes.body as {
      assignmentId: string;
      memberId: string;
      token: string;
      processInstanceId: string;
      leaseRevision: number;
      renewSequence: number;
      progressSequence: number;
    };
    let leaseRevision = assignment.leaseRevision;
    let renewSequence = assignment.renewSequence ?? 0;
    let stepSeq = 0;

    return {
      session,
      assignment,
      async advanceKeepingAlive(totalMs: number, options: { renewAssignment?: boolean } = {}) {
        const renewAssignment = options.renewAssignment ?? true;
        let remaining = totalMs;
        while (remaining > 0) {
          const step = Math.min(remaining, 20_000);
          ctx.clock.advanceMs(step);
          remaining -= step;
          stepSeq += 1;
          const hb = await callHttpFn('/v1/shared/hosts/heartbeat', producerToken, {
            contractVersion: '1.0',
            correlationId: `corr-prod-hb-${stepSeq}`,
            requestId: `req-prod-hb-${stepSeq}`,
            scopeId: 'scope',
            sessionId: session.sessionId,
            generation: session.generation,
            activity: renewAssignment ? 'working' : 'idle',
            readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
          });
          expect(hb.status, JSON.stringify(hb.body)).toBe(200);
          if (renewAssignment) {
            const ren = await callHttpFn('/v1/shared/leases/renew', producerToken, {
              contractVersion: '1.0',
              correlationId: `corr-prod-ren-${stepSeq}`,
              requestId: `req-prod-ren-${stepSeq}`,
              runId,
              sessionId: session.sessionId,
              generation: session.generation,
              assignmentId: assignment.assignmentId,
              kind: 'work',
              taskId,
              attempt: taskAttempt,
              token: assignment.token,
              processInstanceId: assignment.processInstanceId,
              expectedLeaseRevision: leaseRevision,
              renewSequence: renewSequence + 1,
              progressSequence: assignment.progressSequence,
              processState: 'running',
            });
            expect(ren.status, JSON.stringify(ren.body)).toBe(200);
            leaseRevision = ren.body.leaseRevision as number;
            renewSequence = ren.body.renewSequence as number;
          }
        }
      },
    };
  }

  async function createHistoricalBaseRepo() {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'pb-hist-full-')));
    tempDirs.push(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Synthetic Test']);
    git(repo, ['config', 'user.email', 'synthetic@example.invalid']);

    writeFileSync(join(repo, 'base.txt'), 'A\n', 'utf8');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'commit A']);
    const commitA = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['branch', 'ref-a', commitA]);

    writeFileSync(join(repo, 'mid.txt'), 'B\n', 'utf8');
    git(repo, ['add', 'mid.txt']);
    git(repo, ['commit', '-m', 'commit B']);
    const commitB = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['branch', 'ref-b', commitB]);

    git(repo, ['checkout', '-b', 'ref-c', commitB]);
    writeFileSync(join(repo, 'candidate.txt'), 'C\n', 'utf8');
    git(repo, ['add', 'candidate.txt']);
    git(repo, ['commit', '-m', 'commit C']);
    const commitC = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['checkout', '-b', 'ref-d', commitB]);
    writeFileSync(join(repo, 'sibling.txt'), 'D\n', 'utf8');
    git(repo, ['add', 'sibling.txt']);
    git(repo, ['commit', '-m', 'commit D']);
    const commitD = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['branch', '-f', 'main', commitD]);
    const treeC = await resolveCommittedTreeSha(repo, commitC);
    const sourceDigestBC = await computeCommittedSourceDigest(
      repo,
      REPOSITORY_ID,
      commitB,
      commitC,
    );
    return { repo, commitA, commitB, commitC, commitD, treeC, sourceDigestBC };
  }

  function createShallowBareClone(fullRepo: string, tips: readonly string[]) {
    const shallowDir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-hist-shallow-')));
    rmSync(shallowDir, { recursive: true, force: true });
    tempDirs.push(shallowDir);
    execFileSync(
      'git',
      ['clone', '--bare', '--depth=1', '--no-single-branch', `file://${fullRepo}`, shallowDir],
      {
        stdio: 'pipe',
      },
    );
    expect(git(shallowDir, ['rev-parse', '--is-shallow-repository'])).toBe('true');
    for (const sha of tips) {
      expect(git(shallowDir, ['cat-file', '-t', sha])).toBe('commit');
    }
    return shallowDir;
  }

  it('fails recover retryably without superseding when repo authority is temporarily missing and recovers cleanly once restored', async () => {
    const producerToken = 'producer-token-c2-auth';
    const { ctx, session } = await setupC2aReviewHarness({
      extraCredentials: [makeProducerCredential(producerToken)],
    });
    try {
      seedC2Run(ctx, { includeAttemptGit: true, includeWorkAssignment: false });
      const producer = await setupLiveProducer(ctx, producerToken, ctx.callHttp);
      const target = candidateTarget(ctx.fx, {
        originalProducerMemberId: producer.assignment.memberId,
        originalProducerUserId: 'user-producer',
      });
      const created = await ctx.shared.ensurePendingVerificationJob(
        pendingJobInput(
          ctx.fx,
          {
            target,
            checkId: 'synthetic.check',
            profileVersion: ctx.defaultManifestCheck.profileVersion,
            profileDigest: ctx.defaultManifestCheck.profileDigest,
            inputsDigest: ctx.defaultManifestCheck.inputsDigest,
            transferKey: 'bundle-sb-auth',
          },
          ctx.defaultPolicy,
        ),
      );
      const c1 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-cl',
        requestId: 'req-sb-auth-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId: 'proc-sb-auth',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c1.status).toBe(200);
      // Maintain ordinary producer session and assignment by real heartbeat and lease_renew while expiring ONLY verifier.
      await producer.advanceKeepingAlive(121_000, { renewAssignment: true });
      const st = await ctx.callHttp('/v1/shared/status', ctx.operatorToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-st',
        runId: 'run-c1b',
      });
      expect(st.status).toBe(200);
      const coord = (st.body.suspectVerificationJobs as Array<Record<string, unknown>>)[0]!;
      const prodAssignmentAfter = ctx.store
        .getSharedRun(ctx.tenantId, 'run-c1b')!
        .coordination!.assignments.find(
          (a) => a.assignmentId === producer.assignment.assignmentId,
        )!;
      expect(prodAssignmentAfter.state).toBe('active');
      expect(
        ctx.store
          .getSharedRun(ctx.tenantId, 'run-c1b')!
          .coordination!.quarantines.some(
            (q) => q.assignmentId === producer.assignment.assignmentId,
          ),
      ).toBe(false);

      // Denied access while unverified/suspect: even a healthy upgraded ready session cannot see or take over.
      const regPre = await ctx.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-pre',
        requestId: 'req-sb-auth-pre',
        scopeId: 'scope',
        hostId: 'host-a',
        agentId: 'agent-a',
        bootId: 'boot-sb-auth-pre',
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-a'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
      });
      expect(regPre.status).toBe(200);
      const sPre = regPre.body as { sessionId: string; generation: number };
      const preInbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-pre-in',
        requestId: 'req-sb-auth-pre-in',
        scopeId: 'scope',
        sessionId: sPre.sessionId,
        sessionGeneration: sPre.generation,
      });
      expect(preInbox.status).toBe(200);
      expect(
        (preInbox.body.items as Array<{ jobId: string }>).filter(
          (i) => i.jobId === created.job.jobId,
        ),
      ).toHaveLength(0);
      const preClaim = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-pre-cl',
        requestId: 'req-sb-auth-pre-cl',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: sPre.sessionId,
        sessionGeneration: sPre.generation,
        processInstanceId: 'proc-sb-auth-pre',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: created.job.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(preClaim.status).not.toBe(200);

      // Prepare exact operator recovery request reused across all unavailable-authority variants and final restored retry.
      const recReq = {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-rec1',
        requestId: 'req-sb-auth-rec1',
        runId: 'run-c1b',
        expectedRevision: st.body.revision,
        assignmentId: coord.assignmentId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-sb-auth'),
        note: 'missing repo authority',
        expectedLeaseRevision: coord.leaseRevision,
      };

      const emptyBareDir = mkdtempSync(join(tmpdir(), 'pb-c2a-empty-bare-'));
      tempDirs.push(emptyBareDir);
      execFileSync('git', ['init', '--bare', emptyBareDir], { stdio: 'pipe' });

      const unavailableVariants: Array<{ name: string; envValue: string | undefined }> = [
        { name: 'missing_mapping', envValue: undefined },
        { name: 'missing_mount', envValue: `owner/repo=${ctx.fx.repo}/not-mounted` },
        { name: 'missing_objects', envValue: `owner/repo=${emptyBareDir}` },
      ];

      for (const variant of unavailableVariants) {
        const noAuth = await startCoordinatorAt(ctx, variant.envValue);
        try {
          const res = await noAuth.callHttp('/v1/shared/recoveries', ctx.operatorToken, recReq);
          expect(res.status, `${variant.name}: ${JSON.stringify(res.body)}`).not.toBe(200);
          expect(res.body.code, variant.name).toBe('DEPENDENCY_BLOCKED');

          // Job, generation, quarantine, recovery count, and replay cache must stay intact.
          const midRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
          const midJob = midRun.coordination!.verificationJobs!.find(
            (j) => j.jobId === created.job.jobId,
          )!;
          expect(midJob.state, variant.name).toBe('suspect');
          expect(midJob.generations, variant.name).toHaveLength(1);
          expect(midJob.latestGeneration, variant.name).toBe(1);
          expect(midJob.generations[0]!.state, variant.name).toBe('suspect');
          expect(midJob.recovery.replacementsUsed, variant.name).toBe(0);
          expect(midRun.coordination!.recoveries, variant.name).toHaveLength(0);
          expect(
            midRun.coordination!.quarantines.some((q) => q.assignmentId === coord.assignmentId),
            variant.name,
          ).toBe(true);
          expect(
            ctx.store.getSharedRequest(ctx.tenantId, 'cred-op', 'recover', recReq.requestId),
            variant.name,
          ).toBeUndefined();
        } finally {
          await noAuth.close();
        }
      }

      // Now retry with repo authority restored (same job/attempt, exact same requestId).
      const recOk = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, recReq);
      expect(recOk.status, JSON.stringify(recOk.body)).toBe(200);
      // Exact response-loss replay succeeds.
      const recReplay = await ctx.callHttp('/v1/shared/recoveries', ctx.operatorToken, recReq);
      expect(recReplay.status, JSON.stringify(recReplay.body)).toBe(200);
      expect(recReplay.body).toEqual(recOk.body);

      const afterJob = ctx.store
        .getSharedRun(ctx.tenantId, 'run-c1b')!
        .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!;
      expect(afterJob.state).toBe('pending');
      expect(afterJob.generations[0]!.state).toBe('fenced');

      // Same healthy upgraded ready session that was denied while suspect can now see and claim generation 2.
      const inbox = await ctx.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-in',
        requestId: 'req-sb-auth-in',
        scopeId: 'scope',
        sessionId: sPre.sessionId,
        sessionGeneration: sPre.generation,
      });
      expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
      expect(
        (inbox.body.items as Array<{ jobId: string }>).filter((i) => i.jobId === created.job.jobId),
      ).toHaveLength(1);
      const c2 = await ctx.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
        contractVersion: '1.0',
        correlationId: 'corr-sb-auth-cl2',
        requestId: 'req-sb-auth-cl2',
        runId: 'run-c1b',
        scopeId: 'scope',
        sessionId: sPre.sessionId,
        sessionGeneration: sPre.generation,
        processInstanceId: 'proc-sb-auth-2',
        jobId: created.job.jobId,
        expectedEligibilityGeneration: afterJob.eligibilityGeneration,
        workspaceId: 'ws-a',
      });
      expect(c2.status, JSON.stringify(c2.body)).toBe(200);
      expect(c2.body.generation).toBe(2);
    } finally {
      await ctx.close();
    }
  });

  it.each(['work', 'review'] as const)(
    'fails recover retryably without superseding on shallow historical-base ancestry for %s stage and recovers cleanly once full history is restored',
    async (stage) => {
      const producerToken = `producer-token-shallow-${stage}`;
      const { ctx, session } = await setupC2aReviewHarness({
        extraCredentials: [makeProducerCredential(producerToken)],
      });
      const hist = await createHistoricalBaseRepo();
      const shallowRepo = createShallowBareClone(hist.repo, [
        hist.commitA,
        hist.commitB,
        hist.commitC,
        hist.commitD,
      ]);
      const fullCoord = await startCoordinatorAt(ctx, `owner/repo=${hist.repo}`);
      try {
        seedC2Run(ctx, { includeAttemptGit: false, includeWorkAssignment: false });
        const producer = await setupLiveProducer(ctx, producerToken, fullCoord.callHttp);

        const now = ctx.clock.now().toISOString();
        ctx.store.upsertRunGitState({
          crewRunId: 'run-c1b',
          tenantId: ctx.tenantId,
          baseBranch: 'main',
          baseSha: hist.commitA,
          integrationBranch: 'postbox/run-run-c1b',
          integrationSha: hist.commitD,
          updatedAt: now,
        });
        ctx.store.upsertTaskAttemptGit({
          crewRunId: 'run-c1b',
          tenantId: ctx.tenantId,
          taskId: 'task-1',
          attempt: 0,
          baseSha: hist.commitB,
          reviewedSha: stage === 'review' ? hist.commitC : null,
          integratedSha: null,
          rescueRef: null,
          updatedAt: now,
        });
        if (stage === 'review') {
          const run = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
          ctx.store.putSharedRun({
            ...run,
            coordination: {
              ...run.coordination!,
              assignments: run.coordination!.assignments.map((a) =>
                a.assignmentId === producer.assignment.assignmentId
                  ? { ...a, state: 'completed', sourceDigest: hist.sourceDigestBC, updatedAt: now }
                  : a,
              ),
              outcomes: [
                ...run.coordination!.outcomes,
                {
                  taskId: 'task-1',
                  attempt: 0,
                  assignmentId: producer.assignment.assignmentId,
                  outcome: 'completed',
                  sourceDigest: hist.sourceDigestBC,
                  evidenceDigest: sha256('ev-shallow-review'),
                  checks: [],
                  checksDigest: sha256('chk-shallow-review'),
                  artifacts: [],
                  completedAt: now,
                },
              ],
            },
          });
          const task = ctx.store.getTask(ctx.tenantId, 'task-1')!;
          ctx.store.updateTask({ ...task, state: 'completed', updatedAt: now });
        }

        const target: VerificationCandidateIdentity = {
          kind: 'candidate',
          scopeId: 'scope',
          runId: 'run-c1b',
          taskId: 'task-1',
          workAttempt: 0,
          originalProducerMemberId: producer.assignment.memberId,
          originalProducerUserId: 'user-producer',
          baseSha: hist.commitB,
          commitSha: hist.commitC,
          treeSha: hist.treeC,
          sourceDigest: hist.sourceDigestBC,
        };
        const created = await fullCoord.services.shared!.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage,
              target,
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: `bundle-shallow-${stage}`,
            },
            ctx.defaultPolicy,
          ),
        );

        // Real verifier HTTP claim.
        const c1 = await fullCoord.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-sh-cl-${stage}`,
          requestId: `req-sh-cl-${stage}`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: `proc-sh-${stage}`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);

        // Keep producer alive via real heartbeat (and lease_renew for active work stage), expiring ONLY verifier.
        await producer.advanceKeepingAlive(121_000, { renewAssignment: stage === 'work' });

        const st = await fullCoord.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: `corr-sh-st-${stage}`,
          runId: 'run-c1b',
        });
        expect(st.status).toBe(200);
        const coord = (st.body.suspectVerificationJobs as Array<Record<string, unknown>>)[0]!;
        if (stage === 'work') {
          const prodAfter = ctx.store
            .getSharedRun(ctx.tenantId, 'run-c1b')!
            .coordination!.assignments.find(
              (a) => a.assignmentId === producer.assignment.assignmentId,
            )!;
          expect(prodAfter.state).toBe('active');
        }

        // Healthy upgraded ready session prepared while verifier is suspect.
        const regReady = await fullCoord.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-sh-reg-${stage}`,
          requestId: `req-sh-reg-${stage}`,
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: `boot-sh-ready-${stage}`,
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        expect(regReady.status).toBe(200);
        const sReady = regReady.body as { sessionId: string; generation: number };

        const recReq = {
          contractVersion: '1.0',
          correlationId: `corr-sh-rec-${stage}`,
          requestId: `req-sh-rec-${stage}`,
          runId: 'run-c1b',
          expectedRevision: st.body.revision,
          assignmentId: coord.assignmentId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256(`stop-shallow-${stage}`),
          note: 'shallow recovery check',
          expectedLeaseRevision: coord.leaseRevision,
        };

        // Restart coordinator pointed at shallow bare clone (all four tip commits present).
        const shallowCoord = await startCoordinatorAt(ctx, `owner/repo=${shallowRepo}`);
        try {
          // Access must stay denied without positive ancestry authorization.
          const shInbox = await shallowCoord.callHttp(
            '/v1/shared/verification/inbox',
            ctx.workerToken,
            {
              contractVersion: '1.0',
              correlationId: `corr-sh-in-${stage}`,
              requestId: `req-sh-in-${stage}`,
              scopeId: 'scope',
              sessionId: sReady.sessionId,
              sessionGeneration: sReady.generation,
            },
          );
          expect(shInbox.status).toBe(200);
          expect(
            (shInbox.body.items as Array<{ jobId: string }>).filter(
              (i) => i.jobId === created.job.jobId,
            ),
          ).toHaveLength(0);
          const shClaim = await shallowCoord.callHttp(
            '/v1/shared/verification/claim',
            ctx.workerToken,
            {
              contractVersion: '1.0',
              correlationId: `corr-sh-cl-deny-${stage}`,
              requestId: `req-sh-cl-deny-${stage}`,
              runId: 'run-c1b',
              scopeId: 'scope',
              sessionId: sReady.sessionId,
              sessionGeneration: sReady.generation,
              processInstanceId: `proc-sh-deny-${stage}`,
              jobId: created.job.jobId,
              expectedEligibilityGeneration: created.job.eligibilityGeneration,
              workspaceId: 'ws-a',
            },
          );
          expect(shClaim.status).not.toBe(200);

          // Operator recovery on shallow clone MUST fail retryably with DEPENDENCY_BLOCKED and zero mutation.
          const recShallow = await shallowCoord.callHttp(
            '/v1/shared/recoveries',
            ctx.operatorToken,
            recReq,
          );
          expect(recShallow.status, JSON.stringify(recShallow.body)).not.toBe(200);
          expect(recShallow.body.code).toBe('DEPENDENCY_BLOCKED');

          const midRun = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
          const midJob = midRun.coordination!.verificationJobs!.find(
            (j) => j.jobId === created.job.jobId,
          )!;
          expect(midJob.state).toBe('suspect');
          expect(midJob.generations).toHaveLength(1);
          expect(midJob.latestGeneration).toBe(1);
          expect(midJob.generations[0]!.state).toBe('suspect');
          expect(midJob.recovery.replacementsUsed).toBe(0);
          expect(midRun.coordination!.recoveries).toHaveLength(0);
          expect(
            midRun.coordination!.quarantines.some((q) => q.assignmentId === coord.assignmentId),
          ).toBe(true);
          expect(
            ctx.store.getSharedRequest(ctx.tenantId, 'cred-op', 'recover', recReq.requestId),
          ).toBeUndefined();
        } finally {
          await shallowCoord.close();
        }

        // Restore full repo authority and retry IDENTICAL request -> pending, exact replay, inbox 1, claim gen 2.
        const recOk = await fullCoord.callHttp('/v1/shared/recoveries', ctx.operatorToken, recReq);
        expect(recOk.status, JSON.stringify(recOk.body)).toBe(200);
        const recReplay = await fullCoord.callHttp(
          '/v1/shared/recoveries',
          ctx.operatorToken,
          recReq,
        );
        expect(recReplay.status, JSON.stringify(recReplay.body)).toBe(200);
        expect(recReplay.body).toEqual(recOk.body);

        const afterJob = ctx.store
          .getSharedRun(ctx.tenantId, 'run-c1b')!
          .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!;
        expect(afterJob.state).toBe('pending');
        expect(afterJob.generations[0]!.state).toBe('fenced');

        const inbox = await fullCoord.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-sh-full-in-${stage}`,
          requestId: `req-sh-full-in-${stage}`,
          scopeId: 'scope',
          sessionId: sReady.sessionId,
          sessionGeneration: sReady.generation,
        });
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        expect(
          (inbox.body.items as Array<{ jobId: string }>).filter(
            (i) => i.jobId === created.job.jobId,
          ),
        ).toHaveLength(1);
        const c2 = await fullCoord.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-sh-full-cl2-${stage}`,
          requestId: `req-sh-full-cl2-${stage}`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: sReady.sessionId,
          sessionGeneration: sReady.generation,
          processInstanceId: `proc-sh-full-2-${stage}`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c2.status, JSON.stringify(c2.body)).toBe(200);
        expect(c2.body.generation).toBe(2);
      } finally {
        await fullCoord.close();
        await ctx.close();
      }
    },
  );

  it.each(['work', 'review'] as const)(
    'recovers historical-base %s stage directly to pending generation 2 on full-history control',
    async (stage) => {
      const producerToken = `producer-token-full-${stage}`;
      const { ctx, session } = await setupC2aReviewHarness({
        extraCredentials: [makeProducerCredential(producerToken)],
      });
      const hist = await createHistoricalBaseRepo();
      const fullCoord = await startCoordinatorAt(ctx, `owner/repo=${hist.repo}`);
      try {
        seedC2Run(ctx, { includeAttemptGit: false, includeWorkAssignment: false });
        const producer = await setupLiveProducer(ctx, producerToken, fullCoord.callHttp);

        const now = ctx.clock.now().toISOString();
        ctx.store.upsertRunGitState({
          crewRunId: 'run-c1b',
          tenantId: ctx.tenantId,
          baseBranch: 'main',
          baseSha: hist.commitA,
          integrationBranch: 'postbox/run-run-c1b',
          integrationSha: hist.commitD,
          updatedAt: now,
        });
        ctx.store.upsertTaskAttemptGit({
          crewRunId: 'run-c1b',
          tenantId: ctx.tenantId,
          taskId: 'task-1',
          attempt: 0,
          baseSha: hist.commitB,
          reviewedSha: stage === 'review' ? hist.commitC : null,
          integratedSha: null,
          rescueRef: null,
          updatedAt: now,
        });
        if (stage === 'review') {
          const run = ctx.store.getSharedRun(ctx.tenantId, 'run-c1b')!;
          ctx.store.putSharedRun({
            ...run,
            coordination: {
              ...run.coordination!,
              assignments: run.coordination!.assignments.map((a) =>
                a.assignmentId === producer.assignment.assignmentId
                  ? { ...a, state: 'completed', sourceDigest: hist.sourceDigestBC, updatedAt: now }
                  : a,
              ),
              outcomes: [
                ...run.coordination!.outcomes,
                {
                  taskId: 'task-1',
                  attempt: 0,
                  assignmentId: producer.assignment.assignmentId,
                  outcome: 'completed',
                  sourceDigest: hist.sourceDigestBC,
                  evidenceDigest: sha256('ev-full-review'),
                  checks: [],
                  checksDigest: sha256('chk-full-review'),
                  artifacts: [],
                  completedAt: now,
                },
              ],
            },
          });
          const task = ctx.store.getTask(ctx.tenantId, 'task-1')!;
          ctx.store.updateTask({ ...task, state: 'completed', updatedAt: now });
        }

        const target: VerificationCandidateIdentity = {
          kind: 'candidate',
          scopeId: 'scope',
          runId: 'run-c1b',
          taskId: 'task-1',
          workAttempt: 0,
          originalProducerMemberId: producer.assignment.memberId,
          originalProducerUserId: 'user-producer',
          baseSha: hist.commitB,
          commitSha: hist.commitC,
          treeSha: hist.treeC,
          sourceDigest: hist.sourceDigestBC,
        };
        const created = await fullCoord.services.shared!.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              stage,
              target,
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: `bundle-full-${stage}`,
            },
            ctx.defaultPolicy,
          ),
        );
        const c1 = await fullCoord.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-cl-${stage}`,
          requestId: `req-fh-cl-${stage}`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: session.sessionId,
          sessionGeneration: session.generation,
          processInstanceId: `proc-fh-${stage}`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: created.job.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);

        await producer.advanceKeepingAlive(121_000, { renewAssignment: stage === 'work' });
        const st = await fullCoord.callHttp('/v1/shared/status', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-st-${stage}`,
          runId: 'run-c1b',
        });
        expect(st.status).toBe(200);
        const coord = (st.body.suspectVerificationJobs as Array<Record<string, unknown>>)[0]!;

        const recOk = await fullCoord.callHttp('/v1/shared/recoveries', ctx.operatorToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-rec-${stage}`,
          requestId: `req-fh-rec-${stage}`,
          runId: 'run-c1b',
          expectedRevision: st.body.revision,
          assignmentId: coord.assignmentId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256(`stop-full-${stage}`),
          note: 'full history control',
          expectedLeaseRevision: coord.leaseRevision,
        });
        expect(recOk.status, JSON.stringify(recOk.body)).toBe(200);

        const afterJob = ctx.store
          .getSharedRun(ctx.tenantId, 'run-c1b')!
          .coordination!.verificationJobs!.find((j) => j.jobId === created.job.jobId)!;
        expect(afterJob.state).toBe('pending');
        expect(afterJob.generations[0]!.state).toBe('fenced');

        const regReady = await fullCoord.callHttp('/v1/shared/hosts/register', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-reg-${stage}`,
          requestId: `req-fh-reg-${stage}`,
          scopeId: 'scope',
          hostId: 'host-a',
          agentId: 'agent-a',
          bootId: `boot-fh-ready-${stage}`,
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-a'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'fake',
          protocolCapabilities: ['verification-jobs-v1'],
          readiness: ctx.makeReadinessOffers(ctx.clock.now().getTime()),
        });
        expect(regReady.status).toBe(200);
        const sReady = regReady.body as { sessionId: string; generation: number };

        const inbox = await fullCoord.callHttp('/v1/shared/verification/inbox', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-in-${stage}`,
          requestId: `req-fh-in-${stage}`,
          scopeId: 'scope',
          sessionId: sReady.sessionId,
          sessionGeneration: sReady.generation,
        });
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        expect(
          (inbox.body.items as Array<{ jobId: string }>).filter(
            (i) => i.jobId === created.job.jobId,
          ),
        ).toHaveLength(1);
        const c2 = await fullCoord.callHttp('/v1/shared/verification/claim', ctx.workerToken, {
          contractVersion: '1.0',
          correlationId: `corr-fh-cl2-${stage}`,
          requestId: `req-fh-cl2-${stage}`,
          runId: 'run-c1b',
          scopeId: 'scope',
          sessionId: sReady.sessionId,
          sessionGeneration: sReady.generation,
          processInstanceId: `proc-fh-2-${stage}`,
          jobId: created.job.jobId,
          expectedEligibilityGeneration: afterJob.eligibilityGeneration,
          workspaceId: 'ws-a',
        });
        expect(c2.status, JSON.stringify(c2.body)).toBe(200);
        expect(c2.body.generation).toBe(2);
      } finally {
        await fullCoord.close();
        await ctx.close();
      }
    },
  );

  it('caps scope-wide verification_inbox at 200 valid items deterministically across stale front entries, HTTP/MCP bridge validation, run filtering, and next-poll drain', async () => {
    const ctx = await openC2Harness(kind);
    try {
      const gpQa = await ctx.callHttp('/v1/shared/grants/put', ctx.qaToken, {
        contractVersion: '1.0',
        correlationId: 'corr-cap-qa',
        requestId: 'req-cap-qa-grant',
        scopeId: 'scope',
        poolId: 'pool-qa',
        expectedRevision: 0,
        roles: ['qa'],
        capabilities: ['typescript', 'qa'],
        workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        verificationGrant: makeVerificationGrant({
          profileDigests: Object.values(ctx.defaultPolicy.checks).map((c) => c.profileDigest),
        }),
      });
      expect(gpQa.status).toBe(200);
      const regQa = await ctx.callHttp('/v1/shared/hosts/register', ctx.qaToken, {
        contractVersion: '1.0',
        correlationId: 'corr-cap-qa',
        requestId: 'req-cap-qa-reg',
        scopeId: 'scope',
        hostId: 'host-qa',
        agentId: 'agent-qa',
        bootId: 'boot-cap-qa',
        roles: ['qa'],
        capabilities: ['typescript', 'qa'],
        workspaceIds: ['ws-qa'],
        maxConcurrent: 4,
        runnerType: 'cli',
        provider: 'fake',
        protocolCapabilities: ['verification-jobs-v1'],
        readiness: ctx.makeReadinessOffers(),
      });
      expect(regQa.status).toBe(200);
      const qaSession = regQa.body as { sessionId: string; generation: number };

      const staleJobIds = new Set<string>();
      // Seed 2 stale runs FIRST (earliest createdAt) so raw slicing before filtering would starve valid tail items.
      for (let s = 0; s < 2; s += 1) {
        const runId = `run-stale-${String(s).padStart(2, '0')}`;
        seedC2Run(ctx, {
          runId,
          taskId: `task-stale-${s}`,
          qaAttempt: 0,
          qaState: 'in_qa',
          reviewedIntegrationSha: ctx.fx.qaShaA,
          reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
          integrationSha: ctx.fx.qaShaA,
        });
        const sj = await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              runId,
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                runId,
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: `bundle-stale-${s}`,
            },
            ctx.defaultPolicy,
          ),
        );
        staleJobIds.add(sj.job.jobId);
        // Drift RunGitState.integrationSha so these earliest raw candidates are obsolete.
        const rg = ctx.store.getRunGitState(ctx.tenantId, runId)!;
        ctx.store.upsertRunGitState({ ...rg, integrationSha: ctx.fx.qaShaB });
        ctx.clock.advanceMs(10);
      }

      // Seed 101 valid runs x 2 QA jobs = 202 valid eligible jobs.
      const validRunIds: string[] = [];
      for (let i = 0; i < 101; i += 1) {
        const runId = `run-cap-${String(i).padStart(3, '0')}`;
        validRunIds.push(runId);
        seedC2Run(ctx, {
          runId,
          taskId: `task-cap-${i}`,
          qaAttempt: 0,
          qaState: 'in_qa',
          reviewedIntegrationSha: ctx.fx.qaShaA,
          reviewedIntegrationTreeSha: ctx.fx.qaTreeA,
          integrationSha: ctx.fx.qaShaA,
        });
        await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              runId,
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                runId,
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.check',
              profileVersion: ctx.defaultManifestCheck.profileVersion,
              profileDigest: ctx.defaultManifestCheck.profileDigest,
              inputsDigest: ctx.defaultManifestCheck.inputsDigest,
              transferKey: `bundle-cap-${i}-a`,
            },
            ctx.defaultPolicy,
          ),
        );
        await ctx.shared.ensurePendingVerificationJob(
          pendingJobInput(
            ctx.fx,
            {
              runId,
              stage: 'qa',
              target: qaTarget(ctx.fx, {
                runId,
                qaAttempt: 0,
                integratedCommitSha: ctx.fx.qaShaA,
                integratedTreeSha: ctx.fx.qaTreeA,
              }),
              checkId: 'synthetic.qa.other',
              profileVersion: ctx.defaultManifestQaOther.profileVersion,
              profileDigest: ctx.defaultManifestQaOther.profileDigest,
              inputsDigest: ctx.defaultManifestQaOther.inputsDigest,
              transferKey: `bundle-cap-${i}-b`,
            },
            ctx.defaultPolicy,
          ),
        );
        ctx.clock.advanceMs(10);
      }

      const inboxSchema = sharedDefinition('VerificationInboxView');
      const inboxReq = {
        contractVersion: '1.0',
        correlationId: 'corr-cap-in1',
        requestId: 'req-cap-in1',
        scopeId: 'scope',
        sessionId: qaSession.sessionId,
        sessionGeneration: qaSession.generation,
      };
      const http1 = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, inboxReq);
      expect(http1.status).toBe(200);
      expect(Value.Check(inboxSchema, http1.body)).toBe(true);
      const items1 = http1.body.items as Array<{
        runId: string;
        jobId: string;
        eligibilityGeneration: number;
      }>;
      expect(items1).toHaveLength(200);
      expect(items1.some((it) => staleJobIds.has(it.jobId))).toBe(false);

      const qaMcp = await ctx.mcpFor(ctx.qaToken);
      const mcp1 = await ctx.callMcp(qaMcp, 'postbox_shared_verification_inbox', inboxReq);
      expect(mcp1.isError, JSON.stringify(mcp1.body)).toBe(false);
      expect(Value.Check(inboxSchema, mcp1.body)).toBe(true);
      expect(mcp1.body).toEqual(http1.body);

      // Run-filtered query for the last run (beyond index 200) still returns its 2 valid jobs.
      const lastRunId = validRunIds[validRunIds.length - 1]!;
      const runFiltered = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
        ...inboxReq,
        correlationId: 'corr-cap-rf',
        requestId: 'req-cap-rf',
        runId: lastRunId,
      });
      expect(runFiltered.status).toBe(200);
      expect(Value.Check(inboxSchema, runFiltered.body)).toBe(true);
      const lastRunItems = runFiltered.body.items as Array<{ runId: string; jobId: string }>;
      expect(lastRunItems).toHaveLength(2);
      const lastRunJobIds = new Set(lastRunItems.map((it) => it.jobId));
      expect(items1.some((it) => lastRunJobIds.has(it.jobId))).toBe(false);

      // Claim 2 items from the first page -> next poll exposes the previously deferred 2 tail jobs.
      for (let k = 0; k < 2; k += 1) {
        const targetItem = items1[k]!;
        const cl = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: `corr-cap-cl-${k}`,
          requestId: `req-cap-cl-${k}`,
          runId: targetItem.runId,
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: `proc-cap-${k}`,
          jobId: targetItem.jobId,
          expectedEligibilityGeneration: targetItem.eligibilityGeneration,
        });
        expect(cl.status, JSON.stringify(cl.body)).toBe(200);
      }

      const http2 = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
        ...inboxReq,
        correlationId: 'corr-cap-in2',
        requestId: 'req-cap-in2',
      });
      expect(http2.status).toBe(200);
      expect(Value.Check(inboxSchema, http2.body)).toBe(true);
      const items2 = http2.body.items as Array<{
        runId: string;
        jobId: string;
        eligibilityGeneration: number;
      }>;
      expect(items2).toHaveLength(200);
      expect(items2.filter((it) => lastRunJobIds.has(it.jobId))).toHaveLength(2);

      // Claim 2 more -> next poll drains cleanly to 198 remaining valid items.
      for (let k = 0; k < 2; k += 1) {
        const targetItem = items2[k]!;
        const cl = await ctx.callHttp('/v1/shared/verification/claim', ctx.qaToken, {
          contractVersion: '1.0',
          correlationId: `corr-cap-cl2-${k}`,
          requestId: `req-cap-cl2-${k}`,
          runId: targetItem.runId,
          scopeId: 'scope',
          sessionId: qaSession.sessionId,
          sessionGeneration: qaSession.generation,
          processInstanceId: `proc-cap2-${k}`,
          jobId: targetItem.jobId,
          expectedEligibilityGeneration: targetItem.eligibilityGeneration,
        });
        expect(cl.status, JSON.stringify(cl.body)).toBe(200);
      }
      const http3 = await ctx.callHttp('/v1/shared/verification/inbox', ctx.qaToken, {
        ...inboxReq,
        correlationId: 'corr-cap-in3',
        requestId: 'req-cap-in3',
      });
      expect(http3.status).toBe(200);
      expect(Value.Check(inboxSchema, http3.body)).toBe(true);
      expect((http3.body.items as unknown[]).length).toBe(198);
    } finally {
      await ctx.close();
    }
  });
});
