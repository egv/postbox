import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedAssignmentRecord,
  SharedOutcomeRecord,
  SharedRunRecord,
  SharedScopeRecord,
  VerificationCandidateIdentity,
  VerificationQaIdentity,
} from '../../src/domain/shared';
import type { RunGitState, TaskAttemptGitRecord } from '../../src/domain/wave1-types';
import * as CandidatePreservationModule from '../../src/adapters/candidate-preservation';
import * as SharedServiceModule from '../../src/services/shared';
import * as VerificationDiffModule from '../../src/domain/verification-diff';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload, type Store } from '../../src/store/store';
import { selectReworkBase } from '../../src/services/rework-base-authority';
import {
  SharedVerificationJobs,
  type SharedVerificationJobsCollaborators,
} from '../../src/services/shared/shared-verification-jobs';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic Test',
      GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic Test',
      GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
    },
  }).trim();
}

function writeRepoFile(repo: string, relPath: string, content: string, executable = false): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  if (executable) chmodSync(full, 0o755);
}

function createSyntheticRepo(): { repo: string; baseSha: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c1a-repo-')));
  tempDirs.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'core.hooksPath', '/dev/null']);
  // Repeatable substantive content (> 4 lines) so Git `-M` detects renames deterministically.
  const sharedContent = [
    'export function syntheticGuardedModule(value: number): number {',
    '  const normalized = Number.isFinite(value) ? value : 0;',
    '  const shifted = normalized + 42;',
    '  const doubled = shifted * 2;',
    '  return doubled - 84;',
    '}',
    '',
  ].join('\n');
  writeRepoFile(repo, 'guarded/module.ts', sharedContent);
  writeRepoFile(repo, 'guarded/remove-me.ts', 'export const obsolete = true;\n');
  writeRepoFile(repo, 'docs/readme.md', '# Synthetic Repo\n');
  writeRepoFile(repo, 'plain/source.ts', sharedContent);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base']);
  return { repo, baseSha: git(repo, ['rev-parse', 'HEAD']) };
}

function makeCandidateIdentity(
  baseSha: string,
  commitSha: string,
  treeSha: string,
  sourceDigest: string,
  overrides: Partial<VerificationCandidateIdentity> = {},
): VerificationCandidateIdentity {
  return {
    kind: 'candidate',
    scopeId: 'scope-c1a',
    runId: 'run-c1a',
    taskId: 'task-c1a',
    workAttempt: 0,
    originalProducerMemberId: 'member-producer-1',
    originalProducerUserId: 'user-producer-1',
    baseSha,
    commitSha,
    treeSha,
    sourceDigest,
    ...overrides,
  };
}

function makeQaIdentity(
  integratedCommitSha: string,
  integratedTreeSha: string,
  overrides: Partial<VerificationQaIdentity> = {},
): VerificationQaIdentity {
  return {
    kind: 'integrated_qa',
    scopeId: 'scope-c1a',
    runId: 'run-c1a',
    qaAttempt: 1,
    integratedCommitSha,
    integratedTreeSha,
    ...overrides,
  };
}

function makeRunGitState(
  baseSha: string,
  integrationSha: string,
  overrides: Partial<RunGitState> = {},
): RunGitState {
  return {
    crewRunId: 'run-c1a',
    tenantId: 'default',
    baseBranch: 'main',
    baseSha,
    integrationBranch: 'postbox/run-run-c1a',
    integrationSha,
    updatedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function makeTaskAttemptGit(
  baseSha: string,
  overrides: Partial<TaskAttemptGitRecord> = {},
): TaskAttemptGitRecord {
  return {
    crewRunId: 'run-c1a',
    tenantId: 'default',
    taskId: 'task-c1a',
    attempt: 0,
    baseSha,
    reviewedSha: null,
    integratedSha: null,
    rescueRef: null,
    updatedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function makeWorkAssignment(
  overrides: Partial<SharedAssignmentRecord> = {},
): SharedAssignmentRecord {
  return {
    assignmentId: 'assign-work-0',
    kind: 'work',
    runId: 'run-c1a',
    scopeId: 'scope-c1a',
    taskId: 'task-c1a',
    attempt: 0,
    credentialId: 'cred-1',
    userId: 'user-producer-1',
    poolId: 'pool-c1a',
    hostId: 'host-1',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    generation: 1,
    memberId: 'member-producer-1',
    workspaceId: 'ws-1',
    tokenHash: sha256('token-1'),
    processInstanceId: 'proc-1',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: '2026-12-21T01:00:00.000Z',
    renewBy: '2026-12-21T00:20:00.000Z',
    noProgressDeadlineAt: '2026-12-21T00:30:00.000Z',
    continuousDeadlineAt: '2026-12-21T02:00:00.000Z',
    state: 'active',
    requiredChecks: [],
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    invitationMessageId: 'inv-1',
    ...overrides,
  };
}

function makeCompletedOutcome(
  sourceDigest: string,
  overrides: Partial<SharedOutcomeRecord> = {},
): SharedOutcomeRecord {
  return {
    taskId: 'task-c1a',
    attempt: 0,
    assignmentId: 'assign-work-0',
    outcome: 'completed',
    sourceDigest,
    evidenceDigest: sha256('evidence-0'),
    checks: [],
    checksDigest: sha256('checks-0'),
    artifacts: [],
    completedAt: '2026-12-21T00:05:00.000Z',
    ...overrides,
  };
}

function makeCoordination(
  assignments: SharedAssignmentRecord[] = [],
  outcomes: SharedOutcomeRecord[] = [],
) {
  return {
    coordinatorActorId: 'coord-1',
    invitations: [],
    assignments,
    outcomes,
    reviewBindings: [],
    quarantines: [],
    recoveries: [],
    invitationGeneration: 0,
  };
}

function makePolicy() {
  const pin = (seed: string) => ({
    profileVersion: '1.0',
    profileDigest: sha256(`profile:${seed}`),
    inputsDigest: sha256(`inputs:${seed}`),
  });
  return deriveEffectiveVerificationPolicy(
    {
      policyVersion: '1',
      checks: {
        'synthetic.baseline': pin('baseline'),
        'synthetic.guarded-work': pin('guarded-work'),
        'synthetic.guarded-review': pin('guarded-review'),
        'synthetic.guarded-qa': pin('guarded-qa'),
        'synthetic.qa-pinned': pin('qa-pinned'),
      },
      rules: [
        {
          id: 'always-baseline',
          match: { labels: ['synthetic'], roles: ['dev'] },
          requireChecks: ['synthetic.baseline'],
        },
        {
          id: 'guarded-paths-work',
          match: { roles: ['dev'], paths: ['guarded/**'] },
          requireChecks: ['synthetic.guarded-work'],
        },
        {
          id: 'guarded-paths-review',
          match: { roles: ['reviewer'], paths: ['guarded/**'] },
          requireChecks: ['synthetic.guarded-review'],
        },
        {
          id: 'guarded-paths-qa',
          match: { roles: ['qa'], paths: ['guarded/**'] },
          requireChecks: ['synthetic.guarded-qa'],
        },
      ],
    },
    { issueLabels: ['synthetic'], paths: [] },
  );
}

function makeScope(overrides: Partial<SharedScopeRecord> = {}): SharedScopeRecord {
  return {
    tenantId: 'default',
    scopeId: 'scope-c1a',
    installationId: 'inst-c1a',
    repositoryId: 'owner/repo',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integ-c1a',
    eligibleLabel: 'postbox',
    allowedPoolIds: ['pool-c1a'],
    plannerPoolIds: ['pool-c1a'],
    requiredChecks: [],
    enabled: true,
    acceptedDesignReceiptId: 'design-c1a',
    mailboxes: {
      worker: 'worker-mailbox',
      reviewer: 'reviewer-mailbox',
      qa: 'qa-mailbox',
    },
    maxConcurrent: 4,
    reviewIndependence: 'distinct_user',
    revision: 0,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function makeRunMetadata(
  overrides: Partial<SharedRunRecord & { issueLabels?: string[] }> = {},
  optedIn = true,
): SharedRunRecord & { issueLabels?: string[] } {
  const policy = optedIn ? makePolicy() : undefined;
  return {
    tenantId: 'default',
    runId: 'run-c1a',
    scopeId: 'scope-c1a',
    parentIssueId: 'issue-101',
    issueLabels: ['synthetic'],
    projectionState: 'confirmed',
    planningState: 'planned',
    planningAttempt: 0,
    waitReason: 'none',
    ownerNeeded: false,
    requiredChecks: [],
    taskLabels: {
      'task-c1a': {
        key: 'task-c1a',
        title: 'Synthetic C1a task',
        integration: false,
        capabilities: [],
        reviewCapabilities: [],
        ...(optedIn ? { workChecks: ['synthetic.baseline'], reviewChecks: [] } : {}),
      },
    },
    memberIdentities: [],
    coordination: makeCoordination([makeWorkAssignment()]),
    ...(policy ? { effectiveVerificationPolicy: policy } : {}),
    ...(optedIn ? { qaStage: 'required', qaAttempt: 0 } : {}),
    ...overrides,
  };
}

function openStore(kind: 'memory' | 'sqlite'): { store: Store; close: () => void } {
  if (kind === 'memory') {
    return { store: new MemoryStore(), close: () => {} };
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c1a-db-')));
  tempDirs.push(dir);
  const store = new SqliteStore(join(dir, 'postbox.sqlite'));
  return { store, close: () => store.close() };
}

type ResolveCandidateDiffFn = (
  repositoryPath: string,
  repositoryId: string,
  expected: VerificationCandidateIdentity,
) => Promise<Record<string, unknown>>;

type ResolveQaDiffFn = (
  repositoryPath: string,
  baseSha: string,
  expected: VerificationQaIdentity,
) => Promise<Record<string, unknown>>;

type ResolveStageChecksFn = (
  metadata: SharedRunRecord,
  scope: SharedScopeRecord,
  input: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type ParseDiffTreeFn = (stdout: Buffer) => {
  entries: Array<Record<string, unknown>>;
  actualPaths: string[];
};

const getResolveCandidateDiff = (): ResolveCandidateDiffFn => {
  const fn = (CandidatePreservationModule as Record<string, unknown>).resolveTrustedCandidateDiff;
  expect(typeof fn).toBe('function');
  return fn as ResolveCandidateDiffFn;
};

const getResolveQaDiff = (): ResolveQaDiffFn => {
  const fn = (CandidatePreservationModule as Record<string, unknown>).resolveTrustedQaDiff;
  expect(typeof fn).toBe('function');
  return fn as ResolveQaDiffFn;
};

const getResolveStageChecks = (): ResolveStageChecksFn => {
  const fn = (SharedServiceModule as Record<string, unknown>).resolveTrustedStageChecks;
  expect(typeof fn).toBe('function');
  return fn as ResolveStageChecksFn;
};

const getParseDiffTree = (): ParseDiffTreeFn => {
  const fn = (VerificationDiffModule as Record<string, unknown>).parseDiffTreeRawZ;
  expect(typeof fn).toBe('function');
  return fn as ParseDiffTreeFn;
};

describe('C1a trusted complete actual diff & monotonic stage check policy', () => {
  for (const storeKind of ['memory', 'sqlite'] as const) {
    it(`deletion of a guarded path triggers required stage checks monotonically (${storeKind})`, async () => {
      const { store, close } = openStore(storeKind);
      try {
        const { repo, baseSha } = createSyntheticRepo();
        rmSync(join(repo, 'guarded/remove-me.ts'));
        git(repo, ['add', '-A']);
        git(repo, ['commit', '-m', 'delete guarded file']);
        const commitSha = git(repo, ['rev-parse', 'HEAD']);
        const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
        const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          baseSha,
          commitSha,
        );
        const target = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);
        const diff = await getResolveCandidateDiff()(repo, 'owner/repo', target);
        expect(diff.actualPaths).toEqual(['guarded/remove-me.ts']);

        const scope = makeScope();
        // Separate work-phase (active assignment, no completed outcome, no recorded reviewedSha)
        const workMetadata = makeRunMetadata({
          coordination: makeCoordination([makeWorkAssignment({ state: 'active', sourceDigest })]),
        });
        store.putSharedScope(scope);
        store.putSharedRun(workMetadata);
        store.upsertRunGitState(makeRunGitState(baseSha, baseSha));
        store.upsertTaskAttemptGit(makeTaskAttemptGit(baseSha, { reviewedSha: null }));

        const loadedWork = store.getSharedRun('default', 'run-c1a')!;
        const runGitState = store.getRunGitState('default', 'run-c1a')!;
        const workAttemptGit = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;

        const workResolved = await getResolveStageChecks()(loadedWork, scope, {
          stage: 'work',
          taskId: 'task-c1a',
          repositoryPath: repo,
          runGitState,
          taskAttemptGit: workAttemptGit,
          expectedTaskAttempt: 0,
          target,
          policyDigest: loadedWork.effectiveVerificationPolicy!.policyDigest,
        });
        expect(workResolved.optedIn).toBe(true);
        expect(workResolved.actualPaths).toEqual(['guarded/remove-me.ts']);
        expect(workResolved.requiredChecks).toContain('synthetic.baseline');
        expect(workResolved.requiredChecks).toContain('synthetic.guarded-work');

        // Separate review-phase (completed assignment -> completed outcome, recorded reviewedSha)
        const reviewMetadata = makeRunMetadata({
          coordination: makeCoordination(
            [makeWorkAssignment({ state: 'completed', sourceDigest })],
            [makeCompletedOutcome(sourceDigest)],
          ),
        });
        store.putSharedRun(reviewMetadata);
        store.upsertTaskAttemptGit(makeTaskAttemptGit(baseSha, { reviewedSha: commitSha }));
        const loadedReview = store.getSharedRun('default', 'run-c1a')!;
        const reviewAttemptGit = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;

        const reviewResolved = await getResolveStageChecks()(loadedReview, scope, {
          stage: 'review',
          taskId: 'task-c1a',
          repositoryPath: repo,
          runGitState,
          taskAttemptGit: reviewAttemptGit,
          expectedTaskAttempt: 0,
          target,
          policyDigest: loadedReview.effectiveVerificationPolicy!.policyDigest,
        });
        expect(reviewResolved.actualPaths).toEqual(['guarded/remove-me.ts']);
        expect(reviewResolved.requiredChecks).toContain('synthetic.guarded-review');
      } finally {
        close();
      }
    });
  }

  it('rename from guarded oldPath to unguarded newPath triggers required checks (both sides of rename)', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    git(repo, ['mv', 'guarded/module.ts', 'plain/moved-out.ts']);
    git(repo, ['commit', '-m', 'rename guarded to unguarded']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
      repo,
      'owner/repo',
      baseSha,
      commitSha,
    );
    const target = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);
    const diff = await getResolveCandidateDiff()(repo, 'owner/repo', target);
    expect(diff.actualPaths).toEqual(['guarded/module.ts', 'plain/moved-out.ts']);

    const metadata = makeRunMetadata();
    const resolved = await getResolveStageChecks()(metadata, makeScope(), {
      stage: 'work',
      taskId: 'task-c1a',
      repositoryPath: repo,
      runGitState: makeRunGitState(baseSha, baseSha),
      expectedTaskAttempt: 0,
      target,
      policyDigest: metadata.effectiveVerificationPolicy!.policyDigest,
    });
    expect(resolved.actualPaths).toEqual(['guarded/module.ts', 'plain/moved-out.ts']);
    expect(resolved.requiredChecks).toContain('synthetic.baseline');
    expect(resolved.requiredChecks).toContain('synthetic.guarded-work');
  });

  it('rename from unguarded oldPath to guarded newPath triggers required checks (both sides of rename)', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    git(repo, ['mv', 'plain/source.ts', 'guarded/moved-in.ts']);
    git(repo, ['commit', '-m', 'rename unguarded to guarded']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
      repo,
      'owner/repo',
      baseSha,
      commitSha,
    );
    const target = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);
    const diff = await getResolveCandidateDiff()(repo, 'owner/repo', target);
    expect(diff.actualPaths).toEqual(['guarded/moved-in.ts', 'plain/source.ts']);

    const metadata = makeRunMetadata({
      coordination: makeCoordination(
        [makeWorkAssignment({ state: 'completed', sourceDigest })],
        [makeCompletedOutcome(sourceDigest)],
      ),
    });
    const resolved = await getResolveStageChecks()(metadata, makeScope(), {
      stage: 'review',
      taskId: 'task-c1a',
      repositoryPath: repo,
      runGitState: makeRunGitState(baseSha, commitSha),
      taskAttemptGit: makeTaskAttemptGit(baseSha, { reviewedSha: commitSha }),
      expectedTaskAttempt: 0,
      target,
      policyDigest: metadata.effectiveVerificationPolicy!.policyDigest,
    });
    expect(resolved.actualPaths).toEqual(['guarded/moved-in.ts', 'plain/source.ts']);
    expect(resolved.requiredChecks).toContain('synthetic.guarded-review');
  });

  it('rejects caller-supplied diffs, missing authority, and removes misleading attestation mint export', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    git(repo, ['mv', 'guarded/module.ts', 'plain/moved-out.ts']);
    git(repo, ['commit', '-m', 'rename guarded to unguarded']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
      repo,
      'owner/repo',
      baseSha,
      commitSha,
    );
    const target = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);
    const metadata = makeRunMetadata();
    const scope = makeScope();
    const policyDigest = metadata.effectiveVerificationPolicy!.policyDigest;
    const runGitState = makeRunGitState(baseSha, baseSha);

    // Exported mint registry must NOT be exposed from src/domain/verification-diff.ts (Finding 4 [P3])
    expect(
      (VerificationDiffModule as Record<string, unknown>).mintCoordinatorGitActualDiff,
    ).toBeUndefined();

    // Pure structural validator remains cleanly separate
    const forgedEmptyDiff = VerificationDiffModule.buildTrustedActualDiff({
      target,
      baseSha,
      commitSha,
      treeSha,
      sourceDigest,
      entries: [],
    });
    expect(
      VerificationDiffModule.validateActualDiffStructureForTarget(forgedEmptyDiff, 'work', target),
    ).toMatchObject({ ok: true });

    // Authoritative stage resolver rejects ANY caller-supplied diff (empty or non-empty subset)
    await expect(
      getResolveStageChecks()(metadata, scope, {
        stage: 'work',
        taskId: 'task-c1a',
        expectedTaskAttempt: 0,
        target,
        diff: forgedEmptyDiff,
        policyDigest,
      }),
    ).rejects.toThrow();

    const forgedSubsetDiff = VerificationDiffModule.buildTrustedActualDiff({
      target,
      baseSha,
      commitSha,
      treeSha,
      sourceDigest,
      entries: [
        {
          status: 'A',
          oldMode: '000000',
          newMode: '100644',
          oldOid: '0'.repeat(40),
          newOid: 'a'.repeat(40),
          path: 'plain/moved-out.ts',
        },
      ],
    });
    await expect(
      getResolveStageChecks()(metadata, scope, {
        stage: 'work',
        taskId: 'task-c1a',
        repositoryPath: repo,
        runGitState,
        expectedTaskAttempt: 0,
        target,
        diff: forgedSubsetDiff,
        policyDigest,
      }),
    ).rejects.toThrow();

    // Missing repository authority fails closed even with valid pins
    await expect(
      getResolveStageChecks()(metadata, scope, {
        stage: 'work',
        taskId: 'task-c1a',
        runGitState,
        expectedTaskAttempt: 0,
        target,
        policyDigest,
      }),
    ).rejects.toThrow(/repository/i);

    // Pure structural validator rejects untrusted/tampered copies
    const realDiff = await getResolveCandidateDiff()(repo, 'owner/repo', target);
    expect(
      VerificationDiffModule.validateActualDiffStructureForTarget(
        { ...realDiff, trusted: false },
        'work',
        target,
      ),
    ).toMatchObject({ ok: false, code: 'DEPENDENCY_BLOCKED' });
    expect(
      VerificationDiffModule.validateActualDiffStructureForTarget(
        { ...realDiff, actualPaths: ['plain/moved-out.ts'] },
        'work',
        target,
      ),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // Mismatched base/commit/tree/sourceDigest at adapter boundary
    await expect(
      getResolveCandidateDiff()(
        repo,
        'owner/repo',
        makeCandidateIdentity(baseSha, commitSha, sha256('wrong').slice(0, 40), sourceDigest),
      ),
    ).rejects.toThrow(/tree/i);

    await expect(
      getResolveCandidateDiff()(
        repo,
        'owner/repo',
        makeCandidateIdentity(baseSha, commitSha, treeSha, sha256('wrong-source')),
      ),
    ).rejects.toThrow(/source/i);

    // Mismatched policyDigest
    await expect(
      getResolveStageChecks()(metadata, scope, {
        stage: 'work',
        taskId: 'task-c1a',
        repositoryPath: repo,
        runGitState,
        expectedTaskAttempt: 0,
        target,
        policyDigest: sha256('wrong-policy'),
      }),
    ).rejects.toThrow(/policy/i);
  });

  for (const storeKind of ['memory', 'sqlite'] as const) {
    it(`fences current task attempt, work reviewedSha, completed assignment, and scope/tenant equality (${storeKind})`, async () => {
      const { store, close } = openStore(storeKind);
      try {
        const { repo, baseSha } = createSyntheticRepo();

        // Commit A -> B -> C (B touches guarded file, C touches docs only)
        writeRepoFile(repo, 'guarded/step1.ts', 'export const step1 = true;\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'step 1 guarded change (B)']);
        const commitB = git(repo, ['rev-parse', 'HEAD']);

        writeRepoFile(repo, 'docs/step2.md', '# Step 2 docs only (C)\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'step 2 unguarded docs change (C)']);
        const commitC = git(repo, ['rev-parse', 'HEAD']);
        const treeC = git(repo, ['rev-parse', `${commitC}^{tree}`]);

        const sourceDigestAC = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          baseSha,
          commitC,
        );
        const sourceDigestBC = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          commitB,
          commitC,
        );
        const sourceDigestAB = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          baseSha,
          commitB,
        );

        const scope = makeScope();
        const policyDigest = makePolicy().policyDigest;
        store.putSharedScope(scope);
        store.upsertRunGitState(makeRunGitState(baseSha, commitC));

        // --- Finding 1a: work with taskAttemptGit.reviewedSha=B and target C MUST fail closed ---
        const workMeta = makeRunMetadata({
          coordination: makeCoordination([makeWorkAssignment({ state: 'active', attempt: 0 })]),
        });
        store.putSharedRun(workMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: commitB }),
        );
        const loadedWork = store.getSharedRun('default', 'run-c1a')!;
        const runGitState = store.getRunGitState('default', 'run-c1a')!;
        const attempt0GitB = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;

        await expect(
          getResolveStageChecks()(loadedWork, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: attempt0GitB,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(baseSha, commitC, treeC, sourceDigestAC),
            policyDigest,
          }),
        ).rejects.toThrow(/reviewed/i);

        // Missing expectedTaskAttempt MUST fail closed on work
        await expect(
          getResolveStageChecks()(loadedWork, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            target: makeCandidateIdentity(baseSha, commitC, treeC, sourceDigestAC),
            policyDigest,
          }),
        ).rejects.toThrow(/attempt/i);

        // Pre-publication work (reviewedSha=null) STILL passes and catches commit B's guarded change
        store.upsertTaskAttemptGit(makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: null }));
        const attempt0GitNull = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;
        const workResolved = await getResolveStageChecks()(loadedWork, scope, {
          stage: 'work',
          taskId: 'task-c1a',
          repositoryPath: repo,
          runGitState,
          taskAttemptGit: attempt0GitNull,
          expectedTaskAttempt: 0,
          target: makeCandidateIdentity(baseSha, commitC, treeC, sourceDigestAC),
          policyDigest,
        });
        expect(workResolved.actualPaths).toEqual(['docs/step2.md', 'guarded/step1.ts']);
        expect(workResolved.requiredChecks).toContain('synthetic.guarded-work');

        // False later ancestor B (when neither run base, integration tip, nor previous reviewed SHA) MUST fail closed
        await expect(
          getResolveStageChecks()(loadedWork, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          }),
        ).rejects.toThrow(/base/i);

        // --- Finding 1b: review with completed attempt 0 and active attempt 1 MUST reject historical target 0 ---
        const reviewReworkMeta = makeRunMetadata({
          coordination: makeCoordination(
            [
              makeWorkAssignment({
                assignmentId: 'assign-work-0',
                state: 'completed',
                attempt: 0,
                sourceDigest: sourceDigestAB,
              }),
              makeWorkAssignment({
                assignmentId: 'assign-work-1',
                state: 'active',
                attempt: 1,
                memberId: 'member-producer-2',
                userId: 'user-producer-2',
              }),
            ],
            [
              makeCompletedOutcome(sourceDigestAB, {
                assignmentId: 'assign-work-0',
                attempt: 0,
              }),
            ],
          ),
        });
        store.putSharedRun(reviewReworkMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: commitB }),
        );
        const loadedRework = store.getSharedRun('default', 'run-c1a')!;
        const attempt0Git = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;

        // Omitting expectedTaskAttempt must fail closed (target cannot pick historical attempt 0)
        await expect(
          getResolveStageChecks()(loadedRework, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: attempt0Git,
            target: makeCandidateIdentity(
              baseSha,
              commitB,
              git(repo, ['rev-parse', `${commitB}^{tree}`]),
              sourceDigestAB,
              { workAttempt: 0 },
            ),
            policyDigest,
          }),
        ).rejects.toThrow(/attempt/i);

        // Passing current expectedTaskAttempt=1 rejects historical attempt 0 outcome/target
        await expect(
          getResolveStageChecks()(loadedRework, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: attempt0Git,
            expectedTaskAttempt: 1,
            target: makeCandidateIdentity(
              baseSha,
              commitB,
              git(repo, ['rev-parse', `${commitB}^{tree}`]),
              sourceDigestAB,
              { workAttempt: 0 },
            ),
            policyDigest,
          }),
        ).rejects.toThrow();

        // Review where outcome references a non-completed (active) assignment MUST fail closed
        const badReviewMeta = makeRunMetadata({
          coordination: makeCoordination(
            [makeWorkAssignment({ state: 'active', attempt: 0, sourceDigest: sourceDigestAC })],
            [makeCompletedOutcome(sourceDigestAC, { attempt: 0 })],
          ),
        });
        store.putSharedRun(badReviewMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: commitC }),
        );
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            policyDigest,
          }),
        ).rejects.toThrow(/completed|assignment/i);

        // --- Finding 2: QA and opted-in stages reject mismatched scopeId and tenantId (even with target omitted) ---
        const qaMeta = makeRunMetadata({
          qaStage: 'required',
          qaAttempt: 1,
          qaChecks: ['synthetic.qa-pinned'],
          reviewedIntegrationSha: commitC,
          reviewedIntegrationTreeSha: treeC,
        });
        store.putSharedRun(qaMeta);
        const loadedQa = store.getSharedRun('default', 'run-c1a')!;

        // Valid QA succeeds with matching scope/tenant
        const qaResolved = await getResolveStageChecks()(loadedQa, scope, {
          stage: 'qa',
          repositoryPath: repo,
          runGitState,
          policyDigest,
        });
        expect(qaResolved.actualPaths).toEqual(['docs/step2.md', 'guarded/step1.ts']);
        expect(qaResolved.requiredChecks).toContain('synthetic.qa-pinned');
        expect(qaResolved.requiredChecks).toContain('synthetic.guarded-qa');

        // Mismatched scope record T with target omitted MUST fail closed
        await expect(
          getResolveStageChecks()(loadedQa, makeScope({ scopeId: 'scope-other' }), {
            stage: 'qa',
            repositoryPath: repo,
            runGitState,
            policyDigest,
          }),
        ).rejects.toThrow(/scope/i);

        // Mismatched tenantId with target omitted MUST fail closed
        await expect(
          getResolveStageChecks()(loadedQa, makeScope({ tenantId: 'tenant-other' }), {
            stage: 'qa',
            repositoryPath: repo,
            runGitState,
            policyDigest,
          }),
        ).rejects.toThrow(/tenant/i);

        // Restored [P3] control: wrong-producer on work MUST fail closed
        await expect(
          getResolveStageChecks()(loadedWork, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: attempt0GitNull,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(baseSha, commitC, treeC, sourceDigestAC, {
              originalProducerMemberId: 'member-wrong',
              originalProducerUserId: 'user-wrong',
            }),
            policyDigest,
          }),
        ).rejects.toThrow(/producer/i);

        // Restored [P3] control: wrong-producer on review MUST fail closed
        const validReviewMeta = makeRunMetadata({
          coordination: makeCoordination(
            [makeWorkAssignment({ state: 'completed', attempt: 0, sourceDigest: sourceDigestAC })],
            [makeCompletedOutcome(sourceDigestAC, { attempt: 0 })],
          ),
        });
        store.putSharedRun(validReviewMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: commitC }),
        );
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(baseSha, commitC, treeC, sourceDigestAC, {
              originalProducerMemberId: 'member-wrong',
              originalProducerUserId: 'user-wrong',
            }),
            policyDigest,
          }),
        ).rejects.toThrow(/producer/i);

        // Restored [P3] control: missing QA pin MUST fail closed
        const missingQaPinMeta = makeRunMetadata({
          qaStage: 'required',
          qaAttempt: 1,
          qaChecks: ['synthetic.qa-pinned'],
          reviewedIntegrationSha: undefined,
          reviewedIntegrationTreeSha: undefined,
        });
        store.putSharedRun(missingQaPinMeta);
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'qa',
            repositoryPath: repo,
            runGitState,
            policyDigest,
          }),
        ).rejects.toThrow(/qa|pin/i);

        // Restored [P3] control: integration SHA mismatch on QA MUST fail closed
        const mismatchedIntegrationState = makeRunGitState(baseSha, commitB);
        await expect(
          getResolveStageChecks()(loadedQa, scope, {
            stage: 'qa',
            repositoryPath: repo,
            runGitState: mismatchedIntegrationState,
            policyDigest,
          }),
        ).rejects.toThrow(/integration/i);
      } finally {
        close();
      }
    });

    it(`accepts authorized advanced-integration and rework attempt bases while preserving run-pin policy coverage (${storeKind})`, async () => {
      const { store, close } = openStore(storeKind);
      try {
        const { repo, baseSha } = createSyntheticRepo();

        // A -> B (guarded change integrated or previously reviewed) -> C (docs only)
        writeRepoFile(repo, 'guarded/step1.ts', 'export const step1 = true;\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'guarded base B']);
        const commitB = git(repo, ['rev-parse', 'HEAD']);

        writeRepoFile(repo, 'docs/step2.md', '# Docs only C\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'docs only C']);
        const commitC = git(repo, ['rev-parse', 'HEAD']);
        const treeC = git(repo, ['rev-parse', `${commitC}^{tree}`]);

        const sourceDigestBC = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          commitB,
          commitC,
        );
        const scope = makeScope();
        const policyDigest = makePolicy().policyDigest;
        store.putSharedScope(scope);

        // 1. Advanced integration pin: run base A, runGitState.integrationSha = B, attempt base = B, candidate = B -> C
        store.upsertRunGitState(makeRunGitState(baseSha, commitB));
        const advMeta = makeRunMetadata({
          coordination: makeCoordination([
            makeWorkAssignment({ state: 'active', attempt: 0, sourceDigest: sourceDigestBC }),
          ]),
        });
        store.putSharedRun(advMeta);
        store.upsertTaskAttemptGit(makeTaskAttemptGit(commitB, { attempt: 0, reviewedSha: null }));

        const advResolved = await getResolveStageChecks()(
          store.getSharedRun('default', 'run-c1a')!,
          scope,
          {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState: store.getRunGitState('default', 'run-c1a')!,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          },
        );
        expect(advResolved.baseSha).toBe(commitB);
        expect(advResolved.sourceDigest).toBe(sourceDigestBC);
        expect(advResolved.actualPaths).toEqual(['docs/step2.md']);
        // Full policy coverage from run pin A still applies!
        expect(advResolved.requiredChecks).toContain('synthetic.guarded-work');

        // 2. Rework pin: attempts 1 and 2 produced no source; attempt 3 resumes reviewed attempt 0.
        store.upsertRunGitState(makeRunGitState(baseSha, baseSha));
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, { attempt: 0, reviewedSha: commitB }),
        );
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(commitB, { attempt: 3, reviewedSha: commitC }),
        );
        const sourceDigestAB = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          baseSha,
          commitB,
        );
        const priorOutcome = makeCompletedOutcome(sourceDigestAB, {
          artifacts: [
            {
              kind: 'source',
              uri: `https://artifacts.example/source/${sourceDigestAB}`,
              digest: sourceDigestAB,
              shareWithTaskIds: ['task-c1a'],
            },
            {
              kind: 'evidence',
              uri: `https://artifacts.example/evidence/${sha256('evidence-0')}`,
              digest: sha256('evidence-0'),
              shareWithTaskIds: ['task-c1a'],
            },
          ],
        });
        const reworkMeta = makeRunMetadata({
          coordination: makeCoordination(
            [
              makeWorkAssignment({
                assignmentId: 'assign-work-0',
                state: 'completed',
                attempt: 0,
                sourceDigest: sourceDigestAB,
              }),
              makeWorkAssignment({
                assignmentId: 'assign-work-3',
                state: 'completed',
                attempt: 3,
                sourceDigest: sourceDigestBC,
              }),
            ],
            [
              priorOutcome,
              makeCompletedOutcome(sourceDigestBC, {
                assignmentId: 'assign-work-3',
                attempt: 3,
              }),
            ],
          ),
        });
        store.putSharedRun(reworkMeta);
        store.putAttemptSource('default', 'run-c1a', 'task-c1a', 0, {
          assignmentId: priorOutcome.assignmentId,
          sourceDigest: sourceDigestAB,
        });
        const selectedReworkBase = selectReworkBase(store, 'default', 'run-c1a', 'task-c1a', 3)!;

        const reworkInput = {
          stage: 'review',
          taskId: 'task-c1a',
          repositoryPath: repo,
          runGitState: store.getRunGitState('default', 'run-c1a')!,
          taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 3)!,
          previousTaskAttemptGit: selectedReworkBase.git,
          previousReworkBinding: selectedReworkBase.binding,
          expectedTaskAttempt: 3,
          target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC, {
            workAttempt: 3,
          }),
          policyDigest,
        };
        const reworkResolved = await getResolveStageChecks()(reworkMeta, scope, reworkInput);
        expect(reworkResolved.baseSha).toBe(commitB);
        expect(reworkResolved.sourceDigest).toBe(sourceDigestBC);
        expect(reworkResolved.actualPaths).toEqual(['docs/step2.md']);
        // Full policy coverage from run pin A still applies!
        expect(reworkResolved.requiredChecks).toContain('synthetic.guarded-review');
        await expect(
          getResolveStageChecks()(reworkMeta, scope, {
            ...reworkInput,
            target: { ...reworkInput.target, workAttempt: 0 },
          }),
        ).rejects.toThrow(/attempt|identity/i);
        const missingEvidence = structuredClone(reworkMeta);
        missingEvidence.coordination!.outcomes[0]!.artifacts = [];
        await expect(getResolveStageChecks()(missingEvidence, scope, reworkInput)).rejects.toThrow(
          /base/i,
        );

        const now = '2026-12-21T00:10:00.000Z';
        store.insertCrewRun({
          id: 'run-c1a',
          tenantId: 'default',
          brief: 'Nonadjacent rework verification',
          workingContext: { repoPath: repo, isolation: 'shared' },
          config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 4, models: {} },
          state: 'executing',
          summary: null,
          createdAt: now,
          updatedAt: now,
        });
        store.insertTask({
          id: 'task-c1a',
          tenantId: 'default',
          crewRunId: 'run-c1a',
          description: 'Reviewed source survives empty attempts',
          dependsOn: [],
          state: 'completed',
          claimedBy: null,
          attempt: 3,
          createdAt: now,
          updatedAt: now,
        });
        const jobs = new SharedVerificationJobs(store, new FakeClock(), {}, 'default', {
          getSharedRepoPath: () => repo,
          hasPullRequestAdapter: () => false,
        } as unknown as SharedVerificationJobsCollaborators<never>);
        const snapshot = await jobs.resolveAuthoritativeStageSnapshot({
          scopeId: scope.scopeId,
          runId: reworkMeta.runId,
          stage: 'review',
          target: reworkInput.target,
          policyDigest,
        });
        const checkId = snapshot.resolved.requiredChecks[0]!;
        const checkPin = reworkMeta.effectiveVerificationPolicy!.checks[checkId]!;
        const requiredChecks = [...snapshot.resolved.requiredChecks].sort().map((id) => ({
          checkId: id,
          stage: 'review',
          profileVersion: reworkMeta.effectiveVerificationPolicy!.checks[id]!.profileVersion,
          profileDigest: reworkMeta.effectiveVerificationPolicy!.checks[id]!.profileDigest,
        }));
        const derived = SharedServiceModule.deriveVerificationJobIdentity({
          scopeId: scope.scopeId,
          runId: reworkMeta.runId,
          stage: 'review',
          target: reworkInput.target,
          checkId,
          profileVersion: checkPin.profileVersion,
          profileDigest: checkPin.profileDigest,
          inputsDigest: checkPin.inputsDigest!,
          policyDigest,
          requiredChecksDigest: sha256(canonicalCrewPayload(requiredChecks)),
        });
        expect(
          jobs.upsertPendingVerificationJobInTx(reworkMeta, scope, derived, snapshot, now).created,
        ).toBe(true);

        // Attempt 1 is empty; attempt 2 retained metadata but no valid source binding.
        // Its Git/outcome rows must not supersede the fully bound attempt 0.
        const unboundNewerSource = structuredClone(reworkMeta);
        unboundNewerSource.coordination!.assignments.push(
          makeWorkAssignment({
            assignmentId: 'assign-work-2',
            state: 'completed',
            attempt: 2,
            sourceDigest: sourceDigestAB,
          }),
        );
        unboundNewerSource.coordination!.outcomes.push({
          ...priorOutcome,
          assignmentId: 'assign-work-2',
          attempt: 2,
        });
        const unboundNewerGit = makeTaskAttemptGit(baseSha, {
          attempt: 2,
          reviewedSha: commitB,
        });
        store.upsertTaskAttemptGit(unboundNewerGit);
        store.putSharedRun(unboundNewerSource);
        for (const binding of [
          undefined,
          { assignmentId: 'different-producer', sourceDigest: sourceDigestAB },
          { assignmentId: 'assign-work-2', sourceDigest: sha256('different-source') },
        ]) {
          if (binding) store.putAttemptSource('default', 'run-c1a', 'task-c1a', 2, binding);
          expect(selectReworkBase(store, 'default', 'run-c1a', 'task-c1a', 3)?.git.attempt).toBe(0);
          const fallbackSnapshot = await jobs.resolveAuthoritativeStageSnapshot({
            scopeId: scope.scopeId,
            runId: reworkMeta.runId,
            stage: 'review',
            target: reworkInput.target,
            policyDigest,
          });
          expect(fallbackSnapshot.previousReworkBaseKey).toBe(snapshot.previousReworkBaseKey);
          expect(
            jobs.upsertPendingVerificationJobInTx(unboundNewerSource, scope, derived, snapshot, now)
              .created,
          ).toBe(false);
          await expect(
            getResolveStageChecks()(unboundNewerSource, scope, {
              ...reworkInput,
              previousTaskAttemptGit: unboundNewerGit,
              previousReworkBinding: {
                source: store.getAttemptSource('default', 'run-c1a', 'task-c1a', 2),
              },
            }),
          ).rejects.toThrow(/base/i);
        }

        const changedEvidence = structuredClone(reworkMeta);
        const changedPrior = changedEvidence.coordination!.outcomes[0]!;
        changedPrior.evidenceDigest = sha256('replacement-evidence');
        changedPrior.artifacts.find((artifact) => artifact.kind === 'evidence')!.digest =
          changedPrior.evidenceDigest;
        store.putSharedRun(changedEvidence);
        expect(() =>
          jobs.upsertPendingVerificationJobInTx(changedEvidence, scope, derived, snapshot, now),
        ).toThrow(/drifted/i);

        const newerSource = structuredClone(reworkMeta);
        const sourceAssignment = newerSource.coordination!.assignments[0]!;
        newerSource.coordination!.assignments.push({
          ...sourceAssignment,
          assignmentId: 'assign-work-1',
          attempt: 1,
        });
        newerSource.coordination!.outcomes.push({
          ...priorOutcome,
          assignmentId: 'assign-work-1',
          attempt: 1,
        });
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(baseSha, {
            attempt: 1,
            reviewedSha: commitB,
          }),
        );
        store.putAttemptSource('default', 'run-c1a', 'task-c1a', 1, {
          assignmentId: 'assign-work-1',
          sourceDigest: sourceDigestAB,
        });
        store.putSharedRun(newerSource);
        expect(() =>
          jobs.upsertPendingVerificationJobInTx(newerSource, scope, derived, snapshot, now),
        ).toThrow(/drifted/i);
      } finally {
        close();
      }
    });

    it(`preserves pinned historical integration base across concurrent integration advance and rejects unpinned or unintegrated ancestors (${storeKind})`, async () => {
      const { store, close } = openStore(storeKind);
      try {
        const { repo, baseSha } = createSyntheticRepo();

        // A -> B (adds guarded/step1.ts) -> C (candidate, adds docs/step2.md)
        writeRepoFile(repo, 'guarded/step1.ts', 'export const step1 = true;\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'integration commit B']);
        const commitB = git(repo, ['rev-parse', 'HEAD']);

        writeRepoFile(repo, 'docs/step2.md', '# Candidate C\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'candidate C from B']);
        const commitC = git(repo, ['rev-parse', 'HEAD']);
        const treeC = git(repo, ['rev-parse', `${commitC}^{tree}`]);

        // Concurrent sibling integration advance: B -> D
        git(repo, ['checkout', '-b', 'sibling-d', commitB]);
        writeRepoFile(repo, 'docs/sibling.md', '# Concurrent sibling D\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'sibling integration D']);
        const commitD = git(repo, ['rev-parse', 'HEAD']);

        // Unintegrated branch from A: A -> X -> CX
        git(repo, ['checkout', '-b', 'unrelated-x', baseSha]);
        writeRepoFile(repo, 'docs/unrelated.md', '# Unrelated X\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'unrelated X']);
        const commitX = git(repo, ['rev-parse', 'HEAD']);

        writeRepoFile(repo, 'docs/from-x.md', '# Candidate from X\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'candidate from X']);
        const commitCX = git(repo, ['rev-parse', 'HEAD']);
        const treeCX = git(repo, ['rev-parse', `${commitCX}^{tree}`]);

        // Empty advancing commit on top of B (same tree as B)
        git(repo, ['checkout', '-b', 'empty-on-b', commitB]);
        git(repo, ['commit', '--allow-empty', '-m', 'empty commit on B']);
        const commitEmptyB = git(repo, ['rev-parse', 'HEAD']);
        const treeEmptyB = git(repo, ['rev-parse', `${commitEmptyB}^{tree}`]);

        const sourceDigestBC = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          commitB,
          commitC,
        );
        const sourceDigestXCX = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          commitX,
          commitCX,
        );
        const sourceDigestEmptyB = sha256('empty-primary-commit');

        const scope = makeScope();
        const policyDigest = makePolicy().policyDigest;
        store.putSharedScope(scope);
        // Integration has advanced to sibling D while candidate was pinned to historical base B
        store.upsertRunGitState(makeRunGitState(baseSha, commitD));
        store.upsertTaskAttemptGit(makeTaskAttemptGit(commitB, { attempt: 0, reviewedSha: null }));

        const workMeta = makeRunMetadata({
          coordination: makeCoordination([
            makeWorkAssignment({ state: 'active', attempt: 0, sourceDigest: sourceDigestBC }),
          ]),
        });
        store.putSharedRun(workMeta);
        const runGitState = store.getRunGitState('default', 'run-c1a')!;
        const attempt0GitB = store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!;

        // Work succeeds with pinned historical base B after integration advanced to sibling D
        const workResolved = await getResolveStageChecks()(
          store.getSharedRun('default', 'run-c1a')!,
          scope,
          {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: attempt0GitB,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          },
        );
        expect(workResolved.baseSha).toBe(commitB);
        expect(workResolved.sourceDigest).toBe(sourceDigestBC);
        expect(workResolved.actualPaths).toEqual(['docs/step2.md']);
        expect(workResolved.requiredChecks).toContain('synthetic.guarded-work');

        // Unpinned historical base B on work MUST fail closed
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          }),
        ).rejects.toThrow(/base/i);

        // Unintegrated/unrelated ancestor X MUST fail closed even if pinned in taskAttemptGit
        store.upsertTaskAttemptGit(makeTaskAttemptGit(commitX, { attempt: 0, reviewedSha: null }));
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitX, commitCX, treeCX, sourceDigestXCX),
            policyDigest,
          }),
        ).rejects.toThrow(/base/i);

        // Mismatched taskAttemptGit attempt MUST fail closed for historical base B
        store.upsertTaskAttemptGit(makeTaskAttemptGit(commitB, { attempt: 1, reviewedSha: null }));
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 1)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          }),
        ).rejects.toThrow(/base/i);

        // Review succeeds with pinned historical base B after integration advanced to sibling D
        const reviewMeta = makeRunMetadata({
          coordination: makeCoordination(
            [
              makeWorkAssignment({
                assignmentId: 'assign-work-0',
                state: 'completed',
                attempt: 0,
                sourceDigest: sourceDigestBC,
              }),
            ],
            [
              makeCompletedOutcome(sourceDigestBC, {
                assignmentId: 'assign-work-0',
                attempt: 0,
              }),
            ],
          ),
        });
        store.putSharedRun(reviewMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(commitB, { attempt: 0, reviewedSha: commitC }),
        );
        const reviewResolved = await getResolveStageChecks()(
          store.getSharedRun('default', 'run-c1a')!,
          scope,
          {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          },
        );
        expect(reviewResolved.baseSha).toBe(commitB);
        expect(reviewResolved.sourceDigest).toBe(sourceDigestBC);
        expect(reviewResolved.actualPaths).toEqual(['docs/step2.md']);
        expect(reviewResolved.requiredChecks).toContain('synthetic.guarded-review');

        // Review with pinned unintegrated ancestor X MUST fail closed
        const reviewMetaX = makeRunMetadata({
          coordination: makeCoordination(
            [
              makeWorkAssignment({
                assignmentId: 'assign-work-0',
                state: 'completed',
                attempt: 0,
                sourceDigest: sourceDigestXCX,
              }),
            ],
            [
              makeCompletedOutcome(sourceDigestXCX, {
                assignmentId: 'assign-work-0',
                attempt: 0,
              }),
            ],
          ),
        });
        store.putSharedRun(reviewMetaX);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(commitX, { attempt: 0, reviewedSha: commitCX }),
        );
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            policyDigest,
          }),
        ).rejects.toThrow(/base/i);

        // Empty primary advancing commit still fails closed
        await expect(
          getResolveCandidateDiff()(
            repo,
            'owner/repo',
            makeCandidateIdentity(commitB, commitEmptyB, treeEmptyB, sourceDigestEmptyB),
          ),
        ).rejects.toThrow(/empty/i);
      } finally {
        close();
      }
    });

    it(`allows verified empty supplemental run-base comparison for tree-restoring deletions while rejecting empty primary and caller-supplied diffs (${storeKind})`, async () => {
      const { store, close } = openStore(storeKind);
      try {
        const { repo, baseSha } = createSyntheticRepo();

        // A (readme) -> B (adds guarded/temp.ts) -> C (deletes guarded/temp.ts, restoring A's exact tree)
        writeRepoFile(repo, 'guarded/temp.ts', 'export const temp = true;\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'integration adds guarded/temp.ts (B)']);
        const commitB = git(repo, ['rev-parse', 'HEAD']);

        git(repo, ['rm', 'guarded/temp.ts']);
        git(repo, ['commit', '-m', 'candidate deletes guarded/temp.ts restoring A tree (C)']);
        const commitC = git(repo, ['rev-parse', 'HEAD']);
        const treeC = git(repo, ['rev-parse', `${commitC}^{tree}`]);
        expect(treeC).toBe(git(repo, ['rev-parse', `${baseSha}^{tree}`]));
        expect(git(repo, ['diff-tree', '-r', baseSha, commitC])).toBe('');

        // Sibling D from B so we also cover concurrent advance
        git(repo, ['checkout', '-b', 'sibling-d', commitB]);
        writeRepoFile(repo, 'docs/sibling.md', '# Sibling D\n');
        git(repo, ['add', '.']);
        git(repo, ['commit', '-m', 'sibling D']);
        const commitD = git(repo, ['rev-parse', 'HEAD']);

        // Empty primary commit on top of B
        git(repo, ['checkout', '-b', 'empty-on-b', commitB]);
        git(repo, ['commit', '--allow-empty', '-m', 'empty primary on B']);
        const commitEmptyB = git(repo, ['rev-parse', 'HEAD']);
        const treeEmptyB = git(repo, ['rev-parse', `${commitEmptyB}^{tree}`]);

        const sourceDigestBC = await CandidatePreservationModule.computeCommittedSourceDigest(
          repo,
          'owner/repo',
          commitB,
          commitC,
        );
        const sourceDigestEmptyB = sha256('empty-primary-commit');

        const scope = makeScope();
        const policyDigest = makePolicy().policyDigest;
        store.putSharedScope(scope);
        store.upsertRunGitState(makeRunGitState(baseSha, commitB));
        store.upsertTaskAttemptGit(makeTaskAttemptGit(commitB, { attempt: 0, reviewedSha: null }));

        const workMeta = makeRunMetadata({
          coordination: makeCoordination([
            makeWorkAssignment({ state: 'active', attempt: 0, sourceDigest: sourceDigestBC }),
          ]),
        });
        store.putSharedRun(workMeta);

        // Work succeeds with integrationSha=B and still requires guarded check from B->C deletion
        const workResolved = await getResolveStageChecks()(
          store.getSharedRun('default', 'run-c1a')!,
          scope,
          {
            stage: 'work',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState: store.getRunGitState('default', 'run-c1a')!,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          },
        );
        expect(workResolved.actualPaths).toEqual(['guarded/temp.ts']);
        expect(workResolved.requiredChecks).toContain('synthetic.guarded-work');

        // Review succeeds with concurrent integrationSha=D and still requires guarded check
        store.upsertRunGitState(makeRunGitState(baseSha, commitD));
        const reviewMeta = makeRunMetadata({
          coordination: makeCoordination(
            [
              makeWorkAssignment({
                assignmentId: 'assign-work-0',
                state: 'completed',
                attempt: 0,
                sourceDigest: sourceDigestBC,
              }),
            ],
            [
              makeCompletedOutcome(sourceDigestBC, {
                assignmentId: 'assign-work-0',
                attempt: 0,
              }),
            ],
          ),
        });
        store.putSharedRun(reviewMeta);
        store.upsertTaskAttemptGit(
          makeTaskAttemptGit(commitB, { attempt: 0, reviewedSha: commitC }),
        );
        const reviewResolved = await getResolveStageChecks()(
          store.getSharedRun('default', 'run-c1a')!,
          scope,
          {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState: store.getRunGitState('default', 'run-c1a')!,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
            policyDigest,
          },
        );
        expect(reviewResolved.actualPaths).toEqual(['guarded/temp.ts']);
        expect(reviewResolved.requiredChecks).toContain('synthetic.guarded-review');

        // Default resolveTrustedDiffPaths (allowEmpty=false) still rejects empty A->C
        await expect(
          CandidatePreservationModule.resolveTrustedDiffPaths(repo, baseSha, commitC),
        ).rejects.toThrow(/empty/i);

        // Empty primary commit still fails closed
        await expect(
          getResolveCandidateDiff()(
            repo,
            'owner/repo',
            makeCandidateIdentity(commitB, commitEmptyB, treeEmptyB, sourceDigestEmptyB),
          ),
        ).rejects.toThrow(/empty/i);

        // Caller-supplied empty diff still fails closed
        const forgedEmptyDiff = VerificationDiffModule.buildTrustedActualDiff({
          target: makeCandidateIdentity(commitB, commitC, treeC, sourceDigestBC),
          baseSha: commitB,
          commitSha: commitC,
          treeSha: treeC,
          sourceDigest: sourceDigestBC,
          entries: [],
        });
        await expect(
          getResolveStageChecks()(store.getSharedRun('default', 'run-c1a')!, scope, {
            stage: 'review',
            taskId: 'task-c1a',
            repositoryPath: repo,
            runGitState: store.getRunGitState('default', 'run-c1a')!,
            taskAttemptGit: store.getTaskAttemptGit('default', 'run-c1a', 'task-c1a', 0)!,
            expectedTaskAttempt: 0,
            diff: forgedEmptyDiff,
            policyDigest,
          }),
        ).rejects.toThrow();
      } finally {
        close();
      }
    });
  }

  it('rejects symlinks, forbidden paths, and non-round-tripping UTF-8 bytes in diff-tree (including both rename sides)', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    symlinkSync('docs/readme.md', join(repo, 'plain/link.md'));
    git(repo, ['add', 'plain/link.md']);
    git(repo, ['commit', '-m', 'add symlink']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    await expect(
      getResolveCandidateDiff()(
        repo,
        'owner/repo',
        makeCandidateIdentity(baseSha, commitSha, treeSha, sha256('unused')),
      ),
    ).rejects.toThrow();

    // Direct parser check for copy (C) both sides and forbidden .env path
    const copyPayload = Buffer.from(
      `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} C100\0guarded/module.ts\0plain/copy.ts\0`,
      'utf8',
    );
    expect(getParseDiffTree()(copyPayload).actualPaths).toEqual([
      'guarded/module.ts',
      'plain/copy.ts',
    ]);

    const envPayload = Buffer.from(
      `:000000 100644 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0.env.local\0`,
      'utf8',
    );
    expect(() => getParseDiffTree()(envPayload)).toThrow();

    // Non-UTF-8 bytes (0xff vs 0xfe) MUST NOT collapse via lossy UTF-8 replacement
    const nonUtf8TwoFiles = Buffer.concat([
      Buffer.from(`:000000 100644 ${'0'.repeat(40)} ${'a'.repeat(40)} A\0dir/`, 'utf8'),
      Buffer.from([0xff, 0x00]),
      Buffer.from(`:000000 100644 ${'0'.repeat(40)} ${'b'.repeat(40)} A\0dir/`, 'utf8'),
      Buffer.from([0xfe, 0x00]),
    ]);
    expect(() => getParseDiffTree()(nonUtf8TwoFiles)).toThrow(/utf-8/i);

    const nonUtf8RenameOld = Buffer.concat([
      Buffer.from(`:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} R100\0dir/`, 'utf8'),
      Buffer.from([0xff, 0x00]),
      Buffer.from('plain/renamed.ts\0', 'utf8'),
    ]);
    expect(() => getParseDiffTree()(nonUtf8RenameOld)).toThrow(/utf-8/i);

    const nonUtf8RenameNew = Buffer.concat([
      Buffer.from(
        `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} R100\0plain/orig.ts\0dir/`,
        'utf8',
      ),
      Buffer.from([0xfe, 0x00]),
    ]);
    expect(() => getParseDiffTree()(nonUtf8RenameNew)).toThrow(/utf-8/i);
  });

  it('fails closed on disabled evidence_only delivery, no-delivery scopes (distinct from qaStage off), and qaStage off', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    writeRepoFile(repo, 'guarded/new.ts', 'export const x = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add guarded file']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
      repo,
      'owner/repo',
      baseSha,
      commitSha,
    );
    const candidate = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);
    const runGitState = makeRunGitState(baseSha, commitSha);

    // 1. Disabled A5 evidence_only delivery
    const evidenceOnlyMeta = makeRunMetadata({
      taskLabels: {
        'task-c1a': {
          key: 'task-c1a',
          title: 'Synthetic C1a task',
          integration: false,
          capabilities: [],
          reviewCapabilities: [],
          deliveryMode: 'evidence_only',
        },
      },
    });
    await expect(
      getResolveStageChecks()(evidenceOnlyMeta, makeScope(), {
        stage: 'work',
        taskId: 'task-c1a',
        repositoryPath: repo,
        runGitState,
        expectedTaskAttempt: 0,
        target: candidate,
        policyDigest: evidenceOnlyMeta.effectiveVerificationPolicy!.policyDigest,
      }),
    ).rejects.toThrow(/evidence-only/i);

    // 2. No-delivery scope (no qaStage, no baseBranch, non-postbox eligibleLabel, no PR adapter)
    //    distinct from explicit qaStage: 'off' and evidence_only
    const noDeliveryScope = makeScope({
      eligibleLabel: 'custom-label',
      qaStage: undefined,
      baseBranch: undefined,
    });
    const noDeliveryMeta = makeRunMetadata({
      qaStage: undefined,
      baseBranch: undefined,
      qaAttempt: 1,
      reviewedIntegrationSha: commitSha,
      reviewedIntegrationTreeSha: treeSha,
    });
    await expect(
      getResolveStageChecks()(noDeliveryMeta, noDeliveryScope, {
        stage: 'qa',
        repositoryPath: repo,
        runGitState,
        hasPullRequestAdapter: false,
        target: makeQaIdentity(commitSha, treeSha, { qaAttempt: 1 }),
        policyDigest: noDeliveryMeta.effectiveVerificationPolicy!.policyDigest,
      }),
    ).rejects.toThrow(/qa/i);

    // Unaffected work stage still resolves on the no-delivery scope
    const noDeliveryWork = await getResolveStageChecks()(noDeliveryMeta, noDeliveryScope, {
      stage: 'work',
      taskId: 'task-c1a',
      repositoryPath: repo,
      runGitState,
      hasPullRequestAdapter: false,
      expectedTaskAttempt: 0,
      target: candidate,
      policyDigest: noDeliveryMeta.effectiveVerificationPolicy!.policyDigest,
    });
    expect(noDeliveryWork.requiredChecks).toContain('synthetic.guarded-work');

    // 3. Explicit qaStage: 'off' fail-closed
    const qaOffMeta = makeRunMetadata({
      qaStage: 'off',
      qaAttempt: 1,
      reviewedIntegrationSha: commitSha,
      reviewedIntegrationTreeSha: treeSha,
    });
    await expect(
      getResolveStageChecks()(qaOffMeta, makeScope({ qaStage: 'off' }), {
        stage: 'qa',
        repositoryPath: repo,
        runGitState,
        target: makeQaIdentity(commitSha, treeSha, { qaAttempt: 1 }),
        policyDigest: qaOffMeta.effectiveVerificationPolicy!.policyDigest,
      }),
    ).rejects.toThrow(/qa/i);

    // 4. Required QA succeeds monotonically when delivery is enabled and pins are complete
    const qaTarget = makeQaIdentity(commitSha, treeSha, { qaAttempt: 1 });
    const qaDiff = await getResolveQaDiff()(repo, baseSha, qaTarget);
    expect(qaDiff.actualPaths).toEqual(['guarded/new.ts']);

    const qaRequiredMeta = makeRunMetadata({
      qaStage: 'required',
      qaAttempt: 1,
      qaChecks: ['synthetic.qa-pinned'],
      reviewedIntegrationSha: commitSha,
      reviewedIntegrationTreeSha: treeSha,
    });
    const qaResolved = await getResolveStageChecks()(qaRequiredMeta, makeScope(), {
      stage: 'qa',
      repositoryPath: repo,
      runGitState,
      target: qaTarget,
      policyDigest: qaRequiredMeta.effectiveVerificationPolicy!.policyDigest,
    });
    expect(qaResolved.requiredChecks).toContain('synthetic.qa-pinned');
    expect(qaResolved.requiredChecks).toContain('synthetic.guarded-qa');

    // Mismatched QA coordinates fail closed
    await expect(
      getResolveStageChecks()(qaRequiredMeta, makeScope(), {
        stage: 'qa',
        repositoryPath: repo,
        runGitState,
        target: makeQaIdentity(commitSha, sha256('wrong').slice(0, 40), { qaAttempt: 1 }),
        policyDigest: qaRequiredMeta.effectiveVerificationPolicy!.policyDigest,
      }),
    ).rejects.toThrow();
  });

  it('keeps monotonicity (never drops admission-pinned checks) and leaves legacy non-opt-in scopes unaffected', async () => {
    const { repo, baseSha } = createSyntheticRepo();
    writeRepoFile(repo, 'docs/notes.md', '# Unmatched path\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'docs only']);
    const commitSha = git(repo, ['rev-parse', 'HEAD']);
    const treeSha = git(repo, ['rev-parse', `${commitSha}^{tree}`]);
    const sourceDigest = await CandidatePreservationModule.computeCommittedSourceDigest(
      repo,
      'owner/repo',
      baseSha,
      commitSha,
    );
    const target = makeCandidateIdentity(baseSha, commitSha, treeSha, sourceDigest);

    // Admission-pinned check stays even when actualPaths touch only unguarded docs
    const optedInMeta = makeRunMetadata({
      taskLabels: {
        'task-c1a': {
          key: 'task-c1a',
          title: 'Synthetic C1a task',
          integration: false,
          capabilities: [],
          reviewCapabilities: [],
          workChecks: ['synthetic.pinned-extra'],
        },
      },
    });
    const resolved = await getResolveStageChecks()(optedInMeta, makeScope(), {
      stage: 'work',
      taskId: 'task-c1a',
      repositoryPath: repo,
      runGitState: makeRunGitState(baseSha, baseSha),
      expectedTaskAttempt: 0,
      target,
      policyDigest: optedInMeta.effectiveVerificationPolicy!.policyDigest,
    });
    expect(resolved.requiredChecks).toContain('synthetic.pinned-extra');
    expect(resolved.requiredChecks).toContain('synthetic.baseline');
    expect(resolved.requiredChecks).not.toContain('synthetic.guarded-work');

    // Legacy non-opt-in scope remains unaffected
    const legacyMeta = makeRunMetadata({}, false);
    const legacyResolved = await getResolveStageChecks()(legacyMeta, makeScope(), {
      stage: 'work',
      taskId: 'task-c1a',
    });
    expect(legacyResolved).toEqual({
      optedIn: false,
      stage: 'work',
      pinnedChecks: [],
      requiredChecks: [],
    });
  });
});
