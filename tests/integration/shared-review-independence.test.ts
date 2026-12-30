import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as ed25519Sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { newId } from '../../src/domain/ids';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedAssignmentRecord,
  type SharedCredential,
  type SharedVerificationGrant,
  type SharedVerificationJobGeneration,
  type SharedVerificationJobRecord,
  type VerificationCheckResult,
  type VerificationRequiredCheck,
} from '../../src/domain/shared';
import type { ReviewFinding } from '../../src/domain/wave1-types';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import {
  SHARED_REPO_PATHS_ENV,
  buildVerificationAttestationPayload,
  computeVerificationEvidenceDigest,
  computeVerificationReprobeReceiptDigest,
} from '../../src/services/shared';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { FakeWaker } from '../helpers';
import { inProcessApp } from '../helpers/in-process-fetch';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';
import { envelope, scopeInput, tenant, tokens } from '../helpers/shared-026';

let h: CoordinationHarness | undefined;
let c4Cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
  await c4Cleanup?.();
  c4Cleanup = undefined;
});

describe.each(['memory', 'sqlite'] as const)('%s scope reviewIndependence policy', (kind) => {
  it('blocks same-user review by default and allows distinct-member same-user review when configured', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });

    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);

    // Default policy (distinct_user): the same user cannot see or claim review_available.
    expect(await h.inbox('a', 'reviewer')).toEqual([]);
    const otherDeliveries = await h.inbox('b', 'reviewer');
    expect(otherDeliveries).toHaveLength(1);

    // Update scope to reviewIndependence: 'distinct_member'.
    const updatedScope = await h.request('scope_put', {
      ...scopeInput('scope-distinct-member'),
      expectedRevision: 1,
      reviewIndependence: 'distinct_member',
    });
    expect(updatedScope.status).toBe(200);
    expect(updatedScope.body.reviewIndependence).toBe('distinct_member');

    // Now the same user/host (with reviewer role) sees review_available and claims under a distinct memberId.
    const sameUserDeliveries = await h.inbox('a', 'reviewer');
    expect(sameUserDeliveries).toHaveLength(1);
    const review = (await h.claim('a', sameUserDeliveries[0]!, 'review'))
      .body as unknown as Assignment;
    expect(review.kind).toBe('review');
    expect(review.memberId).not.toBe(work.memberId);

    const reviewed = await h.request(
      'review',
      await h.reviewInput(review, 'SHIP', 'same-user-ship'),
      tokens.contributor,
    );
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.state).toBe('accepted');

    // Downstream task B is now unlocked because task A was accepted under distinct_member.
    const nextWork = await h.inbox('a', 'worker');
    expect(nextWork.some((item) => item.taskId === h!.ids.b)).toBe(true);
  });

  it('still rejects same-member self-review even when reviewIndependence is distinct_member', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const updatedScope = await h.request('scope_put', {
      ...scopeInput('scope-distinct-member-self'),
      expectedRevision: 1,
      reviewIndependence: 'distinct_member',
    });
    expect(updatedScope.status).toBe(200);

    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);

    const review = (await h.claim('a', (await h.inbox('a', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    const payload = await h.reviewInput(review, 'SHIP', 'forged-same-member-ship');

    // Tamper the stored review assignment to reuse the producer's memberId; review() must still reject it.
    const run = h.store.getSharedRun(tenant, h.runId)!;
    const storedReview = run.coordination!.assignments.find(
      (a) => a.assignmentId === review.assignmentId,
    )!;
    storedReview.memberId = work.memberId;
    h.store.putSharedRun(run);

    const rejected = await h.request('review', payload, tokens.contributor);
    expect(rejected.status).toBe(403);
    expect(rejected.body.code).toBe('FORBIDDEN');
  });
});

// ---------------------------------------------------------------------------
// C4: Fresh independent review recovery without cap burn or lost findings
// ---------------------------------------------------------------------------

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const C4_CHECK_ID = 'synthetic.review.check';
const C4_SECOND_CHECK_ID = 'synthetic.review.second';
const C4_REPOSITORY_ID = '20';
const C4_SANDBOX_BOUNDARY = 'sandbox-boundary-c4';
const C4_EXECUTOR_REF = 'synthetic-review-executor-v1';
const C4_PROBE_DIGEST = sha256('synthetic-review-probe-v1');

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic C4 Test',
      GIT_AUTHOR_EMAIL: 'synthetic-c4@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic C4 Test',
      GIT_COMMITTER_EMAIL: 'synthetic-c4@example.invalid',
    },
  }).trim();
}

function makeC4ApprovedManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { mode: 'synthetic-review' };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: ['synthetic-review-runner'],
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
      sandboxBoundary: C4_SANDBOX_BOUNDARY,
    },
    expectedEvidence: [{ kind: 'junit', requiredDigests: ['summary'] }],
    probeRef: 'synthetic-review-probe:v1',
    executorRef: C4_EXECUTOR_REF,
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

function makeSyntheticFinding(id: string): ReviewFinding {
  return {
    id,
    severity: 'P2',
    filePath: 'plain/source.ts',
    line: 1,
    inDiff: true,
    title: `Finding ${id}`,
    detail: `Substantive code finding ${id} must be preserved`,
  };
}

interface C4Session {
  poolId: string;
  hostId: string;
  agentId: string;
  sessionId: string;
  generation: number;
  bearer: string;
  workspaceId: string;
}

async function openC4Harness(
  kind: 'memory' | 'sqlite',
  options: {
    reviewChecks?: string[];
    reviewIndependence?: 'distinct_user' | 'distinct_member';
    reviewIterationCap?: number;
  } = {},
) {
  const reviewChecks = options.reviewChecks ?? [C4_CHECK_ID];
  const tempDirs: string[] = [];
  const savedRepoPaths = process.env[SHARED_REPO_PATHS_ENV];

  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c4-repo-')));
  tempDirs.push(repo);
  runGit(repo, ['init', '-b', 'main']);
  runGit(repo, ['config', 'core.hooksPath', '/dev/null']);
  mkdirSync(dirname(join(repo, 'plain/base.ts')), { recursive: true });
  writeFileSync(join(repo, 'plain/base.ts'), 'export const base = 1;\n', 'utf8');
  runGit(repo, ['add', '.']);
  runGit(repo, ['commit', '-m', 'base']);
  const baseSha = runGit(repo, ['rev-parse', 'HEAD']);

  runGit(repo, ['checkout', '-B', 'cand-1', baseSha]);
  writeFileSync(join(repo, 'plain/source.ts'), 'export const v = 1;\n', 'utf8');
  runGit(repo, ['add', 'plain/source.ts']);
  runGit(repo, ['commit', '-m', 'cand-1']);
  const commit1 = runGit(repo, ['rev-parse', 'HEAD']);
  const tree1 = await resolveCommittedTreeSha(repo, commit1);
  const sourceDigest1 = await computeCommittedSourceDigest(
    repo,
    C4_REPOSITORY_ID,
    baseSha,
    commit1,
  );

  runGit(repo, ['checkout', '-B', 'cand-2', baseSha]);
  writeFileSync(join(repo, 'plain/source.ts'), 'export const v = 2;\n', 'utf8');
  runGit(repo, ['add', 'plain/source.ts']);
  runGit(repo, ['commit', '-m', 'cand-2']);
  const commit2 = runGit(repo, ['rev-parse', 'HEAD']);
  const tree2 = await resolveCommittedTreeSha(repo, commit2);
  const sourceDigest2 = await computeCommittedSourceDigest(
    repo,
    C4_REPOSITORY_ID,
    baseSha,
    commit2,
  );

  const manifests = reviewChecks.map((id) => makeC4ApprovedManifest(id));
  const profileDigests = [...new Set(manifests.map((m) => m.profileDigest))];
  const verifierKeysPair = generateKeyPairSync('ed25519');
  const verifierKeyId = 'c4-verifier-key-1';
  const verifierPublicKeyPem = verifierKeysPair.publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();

  const operatorToken = 'c4-operator-token';
  const aliceToken = 'c4-alice-token';
  const bobToken = 'c4-bob-token';
  const checkerToken = 'c4-checker-token';

  const checkerGrant: SharedVerificationGrant = {
    enabled: true,
    stages: ['review'],
    checkIds: [...reviewChecks],
    profileDigests,
    allowBundleRead: true,
    allowBundleUpload: false,
  };

  const repoRef = { installationId: '10', repositoryId: '20' };
  const wsA = { id: 'ws-a', repositoryId: '20', isolation: 'isolated' as const };
  const wsB = { id: 'ws-b', repositoryId: '20', isolation: 'isolated' as const };
  const wsC = { id: 'ws-c', repositoryId: '20', isolation: 'isolated' as const };

  const credentials: SharedCredential[] = [
    {
      id: 'cred-operator',
      audience: 'shared-v1',
      tokenHash: sha256(operatorToken),
      userId: 'operator',
      poolId: null,
      scopeIds: ['scope'],
      permissions: ['operator'],
      repositories: [repoRef],
      roles: ['planner', 'worker', 'reviewer'],
      capabilities: ['ts', 'synthetic-review-runner'],
      workspaces: [wsA, wsB, wsC],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: checkerGrant,
    },
    {
      id: 'cred-alice',
      audience: 'shared-v1',
      tokenHash: sha256(aliceToken),
      userId: 'alice',
      poolId: 'pool-a',
      scopeIds: ['scope'],
      permissions: ['plan', 'contribute'],
      repositories: [repoRef],
      roles: ['planner', 'worker', 'reviewer'],
      capabilities: ['ts'],
      workspaces: [wsA],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-bob',
      audience: 'shared-v1',
      tokenHash: sha256(bobToken),
      userId: 'bob',
      poolId: 'pool-b',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [repoRef],
      roles: ['reviewer'],
      capabilities: ['ts'],
      workspaces: [wsB],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-checker',
      audience: 'shared-v1',
      tokenHash: sha256(checkerToken),
      userId: 'checker',
      poolId: 'pool-c',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [repoRef],
      roles: ['worker'],
      capabilities: ['synthetic-review-runner'],
      workspaces: [wsC],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: checkerGrant,
    },
  ];

  const clock = new FakeClock(new Date('2026-12-22T10:00:00.000Z'));
  const dbDir =
    kind === 'sqlite' ? realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c4-db-'))) : undefined;
  if (dbDir) tempDirs.push(dbDir);
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(dbDir!, 'test.db'));

  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo}`;

  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared: {
      collaborationId: 'collaboration',
      keyId: 'c4-replay-key',
      artifactOrigins: ['https://example.invalid'],
      replayKey: Buffer.alloc(32, 7),
      credentials,
      verifierKeys: [
        {
          keyId: verifierKeyId,
          publicKey: verifierPublicKeyPem,
          tenantId: tenant,
          scopeId: 'scope',
          poolId: 'pool-c',
          hostId: 'host-c',
          allowedProfileDigests: profileDigests,
          allowedSandboxBoundaryIds: [C4_SANDBOX_BOUNDARY],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      approvedProfileManifests: manifests,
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
  await app.ready();
  const route = inProcessApp(app);
  const baseUrl = route.origin;
  await services.shared?.webhooks.stop();

  const cleanup = async () => {
    if (savedRepoPaths === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
    else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPaths;
    route.close();
    await app.close();
    store.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };
  c4Cleanup = cleanup;

  async function callHttp(path: string, bearer: string, body: unknown) {
    const res = await fetch(baseUrl + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, body: parsed };
  }

  const routes: Record<string, string> = {
    scope_put: '/v1/shared/scopes/put',
    grant_put: '/v1/shared/grants/put',
    host_register: '/v1/shared/hosts/register',
    heartbeat: '/v1/shared/hosts/heartbeat',
    inbox: '/v1/shared/inbox',
    claim: '/v1/shared/claims',
    outcome: '/v1/shared/outcomes',
    review: '/v1/shared/reviews',
    verification_inbox: '/v1/shared/verification/inbox',
    verification_claim: '/v1/shared/verification/claim',
    verification_report: '/v1/shared/verification/report',
  };

  async function request(op: keyof typeof routes, body: unknown, bearer = operatorToken) {
    return callHttp(routes[op]!, bearer, body);
  }

  const policyChecks: Record<
    string,
    {
      profileVersion: string;
      profileDigest: string;
      inputsDigest: string;
      requiredCapabilities: string[];
    }
  > = {};
  for (const m of manifests) {
    policyChecks[m.checkId] = {
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
      requiredCapabilities: [...m.requiredCapabilities],
    };
  }
  const effectivePolicy = deriveEffectiveVerificationPolicy(
    {
      policyVersion: 'c4-review-policy-v1',
      checks: policyChecks,
      rules: [],
    },
    { issueLabels: [], paths: [] },
  );

  // Configure scope with verificationPolicy + reviewIndependence
  const scopePut = await request('scope_put', {
    ...scopeInput('scope-c4-put'),
    allowedPoolIds: ['pool-a', 'pool-b', 'pool-c'],
    plannerPoolIds: ['pool-a'],
    requiredChecks: ['test'],
    reviewIndependence: options.reviewIndependence ?? 'distinct_user',
    verificationPolicy: {
      policyVersion: 'c4-review-policy-v1',
      checks: policyChecks,
      rules: [],
    },
  });
  expect(scopePut.status).toBe(200);

  // Grants for alice, bob (self-issued) and checker (seeded check-only grant)
  expect(
    (
      await request(
        'grant_put',
        {
          ...envelope('grant-alice'),
          scopeId: 'scope',
          poolId: 'pool-a',
          roles: ['planner', 'worker', 'reviewer'],
          capabilities: ['ts'],
          workspaces: [wsA],
          maxConcurrent: 2,
          enabled: true,
          expectedRevision: 0,
        },
        aliceToken,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await request(
        'grant_put',
        {
          ...envelope('grant-bob'),
          scopeId: 'scope',
          poolId: 'pool-b',
          roles: ['reviewer'],
          capabilities: ['ts'],
          workspaces: [wsB],
          maxConcurrent: 2,
          enabled: true,
          expectedRevision: 0,
        },
        bobToken,
      )
    ).status,
  ).toBe(200);
  store.putSharedGrant({
    tenantId: tenant,
    scopeId: 'scope',
    poolId: 'pool-c',
    ownerUserId: 'checker',
    revision: 1,
    roles: ['worker'],
    capabilities: ['synthetic-review-runner'],
    workspaces: [wsC],
    maxConcurrent: 2,
    enabled: true,
    verificationGrant: checkerGrant,
    createdAt: new Date(clock.now().getTime()).toISOString(),
    updatedAt: new Date(clock.now().getTime()).toISOString(),
  });

  async function registerSession(
    bearer: string,
    agentId: string,
    hostId: string,
    roles: string[],
    capabilities: string[],
    workspaceId: string,
    extra: Record<string, unknown> = {},
  ): Promise<C4Session> {
    const reg = await request(
      'host_register',
      {
        ...envelope(`reg-${agentId}`),
        scopeId: 'scope',
        hostId,
        agentId,
        bootId: `boot-${agentId}`,
        capabilities,
        roles,
        workspaceIds: [workspaceId],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        ...extra,
      },
      bearer,
    );
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    return {
      poolId: String(reg.body.poolId),
      hostId,
      agentId,
      sessionId: String(reg.body.sessionId),
      generation: Number(reg.body.generation),
      bearer,
      workspaceId,
    };
  }

  const aliceSession = await registerSession(
    aliceToken,
    'agent-alice',
    'host-a',
    ['planner', 'worker', 'reviewer'],
    ['ts'],
    'ws-a',
    { protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1] },
  );
  const bobSession = await registerSession(
    bobToken,
    'agent-bob',
    'host-b',
    ['reviewer'],
    ['ts'],
    'ws-b',
    { protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1] },
  );
  const probeAt = new Date(clock.now().getTime()).toISOString();
  const probeExpiresAt = new Date(clock.now().getTime() + 5 * 60 * 1000).toISOString();
  const checkerSession = await registerSession(
    checkerToken,
    'agent-checker',
    'host-c',
    ['worker'],
    ['synthetic-review-runner'],
    'ws-c',
    {
      protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
      readiness: manifests.map((m) => ({
        scopeId: 'scope',
        checkId: m.checkId,
        profileVersion: m.profileVersion,
        profileDigest: m.profileDigest,
        inputsDigest: m.inputsDigest,
        requiredCapabilities: [...m.requiredCapabilities],
        probedAt: probeAt,
        expiresAt: probeExpiresAt,
        probeDigest: C4_PROBE_DIGEST,
      })),
    },
  );

  // Seed run, task, work assignment, completed outcome, runGitState, taskAttemptGit, and initial review invitation directly on store.
  const runId = newId();
  const taskId = newId();
  const workAssignmentId = newId();
  const nowIso = new Date(clock.now().getTime()).toISOString();
  const workerActorId = newId();
  const reviewerActorId = newId();
  const coordActorId = newId();
  for (const [id, displayName] of [
    [workerActorId, 'worker-box'],
    [reviewerActorId, 'reviewer-box'],
    [coordActorId, 'coord-box'],
  ] as const) {
    store.insertActor({ id, tenantId: tenant, displayName, kind: 'agent', createdAt: nowIso });
  }
  const scopeRecord = store.getSharedScope(tenant, 'scope')!;
  scopeRecord.mailboxes = { worker: workerActorId, reviewer: reviewerActorId };
  store.putSharedScope(scopeRecord);

  const workerMemberId = newId();
  store.insertActor({
    id: workerMemberId,
    tenantId: tenant,
    displayName: 'worker-member',
    kind: 'agent',
    createdAt: nowIso,
  });

  store.insertCrewRun({
    id: runId,
    tenantId: tenant,
    brief: 'Test C4 independent review recovery',
    workingContext: { repoPath: repo, isolation: 'shared' },
    config: {
      mode: 'autonomous',
      workerConcurrency: 2,
      reviewIterationCap: options.reviewIterationCap ?? 2,
      models: {},
    },
    state: 'executing',
    summary: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  store.insertCrewMember({
    id: workerMemberId,
    tenantId: tenant,
    crewRunId: runId,
    role: 'worker',
    bbThreadId: null,
    state: 'active',
    lastHeartbeatAt: nowIso,
    currentActivity: 'completed',
    createdAt: nowIso,
  });

  store.insertTask({
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Task needing review-stage check',
    dependsOn: [],
    state: 'completed',
    attempt: 0,
    claimedBy: workerMemberId,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const checks = [
    { name: 'test', status: 'pass' as const, evidenceDigest: sha256('work-test-pass') },
  ];
  const checksDigest = sha256(canonicalCrewPayload(checks));
  const workEvDigest = sha256('work-ev-digest');
  const workArtifacts = [
    {
      uri: `https://example.invalid/source/${sourceDigest1}`,
      digest: sourceDigest1,
      kind: 'source' as const,
      shareWithTaskIds: [taskId],
    },
    {
      uri: `https://example.invalid/ev/${workEvDigest}`,
      digest: workEvDigest,
      kind: 'evidence' as const,
      shareWithTaskIds: [taskId],
    },
    {
      uri: `https://example.invalid/ev/${checks[0]!.evidenceDigest}`,
      digest: checks[0]!.evidenceDigest,
      kind: 'evidence' as const,
      shareWithTaskIds: [taskId],
    },
  ];

  const workAssignment: SharedAssignmentRecord = {
    assignmentId: workAssignmentId,
    kind: 'work',
    runId,
    scopeId: 'scope',
    taskId,
    attempt: 0,
    credentialId: 'cred-alice',
    userId: 'alice',
    poolId: 'pool-a',
    hostId: 'host-a',
    agentId: 'agent-alice',
    sessionId: aliceSession.sessionId,
    generation: aliceSession.generation,
    memberId: workerMemberId,
    workspaceId: 'ws-a',
    tokenHash: sha256('work-tok-0'),
    processInstanceId: 'proc-work-0',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    renewBy: '2099-01-01T00:00:00.000Z',
    noProgressDeadlineAt: '2099-01-01T00:00:00.000Z',
    continuousDeadlineAt: '2099-01-01T00:00:00.000Z',
    state: 'completed',
    requiredChecks: ['test'],
    sourceDigest: sourceDigest1,
    checksDigest,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: 'inv-work-0',
  };

  const initMsgId = newId();
  store.insertMessage({
    id: initMsgId,
    tenantId: tenant,
    senderActorId: coordActorId,
    destKind: 'actor',
    dest: reviewerActorId,
    type: 'event',
    correlationId: 'corr-init-review',
    body: {
      scopeId: 'scope',
      runId,
      kind: 'review_available',
      summary: 'Synthetic review recovery task',
      createdAt: nowIso,
      taskId,
      attempt: 0,
      sourceDigest: sourceDigest1,
      checksDigest,
      capabilities: ['ts'],
    },
    headers: null,
    idempotencyKey: null,
    replyDeadline: null,
    createdAt: nowIso,
  });
  store.insertDelivery({
    id: newId(),
    tenantId: tenant,
    messageId: initMsgId,
    recipientActorId: reviewerActorId,
    state: 'pending',
    createdAt: nowIso,
    ackedAt: null,
  });

  store.putSharedRun({
    tenantId: tenant,
    runId,
    scopeId: 'scope',
    parentIssueId: 'issue-c4',
    stage: 'in_review',
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    qaAttempt: 0,
    qaState: 'idle',
    requiredChecks: ['test'],
    effectiveVerificationPolicy: effectivePolicy,
    taskLabels: {
      [taskId]: {
        key: 'T1',
        title: 'Synthetic review recovery task',
        capabilities: ['ts'],
        reviewCapabilities: ['ts'],
        reviewChecks: [...reviewChecks],
        integration: false,
      },
    },
    memberIdentities: [
      {
        memberId: workerMemberId,
        sessionId: aliceSession.sessionId,
        role: 'worker',
        number: 1,
      },
    ],
    coordination: {
      coordinatorActorId: coordActorId,
      invitationGeneration: 1,
      invitations: [
        {
          messageId: initMsgId,
          mailboxActorId: reviewerActorId,
          kind: 'review',
          state: 'active',
          eligibilityGeneration: 1,
          taskId,
          attempt: 0,
          sourceDigest: sourceDigest1,
          checksDigest,
        },
      ],
      assignments: [workAssignment],
      outcomes: [
        {
          taskId,
          attempt: 0,
          assignmentId: workAssignmentId,
          outcome: 'completed',
          sourceDigest: sourceDigest1,
          evidenceDigest: workEvDigest,
          checks,
          checksDigest,
          artifacts: workArtifacts,
          completedAt: nowIso,
        },
      ],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
    },
  });

  store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: runId,
    baseBranch: 'main',
    baseSha,
    integrationBranch: `postbox/run-${runId}`,
    integrationSha: baseSha,
    updatedAt: nowIso,
  });
  store.upsertTaskAttemptGit({
    tenantId: tenant,
    crewRunId: runId,
    taskId,
    attempt: 0,
    baseSha,
    reviewedSha: commit1,
    integratedSha: null,
    rescueRef: null,
    updatedAt: nowIso,
  });

  function expectedRequiredChecksDigestForReview(): string {
    const entries: VerificationRequiredCheck[] = [...reviewChecks]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((checkId) => ({
        checkId,
        stage: 'review',
        profileVersion: policyChecks[checkId]!.profileVersion,
        profileDigest: policyChecks[checkId]!.profileDigest,
      }));
    return sha256(canonicalCrewPayload(entries));
  }

  async function inbox(session: C4Session, role: 'reviewer' | 'worker') {
    const res = await request(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'correlation',
        scopeId: 'scope',
        sessionId: session.sessionId,
        generation: session.generation,
        role,
        waitMs: 0,
        limit: 20,
      },
      session.bearer,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return (res.body.deliveries ?? []) as Array<Record<string, unknown>>;
  }

  async function claimReview(
    session: C4Session,
    delivery: Record<string, unknown>,
    reqId = `claim-rev-${newId()}`,
  ) {
    return request(
      'claim',
      {
        ...envelope(reqId),
        runId,
        sessionId: session.sessionId,
        generation: session.generation,
        processInstanceId: `proc-${session.agentId}-${newId()}`,
        kind: 'review',
        invitationMessageId: String(delivery.messageId),
        taskId: String(delivery.taskId),
        expectedAttempt: Number(delivery.attempt),
        expectedSourceDigest: String(delivery.sourceDigest),
      },
      session.bearer,
    );
  }

  async function ensureReviewBundleOnJob(jobId: string) {
    const run = store.getSharedRun(tenant, runId)!;
    const job = run.coordination!.verificationJobs!.find((j) => j.jobId === jobId)!;
    const transferKey = job.transferKey ?? `transfer-c4-${job.jobId}`;
    const bundleDigest = sha256(`bundle-bytes-${transferKey}`);
    job.transferKey = transferKey;
    run.coordination!.verificationBundles ??= [];
    if (!run.coordination!.verificationBundles.some((b) => b.transferKey === transferKey)) {
      run.coordination!.verificationBundles.push({
        transferKey,
        bundleDigest,
        scopeId: 'scope',
        runId,
        stage: 'review',
        target: job.target,
        createdAt: new Date(clock.now().getTime()).toISOString(),
      });
    }
    store.putSharedRun(run);
    return { transferKey, bundleDigest };
  }

  async function executeCheckJobOnChecker(
    jobId: string,
    outcome: 'pass' | 'assertion_failure',
    reason: 'verified_pass' | 'assertion_failed' = outcome === 'pass'
      ? 'verified_pass'
      : 'assertion_failed',
  ) {
    const { bundleDigest } = await ensureReviewBundleOnJob(jobId);
    const vInbox = await request(
      'verification_inbox',
      {
        ...envelope(`vinbox-${newId()}`),
        scopeId: 'scope',
        sessionId: checkerSession.sessionId,
        sessionGeneration: checkerSession.generation,
      },
      checkerToken,
    );
    expect(vInbox.status).toBe(200);
    const jobs = (vInbox.body.items ?? []) as Array<Record<string, unknown>>;
    const offered = jobs.find((j) => j.jobId === jobId);
    expect(offered).toBeDefined();

    const claimed = await request(
      'verification_claim',
      {
        ...envelope(`vclaim-${newId()}`),
        runId,
        scopeId: 'scope',
        sessionId: checkerSession.sessionId,
        sessionGeneration: checkerSession.generation,
        processInstanceId: `proc-checker-${newId()}`,
        jobId,
        expectedEligibilityGeneration: Number(offered!.eligibilityGeneration),
      },
      checkerToken,
    );
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);

    const claimBody = claimed.body as {
      jobId: string;
      generation: number;
      leaseId: string;
      token: string;
      claimNonce: string;
      environmentId: string;
      processInstanceId: string;
    };

    const run = store.getSharedRun(tenant, runId)!;
    const job = run.coordination!.verificationJobs!.find(
      (j) => j.jobId === jobId,
    ) as SharedVerificationJobRecord;
    const gen = job.generations.find(
      (g) => g.generation === claimBody.generation,
    ) as SharedVerificationJobGeneration;

    const evidence = [{ kind: 'junit', digests: { summary: sha256(`ev-${jobId}-${outcome}`) } }];
    const evidenceDigest = computeVerificationEvidenceDigest(evidence);
    const nowMs = clock.now().getTime();
    const issuedAt = new Date(nowMs).toISOString();
    const reprobeBody = {
      probeDigest: C4_PROBE_DIGEST,
      probedAt: issuedAt,
      expiresAt: new Date(nowMs + 300_000).toISOString(),
      profileDigest: job.profileDigest,
      inputsDigest: job.inputsDigest,
      status: 'ready' as const,
      outcome: 'pass' as const,
      reason: 'verified_pass' as const,
      trusted: true,
    };
    const reprobe = {
      ...reprobeBody,
      receiptDigest: computeVerificationReprobeReceiptDigest(reprobeBody),
    };
    if (job.stage !== 'review' || job.target.kind !== 'candidate') {
      throw new Error('expected review candidate job');
    }
    const result: VerificationCheckResult = {
      checkId: job.checkId,
      stage: 'review',
      target: job.target,
      profileVersion: job.profileVersion,
      profileDigest: job.profileDigest,
      policyDigest: job.policyDigest,
      inputDigest: job.inputDigest,
      assignmentGeneration: gen.generation,
      requiredChecksDigest: job.requiredChecksDigest,
      outcome,
      reason,
      evidenceDigest,
    };
    const payload = buildVerificationAttestationPayload({
      jobId: job.jobId,
      generation: gen.generation,
      leaseId: claimBody.leaseId,
      nonce: claimBody.claimNonce,
      result,
      inputsDigest: job.inputsDigest,
      inputBundleDigest: bundleDigest,
      reprobe,
      executorRef: C4_EXECUTOR_REF,
      sandboxBoundaryId: C4_SANDBOX_BOUNDARY,
      environmentId: claimBody.environmentId,
      evidenceBundleDigest: evidenceDigest,
      issuedAt,
    });
    const canonicalPayload = canonicalCrewPayload(payload);
    const attestationDigest = sha256(canonicalPayload);
    const signature = ed25519Sign(
      null,
      Buffer.from(canonicalPayload),
      verifierKeysPair.privateKey,
    ).toString('base64');

    return request(
      'verification_report',
      {
        ...envelope(`vreport-${newId()}`),
        runId,
        sessionId: checkerSession.sessionId,
        generation: gen.generation,
        sessionGeneration: checkerSession.generation,
        processInstanceId: claimBody.processInstanceId,
        jobId: job.jobId,
        leaseId: claimBody.leaseId,
        token: claimBody.token,
        result,
        reprobe,
        attestation: {
          keyId: verifierKeyId,
          algorithm: 'ed25519',
          nonce: claimBody.claimNonce,
          issuedAt,
          executorRef: C4_EXECUTOR_REF,
          sandboxBoundaryId: C4_SANDBOX_BOUNDARY,
          environmentId: claimBody.environmentId,
          inputBundleDigest: bundleDigest,
          reprobeReceiptDigest: reprobe.receiptDigest,
          evidenceBundleDigest: evidenceDigest,
          attestationDigest,
          signature,
        },
        evidence,
      },
      checkerToken,
    );
  }

  return {
    store,
    clock,
    runId,
    taskId,
    baseSha,
    commit1,
    tree1,
    sourceDigest1,
    commit2,
    tree2,
    sourceDigest2,
    workAssignmentId,
    workerMemberId: workerMemberId,
    aliceSession,
    bobSession,
    checkerSession,
    aliceToken,
    bobToken,
    checkerToken,
    effectivePolicy,
    request,
    inbox,
    claimReview,
    executeCheckJobOnChecker,
    expectedRequiredChecksDigestForReview,
    cleanup,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s C4 independent review recovery', (kind) => {
  it('blocks verdict without consuming cap or attempt on BLOCKED_VERIFICATION, satisfies check on eligible host, issues fresh independent review, and allows SHIP', async () => {
    const f = await openC4Harness(kind);
    const initialDeliveries = await f.inbox(f.bobSession, 'reviewer');
    expect(initialDeliveries).toHaveLength(1);
    const initialEligibilityGen = f.store.getSharedRun(tenant, f.runId)!.coordination!
      .invitations[0]!.eligibilityGeneration;

    const claimRes = await f.claimReview(f.bobSession, initialDeliveries[0]!);
    expect(claimRes.status).toBe(200);
    const rev1 = claimRes.body as unknown as Assignment;

    // Attempting SHIP directly while review check is missing MUST fail with 409 DEPENDENCY_BLOCKED.
    const blockedShip = await f.request(
      'review',
      {
        ...envelope('rev-ship-blocked'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev1.processInstanceId,
        assignmentId: rev1.assignmentId,
        token: rev1.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-ev-ship-blocked'),
        decision: 'SHIP',
        feedback: 'Trying to ship without review check',
      },
      f.bobToken,
    );
    expect(blockedShip.status).toBe(409);
    expect(blockedShip.body.code).toBe('DEPENDENCY_BLOCKED');
    expect(f.store.listReviewsForTask(f.taskId)).toHaveLength(0);

    // Report prerequisite-only block via BLOCKED_VERIFICATION.
    const blockedReq = {
      ...envelope('rev-blocked-verification-1'),
      runId: f.runId,
      sessionId: f.bobSession.sessionId,
      generation: f.bobSession.generation,
      processInstanceId: rev1.processInstanceId,
      assignmentId: rev1.assignmentId,
      token: rev1.token,
      taskId: f.taskId,
      attempt: 0,
      sourceDigest: f.sourceDigest1,
      evidenceDigest: sha256('rev-ev-blocked-1'),
      decision: 'BLOCKED_VERIFICATION',
      feedback: 'Missing review verification check runtime',
      unavailableCheckIds: [C4_CHECK_ID],
      findings: [],
    };
    const blockedRes = await f.request('review', blockedReq, f.bobToken);
    expect(blockedRes.status, JSON.stringify(blockedRes.body)).toBe(200);

    // Idempotent lost-response replay returns the exact same response.
    const replayRes = await f.request('review', blockedReq, f.bobToken);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body).toEqual(blockedRes.body);

    // Zero review row, zero reviewBinding, zero attempt/cap burn, producer NOT fenced, reviewer fenced WITHOUT quarantine!
    expect(f.store.listReviewsForTask(f.taskId)).toHaveLength(0);
    const afterBlock = f.store.getSharedRun(tenant, f.runId)!;
    expect(afterBlock.coordination!.reviewBindings).toHaveLength(0);
    expect(afterBlock.coordination!.quarantines).toHaveLength(0);
    expect(afterBlock.waitReason).toBe('waiting_on_verification_checks');
    expect(f.store.getTask(tenant, f.taskId)!.attempt).toBe(0);
    expect(f.store.getTask(tenant, f.taskId)!.state).toBe('completed');
    const producer = afterBlock.coordination!.assignments.find(
      (a) => a.assignmentId === f.workAssignmentId,
    )!;
    expect(producer.state).toBe('completed');
    const fencedReviewer = afterBlock.coordination!.assignments.find(
      (a) => a.assignmentId === rev1.assignmentId,
    )!;
    expect(fencedReviewer.state).toBe('fenced');

    // Old reviewer token is fenced and rejected for late writes.
    const lateWrite = await f.request(
      'review',
      {
        ...envelope('rev-late-write'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev1.processInstanceId,
        assignmentId: rev1.assignmentId,
        token: rev1.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-ev-late'),
        decision: 'NEEDS_WORK',
        feedback: 'Late stale write',
      },
      f.bobToken,
    );
    expect(lateWrite.status).toBe(409);
    expect(lateWrite.body.code).toBe('STALE_ASSIGNMENT');

    // Pending review-stage verification job was created for exact candidate & requiredChecksDigest.
    const jobs = afterBlock.coordination!.verificationJobs ?? [];
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    const expectedReqDigest = f.expectedRequiredChecksDigestForReview();
    expect(job.stage).toBe('review');
    expect(job.state).toBe('pending');
    expect(job.checkId).toBe(C4_CHECK_ID);
    expect(job.requiredChecksDigest).toBe(expectedReqDigest);
    expect(job.target).toEqual({
      kind: 'candidate',
      scopeId: 'scope',
      runId: f.runId,
      taskId: f.taskId,
      workAttempt: 0,
      originalProducerMemberId: f.workerMemberId,
      originalProducerUserId: 'alice',
      baseSha: f.baseSha,
      commitSha: f.commit1,
      treeSha: f.tree1,
      sourceDigest: f.sourceDigest1,
    });

    // While check is incomplete, no fresh review invitation is eligible.
    expect(await f.inbox(f.bobSession, 'reviewer')).toEqual([]);

    // Eligible check runner host satisfies the review-stage check with valid Ed25519 attestation.
    const reportRes = await f.executeCheckJobOnChecker(job.jobId, 'pass');
    expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);

    // Passing verification check alone MUST NOT auto-SHIP or insert a review.
    expect(f.store.listReviewsForTask(f.taskId)).toHaveLength(0);
    const afterPass = f.store.getSharedRun(tenant, f.runId)!;
    expect(afterPass.coordination!.reviewBindings).toHaveLength(0);

    // Fresh independent review invitation published with incremented eligibilityGeneration & exact requiredChecksDigest.
    const freshInv = afterPass.coordination!.invitations.find(
      (i) => i.kind === 'review' && i.state === 'active',
    )!;
    expect(freshInv).toBeDefined();
    expect(freshInv.eligibilityGeneration).toBeGreaterThan(initialEligibilityGen);
    expect(freshInv.requiredChecksDigest).toBe(expectedReqDigest);
    expect(freshInv.stageCheckOutcomeSummary).toBe('all_passed');
    expect(freshInv.sourceDigest).toBe(f.sourceDigest1);

    // Fresh independent reviewer claims and issues SHIP.
    const freshDeliveries = await f.inbox(f.bobSession, 'reviewer');
    expect(freshDeliveries).toHaveLength(1);
    const freshClaim = await f.claimReview(f.bobSession, freshDeliveries[0]!);
    expect(freshClaim.status).toBe(200);
    const rev2 = freshClaim.body as unknown as Assignment;
    expect(rev2.assignmentId).not.toBe(rev1.assignmentId);

    const shipRes = await f.request(
      'review',
      {
        ...envelope('rev-fresh-ship'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev2.processInstanceId,
        assignmentId: rev2.assignmentId,
        token: rev2.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-ev-fresh-ship'),
        decision: 'SHIP',
        feedback: 'All required review checks passed and diff verified',
        requiredChecksDigest: expectedReqDigest,
      },
      f.bobToken,
    );
    expect(shipRes.status).toBe(200);
    expect(shipRes.body.state).toBe('accepted');
    expect(f.store.listReviewsForTask(f.taskId)).toHaveLength(1);
    expect(f.store.listReviewsForTask(f.taskId)[0]!.decision).toBe('SHIP');
    expect(f.store.listReviewsForTask(f.taskId)[0]!.attempt).toBe(0);
  });

  it('strictly excludes original producer from fresh recovered review under both distinct_user and distinct_member policies', async () => {
    const f = await openC4Harness(kind, { reviewIndependence: 'distinct_user' });
    const initial = (await f.inbox(f.bobSession, 'reviewer'))[0]!;
    const rev1 = (await f.claimReview(f.bobSession, initial)).body as unknown as Assignment;

    const blockedRes = await f.request(
      'review',
      {
        ...envelope('rev-ind-blocked'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev1.processInstanceId,
        assignmentId: rev1.assignmentId,
        token: rev1.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-ind-ev'),
        decision: 'BLOCKED_VERIFICATION',
        feedback: 'Missing check',
        unavailableCheckIds: [C4_CHECK_ID],
      },
      f.bobToken,
    );
    expect(blockedRes.status).toBe(200);

    const job = f.store.getSharedRun(tenant, f.runId)!.coordination!.verificationJobs![0]!;
    expect((await f.executeCheckJobOnChecker(job.jobId, 'pass')).status).toBe(200);

    // Under distinct_user: original producer alice CANNOT see or claim the fresh review invitation!
    expect(await f.inbox(f.aliceSession, 'reviewer')).toEqual([]);
    const freshDeliveriesBob = await f.inbox(f.bobSession, 'reviewer');
    expect(freshDeliveriesBob).toHaveLength(1);
    const aliceClaim = await f.claimReview(f.aliceSession, freshDeliveriesBob[0]!);
    expect(aliceClaim.status).toBe(403);
    expect(aliceClaim.body.code).toBe('FORBIDDEN');

    // Switch to distinct_member: alice CAN claim under a distinct memberId, never producer memberId.
    expect(
      (
        await f.request('scope_put', {
          ...scopeInput('scope-c4-dm'),
          expectedRevision: 1,
          allowedPoolIds: ['pool-a', 'pool-b', 'pool-c'],
          plannerPoolIds: ['pool-a'],
          requiredChecks: ['test'],
          reviewIndependence: 'distinct_member',
          verificationPolicy: {
            policyVersion: 'c4-review-policy-v1',
            checks: {
              [C4_CHECK_ID]: {
                profileVersion: f.effectivePolicy.checks[C4_CHECK_ID]!.profileVersion,
                profileDigest: f.effectivePolicy.checks[C4_CHECK_ID]!.profileDigest,
                inputsDigest: f.effectivePolicy.checks[C4_CHECK_ID]!.inputsDigest,
                requiredCapabilities: [
                  ...(f.effectivePolicy.checks[C4_CHECK_ID]!.requiredCapabilities ?? []),
                ],
              },
            },
            rules: [],
          },
        })
      ).status,
    ).toBe(200);

    const freshDeliveriesAlice = await f.inbox(f.aliceSession, 'reviewer');
    expect(freshDeliveriesAlice).toHaveLength(1);
    const revAlice = (await f.claimReview(f.aliceSession, freshDeliveriesAlice[0]!))
      .body as unknown as Assignment;
    expect(revAlice.memberId).not.toBe(f.workerMemberId);

    // Tampering memberId to match the original producer MUST be rejected even under distinct_member.
    const run = f.store.getSharedRun(tenant, f.runId)!;
    const storedRev = run.coordination!.assignments.find(
      (a) => a.assignmentId === revAlice.assignmentId,
    )!;
    storedRev.memberId = f.workerMemberId;
    f.store.putSharedRun(run);

    const forgedShip = await f.request(
      'review',
      {
        ...envelope('rev-forged-same-member'),
        runId: f.runId,
        sessionId: f.aliceSession.sessionId,
        generation: f.aliceSession.generation,
        processInstanceId: revAlice.processInstanceId,
        assignmentId: revAlice.assignmentId,
        token: revAlice.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-forged-ev'),
        decision: 'SHIP',
        feedback: 'Forged same-member ship',
      },
      f.aliceToken,
    );
    expect(forgedShip.status).toBe(403);
    expect(forgedShip.body.code).toBe('FORBIDDEN');
  });

  it('retains substantive code findings on mixed observation and routes to normal rework instead of infra recovery', async () => {
    const f = await openC4Harness(kind);
    const initial = (await f.inbox(f.bobSession, 'reviewer'))[0]!;
    const rev = (await f.claimReview(f.bobSession, initial)).body as unknown as Assignment;
    const finding = makeSyntheticFinding('f-mixed-1');

    // Reject BLOCKED_VERIFICATION when substantive code findings are attached.
    const invalidMixed = await f.request(
      'review',
      {
        ...envelope('rev-mixed-invalid'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev.processInstanceId,
        assignmentId: rev.assignmentId,
        token: rev.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-mixed-invalid-ev'),
        decision: 'BLOCKED_VERIFICATION',
        feedback: 'Trying to hide finding inside BLOCKED_VERIFICATION',
        unavailableCheckIds: [C4_CHECK_ID],
        findings: [finding],
      },
      f.bobToken,
    );
    expect(invalidMixed.status).toBe(400);
    expect(f.store.listReviewsForTask(f.taskId)).toHaveLength(0);
    expect(f.store.getTask(tenant, f.taskId)!.attempt).toBe(0);

    // Mixed observation via NEEDS_WORK preserves ALL findings and routes to normal rework.
    const mixedNw = await f.request(
      'review',
      {
        ...envelope('rev-mixed-nw'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev.processInstanceId,
        assignmentId: rev.assignmentId,
        token: rev.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-mixed-nw-ev'),
        decision: 'NEEDS_WORK',
        feedback: 'Code defect found alongside unavailable review check',
        findings: [finding],
        unavailableCheckIds: [C4_CHECK_ID],
      },
      f.bobToken,
    );
    expect(mixedNw.status).toBe(200);

    const reviews = f.store.listReviewsForTask(f.taskId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.decision).toBe('NEEDS_WORK');
    expect(reviews[0]!.findings).toEqual([finding]);

    const task = f.store.getTask(tenant, f.taskId)!;
    expect(task.attempt).toBe(1);
    expect(['blocked', 'ready']).toContain(task.state);
    const producer = f.store
      .getSharedRun(tenant, f.runId)!
      .coordination!.assignments.find((a) => a.assignmentId === f.workAssignmentId)!;
    expect(producer.state).toBe('fenced');
  });

  it('unblocks fresh non-pass failure delivery on trusted assertion_failed while blocking SHIP, keeps prior NEEDS_WORK immutable, and invalidates evidence on changed candidate', async () => {
    const f = await openC4Harness(kind);
    const initial = (await f.inbox(f.bobSession, 'reviewer'))[0]!;
    const rev1 = (await f.claimReview(f.bobSession, initial)).body as unknown as Assignment;

    // 1. Block on missing check.
    expect(
      (
        await f.request(
          'review',
          {
            ...envelope('rev-fail-block'),
            runId: f.runId,
            sessionId: f.bobSession.sessionId,
            generation: f.bobSession.generation,
            processInstanceId: rev1.processInstanceId,
            assignmentId: rev1.assignmentId,
            token: rev1.token,
            taskId: f.taskId,
            attempt: 0,
            sourceDigest: f.sourceDigest1,
            evidenceDigest: sha256('rev-fail-block-ev'),
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Need review check',
            unavailableCheckIds: [C4_CHECK_ID],
          },
          f.bobToken,
        )
      ).status,
    ).toBe(200);

    // 2. Trusted assertion_failed unblocks fresh review invitation for non-pass failure delivery.
    const job = f.store.getSharedRun(tenant, f.runId)!.coordination!.verificationJobs![0]!;
    expect((await f.executeCheckJobOnChecker(job.jobId, 'assertion_failure')).status).toBe(200);

    const runAfterFail = f.store.getSharedRun(tenant, f.runId)!;
    const failInv = runAfterFail.coordination!.invitations.find(
      (i) => i.kind === 'review' && i.state === 'active',
    )!;
    expect(failInv).toBeDefined();
    expect(failInv.stageCheckOutcomeSummary).toBe('assertion_failed');

    const rev2 = (await f.claimReview(f.bobSession, (await f.inbox(f.bobSession, 'reviewer'))[0]!))
      .body as unknown as Assignment;

    // SHIP is strictly blocked on assertion_failed.
    const shipOnFail = await f.request(
      'review',
      {
        ...envelope('rev-ship-on-assert-fail'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev2.processInstanceId,
        assignmentId: rev2.assignmentId,
        token: rev2.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-ship-fail-ev'),
        decision: 'SHIP',
        feedback: 'Should be rejected',
      },
      f.bobToken,
    );
    expect(shipOnFail.status).toBe(409);
    expect(shipOnFail.body.code).toBe('DEPENDENCY_BLOCKED');

    // Genuine NEEDS_WORK succeeds and remains strictly immutable!
    const failFinding = makeSyntheticFinding('f-assert-1');
    const nwRes = await f.request(
      'review',
      {
        ...envelope('rev-nw-on-assert-fail'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev2.processInstanceId,
        assignmentId: rev2.assignmentId,
        token: rev2.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-nw-fail-ev'),
        decision: 'NEEDS_WORK',
        feedback: 'Review check failed assertion',
        findings: [failFinding],
      },
      f.bobToken,
    );
    expect(nwRes.status).toBe(200);
    const savedReviews = f.store.listReviewsForTask(f.taskId);
    expect(savedReviews).toHaveLength(1);
    const originalReviewId = savedReviews[0]!.id;
    expect(savedReviews[0]!.decision).toBe('NEEDS_WORK');
    expect(savedReviews[0]!.findings).toEqual([failFinding]);

    // 3. Simulate candidate change on attempt 1 (commit2 / sourceDigest2):
    //    even if attempt 0's job were mutated to 'passed', attempt 1's SHIP MUST be rejected!
    const nowIso = new Date(f.clock.now().getTime() + 1000).toISOString();
    f.store.updateTask({
      ...f.store.getTask(tenant, f.taskId)!,
      attempt: 1,
      state: 'completed',
      updatedAt: nowIso,
    });
    const run = f.store.getSharedRun(tenant, f.runId)!;
    const work1Id = newId();
    const checks = [{ name: 'test', status: 'pass' as const, evidenceDigest: sha256('w1-t') }];
    const checksDigest = sha256(canonicalCrewPayload(checks));
    run.coordination!.verificationJobs![0]!.state = 'passed';
    run.coordination!.assignments.push({
      ...run.coordination!.assignments[0]!,
      assignmentId: work1Id,
      attempt: 1,
      state: 'completed',
      sourceDigest: f.sourceDigest2,
      checksDigest,
      updatedAt: nowIso,
    });
    run.coordination!.outcomes.push({
      taskId: f.taskId,
      attempt: 1,
      assignmentId: work1Id,
      outcome: 'completed',
      sourceDigest: f.sourceDigest2,
      evidenceDigest: sha256('w1-ev'),
      checks,
      checksDigest,
      artifacts: [
        {
          uri: `https://example.invalid/source/${f.sourceDigest2}`,
          digest: f.sourceDigest2,
          kind: 'source',
          shareWithTaskIds: [f.taskId],
        },
        {
          uri: `https://example.invalid/ev/${sha256('w1-ev')}`,
          digest: sha256('w1-ev'),
          kind: 'evidence',
          shareWithTaskIds: [f.taskId],
        },
        {
          uri: `https://example.invalid/ev/${checks[0]!.evidenceDigest}`,
          digest: checks[0]!.evidenceDigest,
          kind: 'evidence',
          shareWithTaskIds: [f.taskId],
        },
      ],
      completedAt: nowIso,
    });
    const inv1MsgId = newId();
    const revMailboxId = f.store.getSharedScope(tenant, 'scope')!.mailboxes!.reviewer!;
    f.store.insertMessage({
      id: inv1MsgId,
      tenantId: tenant,
      senderActorId: run.coordination!.coordinatorActorId,
      destKind: 'actor',
      dest: revMailboxId,
      type: 'event',
      correlationId: 'corr-rev-attempt-1',
      body: {
        scopeId: 'scope',
        runId: f.runId,
        kind: 'review_available',
        summary: 'Attempt 1 review',
        createdAt: nowIso,
        taskId: f.taskId,
        attempt: 1,
        sourceDigest: f.sourceDigest2,
        checksDigest,
        capabilities: ['ts'],
      },
      headers: null,
      idempotencyKey: null,
      replyDeadline: null,
      createdAt: nowIso,
    });
    f.store.insertDelivery({
      id: newId(),
      tenantId: tenant,
      messageId: inv1MsgId,
      recipientActorId: revMailboxId,
      state: 'pending',
      createdAt: nowIso,
      ackedAt: null,
    });
    run.coordination!.invitations.push({
      messageId: inv1MsgId,
      mailboxActorId: f.store.getSharedScope(tenant, 'scope')!.mailboxes!.reviewer!,
      kind: 'review',
      state: 'active',
      eligibilityGeneration: ++run.coordination!.invitationGeneration,
      taskId: f.taskId,
      attempt: 1,
      sourceDigest: f.sourceDigest2,
      checksDigest,
    });
    f.store.putSharedRun(run);
    f.store.upsertTaskAttemptGit({
      tenantId: tenant,
      crewRunId: f.runId,
      taskId: f.taskId,
      attempt: 1,
      baseSha: f.baseSha,
      reviewedSha: f.commit2,
      integratedSha: null,
      rescueRef: null,
      updatedAt: nowIso,
    });

    const revAttempt1 = (
      await f.claimReview(f.bobSession, (await f.inbox(f.bobSession, 'reviewer'))[0]!)
    ).body as unknown as Assignment;
    const shipAttempt1 = await f.request(
      'review',
      {
        ...envelope('rev-ship-attempt-1-stale-evidence'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: revAttempt1.processInstanceId,
        assignmentId: revAttempt1.assignmentId,
        token: revAttempt1.token,
        taskId: f.taskId,
        attempt: 1,
        sourceDigest: f.sourceDigest2,
        evidenceDigest: sha256('rev-ship-attempt-1-ev'),
        decision: 'SHIP',
        feedback: 'Old candidate check evidence must not satisfy new candidate',
      },
      f.bobToken,
    );
    expect(shipAttempt1.status).toBe(409);
    expect(shipAttempt1.body.code).toBe('DEPENDENCY_BLOCKED');

    // Prior NEEDS_WORK row stays immutable.
    const reviewsAfter = f.store.listReviewsForTask(f.taskId);
    expect(reviewsAfter).toHaveLength(1);
    expect(reviewsAfter[0]!.id).toBe(originalReviewId);
    expect(reviewsAfter[0]!.decision).toBe('NEEDS_WORK');
  });

  it('rejects BLOCKED_VERIFICATION on non-opted-in legacy runs and rejects unavailableCheckIds on SHIP', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);
    const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;

    const legacyBlocked = await h.request(
      'review',
      {
        ...(await h.reviewInput(review, 'NEEDS_WORK', 'legacy-blocked')),
        decision: 'BLOCKED_VERIFICATION',
        unavailableCheckIds: [C4_CHECK_ID],
      },
      tokens.other,
    );
    expect(legacyBlocked.status).toBe(403);
    expect(legacyBlocked.body.code).toBe('FORBIDDEN');

    const shipWithUnavailable = await h.request(
      'review',
      {
        ...(await h.reviewInput(review, 'SHIP', 'ship-with-unavailable')),
        unavailableCheckIds: [C4_CHECK_ID],
      },
      tokens.other,
    );
    expect(shipWithUnavailable.status).toBe(400);
  });

  it('waits until all required review checks pass before re-inviting when multiple checks are required', async () => {
    const f = await openC4Harness(kind, { reviewChecks: [C4_CHECK_ID, C4_SECOND_CHECK_ID] });
    const rev1 = (await f.claimReview(f.bobSession, (await f.inbox(f.bobSession, 'reviewer'))[0]!))
      .body as unknown as Assignment;

    expect(
      (
        await f.request(
          'review',
          {
            ...envelope('rev-multi-block'),
            runId: f.runId,
            sessionId: f.bobSession.sessionId,
            generation: f.bobSession.generation,
            processInstanceId: rev1.processInstanceId,
            assignmentId: rev1.assignmentId,
            token: rev1.token,
            taskId: f.taskId,
            attempt: 0,
            sourceDigest: f.sourceDigest1,
            evidenceDigest: sha256('rev-multi-block-ev'),
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Missing both review checks',
            unavailableCheckIds: [C4_CHECK_ID],
          },
          f.bobToken,
        )
      ).status,
    ).toBe(200);

    const jobs = f.store.getSharedRun(tenant, f.runId)!.coordination!.verificationJobs ?? [];
    expect(jobs).toHaveLength(2);

    // Passing only 1 of 2 checks must NOT publish the fresh review invitation yet.
    expect((await f.executeCheckJobOnChecker(jobs[0]!.jobId, 'pass')).status).toBe(200);
    expect(await f.inbox(f.bobSession, 'reviewer')).toEqual([]);

    // Passing the 2nd check publishes the fresh independent review invitation.
    expect((await f.executeCheckJobOnChecker(jobs[1]!.jobId, 'pass')).status).toBe(200);
    const freshDeliveries = await f.inbox(f.bobSession, 'reviewer');
    expect(freshDeliveries).toHaveLength(1);
    const rev2 = (await f.claimReview(f.bobSession, freshDeliveries[0]!))
      .body as unknown as Assignment;
    const shipRes = await f.request(
      'review',
      {
        ...envelope('rev-multi-ship'),
        runId: f.runId,
        sessionId: f.bobSession.sessionId,
        generation: f.bobSession.generation,
        processInstanceId: rev2.processInstanceId,
        assignmentId: rev2.assignmentId,
        token: rev2.token,
        taskId: f.taskId,
        attempt: 0,
        sourceDigest: f.sourceDigest1,
        evidenceDigest: sha256('rev-multi-ship-ev'),
        decision: 'SHIP',
        feedback: 'Both review checks passed',
        requiredChecksDigest: f.expectedRequiredChecksDigestForReview(),
      },
      f.bobToken,
    );
    expect(shipRes.status).toBe(200);
    expect(shipRes.body.state).toBe('accepted');
  });
});
