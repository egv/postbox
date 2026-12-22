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
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import type {
  EffectiveVerificationPolicy,
  SharedAssignmentRecord,
  SharedCredential,
  SharedRunRecord,
  SharedVerificationGrant,
  SharedVerificationJobGeneration,
  SharedVerificationJobRecord,
  VerificationCheckResult,
  VerificationQaIdentity,
} from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { SHARED_REPO_PATHS_ENV, deriveVerificationJobIdentity } from '../../src/services/shared';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { FakeWaker } from '../helpers';
import { scopeInput } from '../helpers/shared-026';

let savedRepoPathsEnv: string | undefined;
const tempDirs: string[] = [];

afterEach(() => {
  if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
  else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
  savedRepoPathsEnv = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const REPOSITORY_ID = '20';
const WAIT_ESCALATION_MS = 1_800_000;

interface SyntheticGitFixture {
  repo: string;
  baseSha: string;
  commit1: string;
  tree1: string;
  sourceDigest1: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic C6',
      GIT_AUTHOR_EMAIL: 'c6@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic C6',
      GIT_COMMITTER_EMAIL: 'c6@example.invalid',
    },
  }).trim();
}

function writeRepoFile(repo: string, relPath: string, content: string): void {
  const full = join(repo, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

async function createGitFixture(): Promise<SyntheticGitFixture> {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c6-git-')));
  tempDirs.push(repo);
  git(repo, ['init', '-b', 'main']);
  writeRepoFile(repo, 'README.md', '# synthetic c6 repo\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  writeRepoFile(repo, 'src/mod.ts', 'export const answer = 42;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'candidate']);
  const commit1 = git(repo, ['rev-parse', 'HEAD']);
  const tree1 = await resolveCommittedTreeSha(repo, commit1);
  const sourceDigest1 = await computeCommittedSourceDigest(repo, REPOSITORY_ID, baseSha, commit1);
  return { repo, baseSha, commit1, tree1, sourceDigest1 };
}

function makeManifest(
  checkId: string,
  executorRef = 'synthetic-executor:v1',
): ApprovedProfileManifest {
  const inputs = { mode: 'synthetic-c6', checkId };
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
      sandboxBoundary: 'sandbox-boundary-1',
    },
    expectedEvidence: [{ kind: 'synthetic_output', requiredDigests: ['log'] }],
    probeRef: 'synthetic-probe:v1',
    executorRef,
  };
  return {
    ...body,
    profileDigest: computeProfileDigest(body),
  };
}

function makeVerifierKeyPair(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function makeGrant(profileDigests: string[]): SharedVerificationGrant {
  return {
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: ['synthetic.check', 'synthetic.pending'],
    profileDigests,
    allowBundleRead: true,
    allowBundleUpload: true,
  };
}

function deriveEnvId(params: {
  hostId: string;
  poolId: string;
  manifest: ApprovedProfileManifest;
}): string {
  return sha256(
    canonicalCrewPayload({
      hostId: params.hostId,
      poolId: params.poolId,
      sandboxBoundaryId: params.manifest.isolation.sandboxBoundary,
      executorRef: params.manifest.executorRef,
      profileDigest: params.manifest.profileDigest,
      inputsDigest: params.manifest.inputsDigest,
    }),
  );
}

function makeSignedReport(params: {
  keyPair: ReturnType<typeof makeVerifierKeyPair>;
  job: SharedVerificationJobRecord;
  generation: SharedVerificationJobGeneration;
  sessionId: string;
  sessionGeneration: number;
  leaseToken: string;
  claimNonce: string;
  nowMs: number;
  requestId: string;
  executorRef?: string;
  reprobeOverrides?: Record<string, unknown>;
  resultOverrides?: Record<string, unknown>;
}) {
  const evidence = [
    { kind: 'synthetic_output', digests: { log: sha256('log-' + params.requestId) } },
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
  const reprobeCore = {
    probeDigest: sha256('reprobe-' + params.requestId),
    probedAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 120_000).toISOString(),
    profileDigest: params.job.profileDigest,
    inputsDigest: params.job.inputsDigest,
    status: 'ready' as const,
    outcome: 'pass' as const,
    reason: 'verified_pass' as const,
    trusted: true,
    ...params.reprobeOverrides,
  };
  const receiptDigest = sha256(
    canonicalCrewPayload({
      probeDigest: reprobeCore.probeDigest,
      probedAt: reprobeCore.probedAt,
      expiresAt: reprobeCore.expiresAt,
      profileDigest: reprobeCore.profileDigest,
      inputsDigest: reprobeCore.inputsDigest,
      status: reprobeCore.status,
      outcome: reprobeCore.outcome,
      reason: reprobeCore.reason,
      trusted: reprobeCore.trusted,
    }),
  );
  const reprobe = { ...reprobeCore, receiptDigest };
  const issuedAt = new Date(params.nowMs).toISOString();
  const executorRef = params.executorRef ?? 'synthetic-executor:v1';
  const sandboxBoundaryId = 'sandbox-boundary-1';
  const inputBundleDigest = sha256('bundle-' + params.job.jobId);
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
    params.keyPair.privateKey,
  ).toString('base64');

  return {
    contractVersion: '1.0',
    correlationId: 'corr-' + params.requestId,
    requestId: params.requestId,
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
    },
    evidence,
  };
}

function requiredChecksDigestFor(
  policy: EffectiveVerificationPolicy,
  stage: 'work' | 'review' | 'qa',
) {
  const uniqueSorted = [...new Set(policy.stageChecks[stage])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const pinEntries = uniqueSorted.map((checkId) => {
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

async function openHarness(
  kind: 'memory' | 'sqlite',
  opts: { maxConcurrentScope?: number; maxConcurrentA?: number; maxConcurrentB?: number } = {},
) {
  const fx = await createGitFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-c6-db-')));
  tempDirs.push(root);
  const dbPath = join(root, 'c6.db');
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(dbPath);
  const clock = new FakeClock();
  const tenantId = 'shared:c6-collab';

  const manifest = makeManifest('synthetic.check');
  const manifestPending = makeManifest('synthetic.pending');
  const profileDigests = [manifest.profileDigest, manifestPending.profileDigest];
  const policy = deriveEffectiveVerificationPolicy(
    {
      policyVersion: '1.0.0',
      checks: {
        'synthetic.check': {
          profileVersion: manifest.profileVersion,
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
        },
        'synthetic.pending': {
          profileVersion: manifestPending.profileVersion,
          profileDigest: manifestPending.profileDigest,
          inputsDigest: manifestPending.inputsDigest,
        },
      },
      rules: [
        {
          id: 'base-review',
          match: { labels: ['synthetic'], roles: ['reviewer'] },
          requireChecks: ['synthetic.check'],
        },
        {
          id: 'base-qa',
          match: { labels: ['synthetic'], roles: ['qa'] },
          requireChecks: ['synthetic.check'],
        },
      ],
    },
    { issueLabels: ['synthetic'] },
  );

  const opToken = 'op-token-c6';
  const hostAToken = 'host-a-token-c6';
  const hostBToken = 'host-b-token-c6';
  const keyA = makeVerifierKeyPair('key-host-a');
  const keyB = makeVerifierKeyPair('key-host-b');

  const baseRepo = { installationId: '10', repositoryId: REPOSITORY_ID };
  const credentials: SharedCredential[] = [
    {
      id: 'cred-op',
      audience: 'shared-v1',
      tokenHash: sha256(opToken),
      userId: 'user-op',
      poolId: null,
      scopeIds: ['scope'],
      permissions: ['operator', 'audit'],
      repositories: [baseRepo],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [{ id: 'ws-op', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-a',
      audience: 'shared-v1',
      tokenHash: sha256(hostAToken),
      userId: 'user-a',
      poolId: 'pool-a',
      scopeIds: ['scope'],
      permissions: ['contribute', 'plan'],
      repositories: [baseRepo],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: opts.maxConcurrentA ?? 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: makeGrant(profileDigests),
    },
    {
      id: 'cred-b',
      audience: 'shared-v1',
      tokenHash: sha256(hostBToken),
      userId: 'user-b',
      poolId: 'pool-b',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [{ id: 'ws-b', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: opts.maxConcurrentB ?? 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: makeGrant(profileDigests),
    },
  ];

  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${fx.repo}`;

  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared: {
      collaborationId: 'c6-collab',
      keyId: 'k1',
      replayKey: Buffer.alloc(32, 7),
      credentials,
      verifierKeys: [
        {
          keyId: keyA.keyId,
          publicKey: keyA.publicKeyPem,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: profileDigests,
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          keyId: keyB.keyId,
          publicKey: keyB.publicKeyPem,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-b',
          hostId: 'host-b',
          allowedProfileDigests: profileDigests,
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      approvedProfileManifests: [manifest, manifestPending],
      verifyRepository: async (id: {
        installationId: string;
        repositoryId: string;
        owner: string;
        repository: string;
      }) => id,
    },
  };

  const waker = new FakeWaker();
  const buildRuntime = async (runtimeStore: MemoryStore | SqliteStore) => {
    const services = buildServices(
      config,
      runtimeStore,
      clock,
      new FakeSpawner(),
      waker,
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const app = buildApp(services);
    await app.ready();
    await services.shared?.webhooks.stop();
    return { services, shared: services.shared!, app };
  };

  const rt = await buildRuntime(store);

  const callHttp = async (url: string, token: string, payload: Record<string, unknown>) => {
    const res = await rt.app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };

  let offerSeq = 0;
  const makeOffer = (checkId: string, nowMs: number, overrides: Record<string, unknown> = {}) => {
    const m = checkId === 'synthetic.pending' ? manifestPending : manifest;
    return {
      scopeId: 'scope',
      checkId,
      profileVersion: m.profileVersion,
      profileDigest: m.profileDigest,
      inputsDigest: m.inputsDigest,
      requiredCapabilities: [...m.requiredCapabilities],
      probeDigest: sha256(`probe-${checkId}-${nowMs}-${++offerSeq}`),
      probedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 120_000).toISOString(),
      ...overrides,
    };
  };

  const putScope = async (expectedRevision: number, overrides: Record<string, unknown> = {}) => {
    const res = await callHttp('/v1/shared/scopes/put', opToken, {
      ...scopeInput(),
      correlationId: 'corr-scope-' + expectedRevision,
      requestId: 'req-scope-' + expectedRevision,
      expectedRevision,
      allowedPoolIds: ['pool-a', 'pool-b'],
      plannerPoolIds: ['pool-a'],
      maxConcurrent: opts.maxConcurrentScope ?? 4,
      qaStage: 'required',
      verificationPolicy: {
        policyVersion: '1.0.0',
        checks: {
          'synthetic.check': {
            profileVersion: manifest.profileVersion,
            profileDigest: manifest.profileDigest,
            inputsDigest: manifest.inputsDigest,
          },
          'synthetic.pending': {
            profileVersion: manifestPending.profileVersion,
            profileDigest: manifestPending.profileDigest,
            inputsDigest: manifestPending.inputsDigest,
          },
        },
        rules: [
          {
            id: 'base-review',
            match: { labels: ['synthetic'], roles: ['reviewer'] },
            requireChecks: ['synthetic.check'],
          },
          {
            id: 'base-qa',
            match: { labels: ['synthetic'], roles: ['qa'] },
            requireChecks: ['synthetic.check'],
          },
        ],
      },
      ...overrides,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res;
  };

  await putScope(0);

  const gpA = await callHttp('/v1/shared/grants/put', hostAToken, {
    contractVersion: '1.0',
    correlationId: 'corr-gp-a',
    requestId: 'req-gp-a',
    scopeId: 'scope',
    poolId: 'pool-a',
    expectedRevision: 0,
    roles: ['planner', 'worker', 'reviewer', 'qa'],
    capabilities: ['typescript', 'qa'],
    workspaces: [{ id: 'ws-a', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    maxConcurrent: opts.maxConcurrentA ?? 2,
    enabled: true,
    verificationGrant: makeGrant(profileDigests),
  });
  expect(gpA.status).toBe(200);

  const regHost = async (params: {
    token: string;
    hostId: string;
    agentId: string;
    workspaceId: string;
    bootId: string;
    reqId: string;
    maxConcurrent?: number;
    readiness?: ReturnType<typeof makeOffer>[];
  }) => {
    const res = await callHttp('/v1/shared/hosts/register', params.token, {
      contractVersion: '1.0',
      correlationId: 'corr-' + params.reqId,
      requestId: params.reqId,
      scopeId: 'scope',
      hostId: params.hostId,
      agentId: params.agentId,
      bootId: params.bootId,
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaceIds: [params.workspaceId],
      maxConcurrent: params.maxConcurrent ?? 2,
      runnerType: 'cli',
      provider: 'fake',
      protocolCapabilities: ['verification-jobs-v1'],
      readiness: params.readiness ?? [makeOffer('synthetic.check', clock.now().getTime())],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as { sessionId: string; generation: number };
  };

  const sessionA = await regHost({
    token: hostAToken,
    hostId: 'host-a',
    agentId: 'agent-a',
    workspaceId: 'ws-a',
    bootId: 'boot-a-1',
    reqId: 'reg-a-1',
    maxConcurrent: opts.maxConcurrentA ?? 2,
  });

  const seedRunAndJob = async (runId = 'run-c6', checkId = 'synthetic.check') => {
    const targetManifest = checkId === 'synthetic.pending' ? manifestPending : manifest;
    const now = clock.now().toISOString();
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'Synthetic C6 bounded verification recovery',
      workingContext: { repoPath: fx.repo, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    store.upsertRunGitState({
      tenantId,
      crewRunId: runId,
      baseBranch: 'main',
      baseSha: fx.baseSha,
      integrationBranch: 'integration/' + runId,
      integrationSha: fx.commit1,
      updatedAt: now,
    });
    const metadata: SharedRunRecord = {
      tenantId,
      runId,
      scopeId: 'scope',
      parentIssueId: 'issue-' + runId,
      planningAttempt: 0,
      planningState: 'complete',
      projectionState: 'confirmed',
      taskLabels: {},
      qaStage: 'required',
      qaAttempt: 0,
      qaState: 'in_qa',
      reviewedIntegrationSha: fx.commit1,
      reviewedIntegrationTreeSha: fx.tree1,
      effectiveVerificationPolicy: policy,
      requiredChecks: [checkId],
      qaChecks: [checkId],
      memberIdentities: [],
      coordination: {
        coordinatorActorId: 'coord-' + runId,
        invitations: [],
        assignments: [] as SharedAssignmentRecord[],
        outcomes: [],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
        verificationJobs: [],
        verificationBundles: [],
      },
    };
    store.putSharedRun(metadata);
    const target: VerificationQaIdentity = {
      kind: 'integrated_qa',
      scopeId: 'scope',
      runId,
      qaAttempt: 0,
      integratedCommitSha: fx.commit1,
      integratedTreeSha: fx.tree1,
    };
    const reqDigest = requiredChecksDigestFor(policy, 'qa');
    const created = await rt.shared.ensurePendingVerificationJob({
      scopeId: 'scope',
      runId,
      stage: 'qa',
      target,
      checkId,
      profileVersion: targetManifest.profileVersion,
      profileDigest: targetManifest.profileDigest,
      policyDigest: policy.policyDigest,
      inputsDigest: targetManifest.inputsDigest,
      requiredChecksDigest: reqDigest,
      transferKey: 'bundle-' + runId,
    });
    const runNow = store.getSharedRun(tenantId, runId)!;
    const bundleDigest = sha256('bundle-' + created.job.jobId);
    runNow.coordination!.verificationBundles = [
      {
        transferKey: 'bundle-' + runId,
        bundleDigest,
        scopeId: 'scope',
        runId,
        stage: 'qa',
        target,
        createdAt: now,
      },
    ];
    store.putSharedRun(runNow);
    return created.job;
  };

  const inbox = async (params: {
    token: string;
    session: { sessionId: string; generation: number };
    requestId: string;
  }) =>
    callHttp('/v1/shared/verification/inbox', params.token, {
      contractVersion: '1.0',
      correlationId: 'corr-' + params.requestId,
      requestId: params.requestId,
      scopeId: 'scope',
      sessionId: params.session.sessionId,
      sessionGeneration: params.session.generation,
    });

  const claimJob = async (params: {
    token: string;
    session: { sessionId: string; generation: number };
    job: SharedVerificationJobRecord;
    processInstanceId: string;
    requestId: string;
  }) =>
    callHttp('/v1/shared/verification/claim', params.token, {
      contractVersion: '1.0',
      correlationId: 'corr-' + params.requestId,
      requestId: params.requestId,
      runId: params.job.runId,
      scopeId: 'scope',
      sessionId: params.session.sessionId,
      sessionGeneration: params.session.generation,
      processInstanceId: params.processInstanceId,
      jobId: params.job.jobId,
      expectedEligibilityGeneration: params.job.eligibilityGeneration,
    });

  const reportJob = async (params: {
    token: string;
    keyPair: ReturnType<typeof makeVerifierKeyPair>;
    session: { sessionId: string; generation: number };
    jobId: string;
    runId?: string;
    leaseToken: string;
    claimNonce: string;
    requestId: string;
    reprobeOverrides?: Record<string, unknown>;
    resultOverrides?: Record<string, unknown>;
  }) => {
    const runId = params.runId ?? 'run-c6';
    const jobAfterClaim = rt.shared.getVerificationJob(runId, params.jobId)!;
    const latestGen = jobAfterClaim.generations[jobAfterClaim.generations.length - 1]!;
    return callHttp(
      '/v1/shared/verification/report',
      params.token,
      makeSignedReport({
        keyPair: params.keyPair,
        job: jobAfterClaim,
        generation: latestGen,
        sessionId: params.session.sessionId,
        sessionGeneration: params.session.generation,
        leaseToken: params.leaseToken,
        claimNonce: params.claimNonce,
        nowMs: clock.now().getTime(),
        requestId: params.requestId,
        reprobeOverrides: params.reprobeOverrides,
        resultOverrides: params.resultOverrides,
      }),
    );
  };

  const grantB = async (expectedRevision = 0, overrides: Record<string, unknown> = {}) => {
    const gpB = await callHttp('/v1/shared/grants/put', hostBToken, {
      contractVersion: '1.0',
      correlationId: 'corr-gp-b-' + expectedRevision,
      requestId: 'req-gp-b-' + expectedRevision,
      scopeId: 'scope',
      poolId: 'pool-b',
      expectedRevision,
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', 'qa'],
      workspaces: [{ id: 'ws-b', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: opts.maxConcurrentB ?? 2,
      enabled: true,
      verificationGrant: makeGrant(profileDigests),
      ...overrides,
    });
    expect(gpB.status, JSON.stringify(gpB.body)).toBe(200);
    return gpB;
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await rt.app.close();
    if (store instanceof SqliteStore) store.close();
  };

  const reopenSqlite = async () => {
    if (!(store instanceof SqliteStore)) {
      throw new Error('reopenSqlite is only supported on sqlite harness');
    }
    await rt.app.close();
    store.close();
    closed = true;
    const store2 = new SqliteStore(dbPath);
    const rt2 = await buildRuntime(store2);
    return {
      store: store2,
      shared: rt2.shared,
      app: rt2.app,
      close: async () => {
        await rt2.app.close();
        store2.close();
      },
    };
  };

  return {
    fx,
    store,
    clock,
    waker,
    tenantId,
    dbPath,
    config,
    credentials,
    profileDigests,
    get services() {
      return rt.services;
    },
    get shared() {
      return rt.shared;
    },
    get app() {
      return rt.app;
    },
    callHttp,
    putScope,
    makeOffer,
    manifest,
    policy,
    opToken,
    hostAToken,
    hostBToken,
    keyA,
    keyB,
    sessionA,
    regHost,
    seedRunAndJob,
    inbox,
    claimJob,
    reportJob,
    grantB,
    close,
    reopenSqlite,
    derivedEnvA: deriveEnvId({ hostId: 'host-a', poolId: 'pool-a', manifest }),
    derivedEnvB: deriveEnvId({ hostId: 'host-b', poolId: 'pool-b', manifest }),
    deriveVerificationJobIdentity,
  };
}

describe.each(['memory', 'sqlite'] as const)('C6 verification recovery (%s)', (kind) => {
  it('records failedEnvironments on trusted confirmed infra failure and auto-replaces once to eligible different environmentId on sweep', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-1',
        requestId: 'req-claim-a-1',
      });
      expect(claim1.status).toBe(200);
      const c1 = claim1.body as {
        token: string;
        claimNonce: string;
        environmentId: string;
      };
      expect(c1.environmentId).toBe(ctx.derivedEnvA);

      const rep1 = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-a-unavail',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });
      expect(rep1.status, JSON.stringify(rep1.body)).toBe(200);
      expect(rep1.body.state).toBe('waiting_unavailable');

      const jobAfterFail = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(jobAfterFail.recovery.failedEnvironments).toHaveLength(1);
      expect(jobAfterFail.recovery.failedEnvironments[0]).toMatchObject({
        environmentId: ctx.derivedEnvA,
        failedGeneration: 1,
        failureReason: 'runtime_unavailable',
        failedAtRepairEpoch: 0,
      });

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b',
        workspaceId: 'ws-b',
        bootId: 'boot-b-1',
        reqId: 'reg-b-1',
      });

      await ctx.shared.webhooks.runOnce();
      const jobAfterSweep = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(jobAfterSweep.state).toBe('pending');
      expect(jobAfterSweep.recovery.replacementsUsed).toBe(1);
      expect(jobAfterSweep.eligibilityGeneration).toBe(job.eligibilityGeneration + 1);
      expect(jobAfterSweep.recovery.waitingSince).toBeUndefined();
      expect(jobAfterSweep.recovery.waitEscalatedAt).toBeUndefined();
    } finally {
      await ctx.close();
    }
  });

  it('exhausts replacement budget on second confirmed infra failure even if repair proof arrives later', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-e1',
        requestId: 'req-claim-e1',
      });
      expect(claim1.status).toBe(200);
      const c1 = claim1.body as { token: string; claimNonce: string };

      const rep1 = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-e1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });
      expect(rep1.body.state).toBe('waiting_unavailable');

      await ctx.grantB();
      const sessionB = await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b',
        workspaceId: 'ws-b',
        bootId: 'boot-b-e1',
        reqId: 'reg-b-e1',
      });
      await ctx.shared.webhooks.runOnce();

      const replacedJob = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(replacedJob.state).toBe('pending');
      expect(replacedJob.recovery.replacementsUsed).toBe(1);

      const claim2 = await ctx.claimJob({
        token: ctx.hostBToken,
        session: sessionB,
        job: replacedJob,
        processInstanceId: 'proc-b-e2',
        requestId: 'req-claim-e2',
      });
      expect(claim2.status, JSON.stringify(claim2.body)).toBe(200);
      const c2 = claim2.body as { token: string; claimNonce: string; environmentId: string };
      expect(c2.environmentId).toBe(ctx.derivedEnvB);

      const rep2 = await ctx.reportJob({
        token: ctx.hostBToken,
        keyPair: ctx.keyB,
        session: sessionB,
        jobId: job.jobId,
        leaseToken: c2.token,
        claimNonce: c2.claimNonce,
        requestId: 'req-rep-e2',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'dependency_unavailable' },
      });
      expect(rep2.status).toBe(200);
      expect(rep2.body.state).toBe('waiting_unavailable');

      await ctx.shared.webhooks.runOnce();
      const exhausted = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(exhausted.state).toBe('escalated');
      expect(exhausted.recovery.replacementsUsed).toBe(1);
      expect(exhausted.recovery.exhaustedEscalatedAt).toBeDefined();
      expect(exhausted.recovery.failedEnvironments).toHaveLength(2);
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);

      const escalations = ctx.shared.getVerificationRecoveryEscalations('run-c6');
      expect(escalations).toHaveLength(1);
      expect(escalations[0]).toMatchObject({
        kind: 'budget_exhausted',
        jobId: job.jobId,
        runId: 'run-c6',
        scopeId: 'scope',
        replacementsUsed: 1,
        maxReplacements: 1,
      });
      // Ensure zero path / token leakage in sanitized escalation
      const serialized = JSON.stringify(escalations[0]);
      expect(serialized).not.toContain(ctx.fx.repo);
      expect(serialized).not.toContain(ctx.hostAToken);
      expect(serialized).not.toContain(ctx.opToken);

      // Recording a repair proof after exhaustion MUST NOT resurrect the escalated job
      const firstEscAt = exhausted.recovery.exhaustedEscalatedAt;
      ctx.clock.advanceMs(10_000);
      ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
        scopeId: 'scope',
        environmentId: ctx.derivedEnvA,
        repairEpoch: 1,
        reason: 'host-a patched after exhaustion',
        evidenceDigest: sha256('repair-after-exhaustion'),
      });
      await ctx.regHost({
        token: ctx.hostAToken,
        hostId: 'host-a',
        agentId: 'agent-a-post',
        workspaceId: 'ws-a',
        bootId: 'boot-a-post',
        reqId: 'reg-a-post',
      });
      await ctx.shared.webhooks.runOnce();
      const stillExhausted = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(stillExhausted.state).toBe('escalated');
      expect(stillExhausted.recovery.exhaustedEscalatedAt).toBe(firstEscAt);
    } finally {
      await ctx.close();
    }
  });

  it('requires operator-authenticated monotonic repairEpoch and strictly newer probe to unblock same environmentId, resists churn, and preserves proofs across scope_put', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-r1',
        requestId: 'req-claim-r1',
      });
      expect(claim1.status).toBe(200);
      const c1 = claim1.body as { token: string; claimNonce: string };
      const rep1 = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-r1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });
      expect(rep1.body.state).toBe('waiting_unavailable');

      // Mere session/agent/boot/probe/timestamp churn MUST NOT unblock the failed environmentId
      ctx.clock.advanceMs(5_000);
      const churnedSession = await ctx.regHost({
        token: ctx.hostAToken,
        hostId: 'host-a',
        agentId: 'agent-a-churned',
        workspaceId: 'ws-a',
        bootId: 'boot-a-churned',
        reqId: 'reg-a-churned',
        readiness: [ctx.makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');

      // Non-operator and invalid repair proof attempts rejected with zero stored state
      expect(() =>
        ctx.shared.recordEnvironmentRepairProof(ctx.hostAToken, {
          scopeId: 'scope',
          environmentId: ctx.derivedEnvA,
          repairEpoch: 1,
          reason: 'non-operator attempt',
          evidenceDigest: sha256('ev-unauth'),
        }),
      ).toThrow(/operator/i);
      expect(() =>
        ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
          scopeId: 'other-scope',
          environmentId: ctx.derivedEnvA,
          repairEpoch: 1,
          reason: 'wrong scope',
          evidenceDigest: sha256('ev-scope'),
        }),
      ).toThrow();
      expect(() =>
        ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
          scopeId: 'scope',
          environmentId: ctx.derivedEnvA,
          repairEpoch: 1,
          reason: 'bad\ncontrol',
          evidenceDigest: sha256('ev-bad'),
        }),
      ).toThrow();
      expect(ctx.store.getSharedScope(ctx.tenantId, 'scope')!.environmentRepairs).toBeUndefined();

      // Record valid monotonic repairEpoch = 1
      ctx.clock.advanceMs(5_000);
      const repairedAtMs = ctx.clock.now().getTime();
      const proof1 = ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
        scopeId: 'scope',
        environmentId: ctx.derivedEnvA,
        repairEpoch: 1,
        repairedAt: new Date(repairedAtMs).toISOString(),
        reason: 'reinstalled sandbox runtime',
        evidenceDigest: sha256('ev-repair-1'),
      });
      expect(proof1.repairEpoch).toBe(1);
      expect(proof1.repairedByOperatorId).toBe('user-op');

      // Non-monotonic epoch rejected
      expect(() =>
        ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
          scopeId: 'scope',
          environmentId: ctx.derivedEnvA,
          repairEpoch: 1,
          reason: 'duplicate epoch',
          evidenceDigest: sha256('ev-dup'),
        }),
      ).toThrow();

      // scope_put MUST preserve environmentRepairs
      const scopeRev = ctx.store.getSharedScope(ctx.tenantId, 'scope')!.revision;
      await ctx.putScope(scopeRev);
      expect(ctx.store.getSharedScope(ctx.tenantId, 'scope')!.environmentRepairs).toHaveLength(1);

      // Equal or stale probedAt (<= repairedAt) MUST remain blocked
      await ctx.regHost({
        token: ctx.hostAToken,
        hostId: 'host-a',
        agentId: 'agent-a-equal',
        workspaceId: 'ws-a',
        bootId: 'boot-a-equal',
        reqId: 'reg-a-equal',
        readiness: [ctx.makeOffer('synthetic.check', repairedAtMs)],
      });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');
      const equalInbox = await ctx.inbox({
        token: ctx.hostAToken,
        session: churnedSession,
        requestId: 'req-in-equal',
      });
      expect(equalInbox.status).toBe(200);
      expect(equalInbox.body.items).toEqual([]);

      // Fresh probe strictly AFTER repairedAt unblocks host-a on sweep!
      ctx.clock.advanceMs(1_000);
      const freshSessionA = await ctx.regHost({
        token: ctx.hostAToken,
        hostId: 'host-a',
        agentId: 'agent-a-repaired',
        workspaceId: 'ws-a',
        bootId: 'boot-a-repaired',
        reqId: 'reg-a-repaired',
        readiness: [ctx.makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      await ctx.shared.webhooks.runOnce();
      const requeued = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(requeued.state).toBe('pending');
      expect(requeued.recovery.replacementsUsed).toBe(1);

      // Stale session (old offer <= repairedAt) still blocked at inbox & claim
      const freshInbox = await ctx.inbox({
        token: ctx.hostAToken,
        session: freshSessionA,
        requestId: 'req-in-fresh',
      });
      expect(freshInbox.status).toBe(200);
      expect((freshInbox.body.items as unknown[]).length).toBe(1);

      const claim2 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: freshSessionA,
        job: requeued,
        processInstanceId: 'proc-a-r2',
        requestId: 'req-claim-r2',
      });
      expect(claim2.status, JSON.stringify(claim2.body)).toBe(200);
      const c2 = claim2.body as { token: string; claimNonce: string; environmentId: string };
      expect(c2.environmentId).toBe(ctx.derivedEnvA);

      // A second infra failure on the repaired environment records failedAtRepairEpoch = 1
      const rep2 = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: freshSessionA,
        jobId: job.jobId,
        leaseToken: c2.token,
        claimNonce: c2.claimNonce,
        requestId: 'req-rep-r2',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });
      expect(rep2.status).toBe(200);
      const afterFail2 = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(afterFail2.recovery.failedEnvironments[1]).toMatchObject({
        environmentId: ctx.derivedEnvA,
        failedGeneration: 2,
        failedAtRepairEpoch: 1,
      });
    } finally {
      await ctx.close();
    }
  });

  it('never retries assertion_failure or non-retryable unknown, and escalates unknown once', async () => {
    const ctx = await openHarness(kind);
    try {
      const jobAssert = await ctx.seedRunAndJob('run-assert');
      const claimA = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job: jobAssert,
        processInstanceId: 'proc-a-as1',
        requestId: 'req-claim-as1',
      });
      const cA = claimA.body as { token: string; claimNonce: string };
      const repA = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: jobAssert.jobId,
        runId: 'run-assert',
        leaseToken: cA.token,
        claimNonce: cA.claimNonce,
        requestId: 'req-rep-as1',
        resultOverrides: { outcome: 'assertion_failure', reason: 'assertion_failed' },
      });
      expect(repA.status, JSON.stringify(repA.body)).toBe(200);
      expect(repA.body.state).toBe('assertion_failed');
      const afterAssert = ctx.shared.getVerificationJob('run-assert', jobAssert.jobId)!;
      expect(afterAssert.recovery.replacementsUsed).toBe(0);
      expect(afterAssert.recovery.failedEnvironments).toHaveLength(0);
      expect(afterAssert.recovery.exhaustedEscalatedAt).toBeUndefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-assert')!.ownerNeeded).not.toBe(true);

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-unk',
        workspaceId: 'ws-b',
        bootId: 'boot-b-unk',
        reqId: 'reg-b-unk',
      });
      const jobUnk = await ctx.seedRunAndJob('run-unk');
      const claimU = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job: jobUnk,
        processInstanceId: 'proc-a-u1',
        requestId: 'req-claim-u1',
      });
      const cU = claimU.body as { token: string; claimNonce: string };
      const repU = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: jobUnk.jobId,
        runId: 'run-unk',
        leaseToken: cU.token,
        claimNonce: cU.claimNonce,
        requestId: 'req-rep-u1',
        reprobeOverrides: {
          status: 'unknown',
          outcome: 'unknown',
          reason: 'contradictory_observation',
          trusted: false,
        },
        resultOverrides: { outcome: 'unknown', reason: 'contradictory_observation' },
      });
      expect(repU.status, JSON.stringify(repU.body)).toBe(200);
      expect(repU.body.state).toBe('escalated');
      await ctx.shared.webhooks.runOnce();
      const afterUnk = ctx.shared.getVerificationJob('run-unk', jobUnk.jobId)!;
      expect(afterUnk.state).toBe('escalated');
      expect(afterUnk.recovery.replacementsUsed).toBe(0);
      expect(afterUnk.recovery.failedEnvironments).toHaveLength(0);
      expect(afterUnk.recovery.exhaustedEscalatedAt).toBeDefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-unk')!.ownerNeeded).toBe(true);
      const esc = ctx.shared.getVerificationRecoveryEscalations('run-unk');
      expect(esc).toHaveLength(1);
      expect(esc[0]?.kind).toBe('non_retryable_unknown');
    } finally {
      await ctx.close();
    }
  });

  it('never takes over suspect jobs on sweep, holds capacity, and sets ownerNeeded if operator recovery escalates exhausted suspect job', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-s1',
        requestId: 'req-claim-s1',
      });
      expect(claim1.status).toBe(200);

      // Register ready alternate host-b
      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-s',
        workspaceId: 'ws-b',
        bootId: 'boot-b-s',
        reqId: 'reg-b-s',
      });

      // Expire lease & session; sweep fences to suspect + quarantine, NEVER auto-requeues
      ctx.clock.advanceMs(WAIT_ESCALATION_MS + 60_000);
      await ctx.shared.webhooks.runOnce();
      await ctx.shared.webhooks.runOnce();

      const suspectJob = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(suspectJob.state).toBe('suspect');
      expect(suspectJob.recovery.replacementsUsed).toBe(0);
      expect(suspectJob.recovery.waitEscalatedAt).toBeUndefined();
      const runBeforeRec = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      expect(runBeforeRec.coordination!.quarantines.some((q) => q.jobId === job.jobId)).toBe(true);

      // Mark budget exhausted before operator recovery to verify ownerNeeded = true
      runBeforeRec.coordination!.verificationJobs![0]!.recovery.replacementsUsed = 1;
      ctx.store.putSharedRun(runBeforeRec);

      const qId = `vjob:${job.jobId}:g1`;
      const rec = await ctx.callHttp('/v1/shared/recoveries', ctx.opToken, {
        contractVersion: '1.0',
        correlationId: 'corr-rec-s1',
        requestId: 'req-rec-s1',
        runId: 'run-c6',
        expectedRevision: ctx.store.getCrewRevision(ctx.tenantId, 'run-c6')!,
        assignmentId: qId,
        proofKind: 'verified_stop',
        proofEvidenceDigest: sha256('stop-proof-s1'),
        note: 'verified host stopped',
        expectedLeaseRevision: 0,
      });
      expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      const afterRec = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(afterRec.state).toBe('escalated');
      expect(afterRec.recovery.exhaustedEscalatedAt).toBeDefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('waits with zero budget burn when alternate host is busy or offline, emits wait escalation once at 1,800,000 ms, and clears markers and ownerNeeded on recovery', async () => {
    const ctx = await openHarness(kind, {
      maxConcurrentScope: 2,
      maxConcurrentA: 1,
      maxConcurrentB: 1,
    });
    try {
      const job1 = await ctx.seedRunAndJob('run-c6');
      const job2 = await ctx.seedRunAndJob('run-other');

      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job: job1,
        processInstanceId: 'proc-a-b1',
        requestId: 'req-claim-b1',
      });
      expect(claim1.status).toBe(200);
      const c1 = claim1.body as { token: string; claimNonce: string };

      const rep1 = await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job1.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-b1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'dependency_unavailable' },
      });
      expect(rep1.body.state).toBe('waiting_unavailable');

      // Register host-b with maxConcurrent = 1 and occupy it with run-other
      await ctx.grantB();
      const sessionB = await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-busy',
        workspaceId: 'ws-b',
        bootId: 'boot-b-busy',
        reqId: 'reg-b-busy',
        maxConcurrent: 1,
      });
      const claimOther = await ctx.claimJob({
        token: ctx.hostBToken,
        session: sessionB,
        job: job2,
        processInstanceId: 'proc-b-other',
        requestId: 'req-claim-b-other',
      });
      expect(claimOther.status).toBe(200);
      const cOther = claimOther.body as { token: string; claimNonce: string };

      // Sweep while host-b is busy (alive & ready, at maxConcurrent=1): zero budget burn
      await ctx.shared.webhooks.runOnce();
      const busyBefore = ctx.shared.getVerificationJob('run-c6', job1.jobId)!;
      expect(busyBefore.state).toBe('waiting_unavailable');
      expect(busyBefore.recovery.replacementsUsed).toBe(0);
      expect(busyBefore.recovery.waitEscalatedAt).toBeUndefined();

      // Release host-b capacity by completing job2 while sessionB is alive
      const repOther = await ctx.reportJob({
        token: ctx.hostBToken,
        keyPair: ctx.keyB,
        session: sessionB,
        jobId: job2.jobId,
        runId: 'run-other',
        leaseToken: cOther.token,
        claimNonce: cOther.claimNonce,
        requestId: 'req-rep-b-other-pass',
      });
      expect(repOther.status, JSON.stringify(repOther.body)).toBe(200);

      // Advance past readiness/session TTL so host-b is offline first: wait escalation fires once at 1,800,000 ms
      ctx.clock.advanceMs(WAIT_ESCALATION_MS - 1);
      await ctx.shared.webhooks.runOnce();
      const beforeEsc = ctx.shared.getVerificationJob('run-c6', job1.jobId)!;
      expect(beforeEsc.state).toBe('waiting_unavailable');
      expect(beforeEsc.recovery.replacementsUsed).toBe(0);
      expect(beforeEsc.recovery.waitEscalatedAt).toBeUndefined();

      ctx.clock.advanceMs(1);
      await ctx.shared.webhooks.runOnce();
      const atWait = ctx.shared.getVerificationJob('run-c6', job1.jobId)!;
      expect(atWait.state).toBe('waiting_unavailable');
      expect(atWait.recovery.replacementsUsed).toBe(0);
      expect(atWait.recovery.waitEscalatedAt).toBeDefined();
      const escAt = atWait.recovery.waitEscalatedAt;
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);

      // Subsequent sweep stays idempotent
      ctx.clock.advanceMs(10_000);
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job1.jobId)!.recovery.waitEscalatedAt).toBe(
        escAt,
      );

      // Bring host-b back online with fresh readiness -> wakes & requeues & clears wait markers + ownerNeeded
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-busy',
        workspaceId: 'ws-b',
        bootId: 'boot-b-busy',
        reqId: 'reg-b-refresh',
        maxConcurrent: 1,
        readiness: [ctx.makeOffer('synthetic.check', ctx.clock.now().getTime())],
      });
      await ctx.shared.webhooks.runOnce();
      const recovered = ctx.shared.getVerificationJob('run-c6', job1.jobId)!;
      expect(recovered.state).toBe('pending');
      expect(recovered.recovery.replacementsUsed).toBe(1);
      expect(recovered.recovery.waitingSince).toBeUndefined();
      expect(recovered.recovery.waitEscalatedAt).toBeUndefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  it('keeps ownerNeeded true on wait recovery when an open question exists', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-q1',
        requestId: 'req-claim-q1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-q1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      const run = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      run.questions = [
        {
          questionId: 'q-1',
          runId: 'run-c6',
          githubIssueNumber: 12,
          question: 'Confirm desired behavior?',
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'api',
          askedAt: ctx.clock.now().toISOString(),
          status: 'open',
        },
      ];
      ctx.store.putSharedRun(run);

      ctx.clock.advanceMs(WAIT_ESCALATION_MS);
      await ctx.shared.webhooks.runOnce();
      expect(
        ctx.shared.getVerificationJob('run-c6', job.jobId)!.recovery.waitEscalatedAt,
      ).toBeDefined();

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-q',
        workspaceId: 'ws-b',
        bootId: 'boot-b-q',
        reqId: 'reg-b-q',
      });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('pending');
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('re-evaluates live authority on every sweep without caching revoked credentials, disabled grants, expired verifier keys, or disabled scopes', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-auth1',
        requestId: 'req-claim-auth1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-auth1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-auth',
        workspaceId: 'ws-b',
        bootId: 'boot-b-auth',
        reqId: 'reg-b-auth',
      });

      // 1. Revoke host-b credential -> sweep must NOT requeue
      const credB = ctx.credentials.find((c) => c.id === 'cred-b')!;
      credB.revokedAt = ctx.clock.now().toISOString();
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');
      credB.revokedAt = null;

      // 2. Disable pool-b verificationGrant -> sweep must NOT requeue
      await ctx.grantB(1, {
        verificationGrant: { ...makeGrant(ctx.profileDigests), enabled: false },
      });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');
      await ctx.grantB(2, { verificationGrant: makeGrant(ctx.profileDigests) });

      // 3. Expire host-b verifier key -> sweep must NOT requeue
      const verifierB = ctx.config.shared.verifierKeys.find((k) => k.keyId === ctx.keyB.keyId)!;
      verifierB.expiresAt = new Date(ctx.clock.now().getTime() - 1000).toISOString();
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');
      verifierB.expiresAt = '2099-01-01T00:00:00.000Z';

      // 4. Disable scope -> sweep must NOT requeue
      const scopeRev = ctx.store.getSharedScope(ctx.tenantId, 'scope')!.revision;
      await ctx.putScope(scopeRev, { enabled: false });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('waiting_unavailable');
      await ctx.putScope(scopeRev + 1, { enabled: true });

      // Now all live authority checks pass -> sweep requeues
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('pending');
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.recovery.replacementsUsed).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it('produces at most one replacement and zero duplicate generations under concurrent sweeps', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-c1',
        requestId: 'req-claim-c1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-c1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-conc',
        workspaceId: 'ws-b',
        bootId: 'boot-b-conc',
        reqId: 'reg-b-conc',
      });

      await Promise.all([
        ctx.shared.webhooks.runOnce(),
        ctx.shared.webhooks.runOnce(),
        Promise.resolve().then(() => ctx.shared.sweepVerificationRecovery()),
      ]);

      const after = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(after.state).toBe('pending');
      expect(after.recovery.replacementsUsed).toBe(1);
      expect(after.eligibilityGeneration).toBe(job.eligibilityGeneration + 1);
      expect(after.generations).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });

  it('rolls back atomically leaving zero partial state when sweep persistence throws', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-rb1',
        requestId: 'req-claim-rb1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-rb1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-rb',
        workspaceId: 'ws-b',
        bootId: 'boot-b-rb',
        reqId: 'reg-b-rb',
      });

      const before = structuredClone(ctx.shared.getVerificationJob('run-c6', job.jobId)!);
      const origPut = ctx.store.putSharedRun.bind(ctx.store);
      const spy = vi.spyOn(ctx.store, 'putSharedRun').mockImplementation((rec) => {
        origPut(rec);
        throw new Error('simulated tx failure after putSharedRun');
      });
      expect(() => ctx.shared.sweepVerificationRecovery()).toThrow('simulated tx failure');
      spy.mockRestore();

      const afterRollback = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(afterRollback).toEqual(before);
    } finally {
      await ctx.close();
    }
  });

  it('clears exhaustedEscalatedAt, ownerNeeded, and escalations when an escalated job is superseded by a newer target', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-sup1',
        requestId: 'req-claim-sup1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-sup1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      await ctx.grantB();
      const sessionB = await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-sup',
        workspaceId: 'ws-b',
        bootId: 'boot-b-sup',
        reqId: 'reg-b-sup',
      });
      await ctx.shared.webhooks.runOnce();
      const replaced = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      const claim2 = await ctx.claimJob({
        token: ctx.hostBToken,
        session: sessionB,
        job: replaced,
        processInstanceId: 'proc-b-sup2',
        requestId: 'req-claim-sup2',
      });
      const c2 = claim2.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostBToken,
        keyPair: ctx.keyB,
        session: sessionB,
        jobId: job.jobId,
        leaseToken: c2.token,
        claimNonce: c2.claimNonce,
        requestId: 'req-rep-sup2',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'dependency_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'dependency_unavailable' },
      });

      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('escalated');
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toHaveLength(1);

      // Supersede via real ensurePendingVerificationJob with a newer commit/qaAttempt
      writeRepoFile(ctx.fx.repo, 'src/mod.ts', 'export const answer = 43;\n');
      git(ctx.fx.repo, ['add', '.']);
      git(ctx.fx.repo, ['commit', '-m', 'candidate-2']);
      const commit2 = git(ctx.fx.repo, ['rev-parse', 'HEAD']);
      const tree2 = await resolveCommittedTreeSha(ctx.fx.repo, commit2);
      const now = ctx.clock.now().toISOString();
      ctx.store.upsertRunGitState({
        tenantId: ctx.tenantId,
        crewRunId: 'run-c6',
        baseBranch: 'main',
        baseSha: ctx.fx.baseSha,
        integrationBranch: 'integration/run-c6',
        integrationSha: commit2,
        updatedAt: now,
      });
      const runRec = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      runRec.qaAttempt = 1;
      runRec.reviewedIntegrationSha = commit2;
      runRec.reviewedIntegrationTreeSha = tree2;
      ctx.store.putSharedRun(runRec);

      const newTarget: VerificationQaIdentity = {
        kind: 'integrated_qa',
        scopeId: 'scope',
        runId: 'run-c6',
        qaAttempt: 1,
        integratedCommitSha: commit2,
        integratedTreeSha: tree2,
      };
      await ctx.shared.ensurePendingVerificationJob({
        scopeId: 'scope',
        runId: 'run-c6',
        stage: 'qa',
        target: newTarget,
        checkId: 'synthetic.check',
        profileVersion: ctx.manifest.profileVersion,
        profileDigest: ctx.manifest.profileDigest,
        policyDigest: ctx.policy.policyDigest,
        inputsDigest: ctx.manifest.inputsDigest,
        requiredChecksDigest: requiredChecksDigestFor(ctx.policy, 'qa'),
        transferKey: 'bundle-run-c6-v2',
      });

      await ctx.shared.webhooks.runOnce();
      const prior = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(prior.state).toBe('superseded');
      expect(prior.recovery.exhaustedEscalatedAt).toBeUndefined();
      expect(prior.recovery.waitEscalatedAt).toBeUndefined();
      expect(prior.recovery.waitingSince).toBeUndefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).not.toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('clears stale escalation markers and ownerNeeded on sweep for an already-superseded job', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-legacy',
        requestId: 'req-claim-legacy',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-legacy',
        reprobeOverrides: {
          status: 'unknown',
          outcome: 'unknown',
          reason: 'untrusted_observation',
          trusted: false,
        },
        resultOverrides: { outcome: 'unknown', reason: 'untrusted_observation' },
      });
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toHaveLength(1);

      // Simulate a pre-fix superseded job retaining exhaustedEscalatedAt
      const runRec = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      runRec.coordination!.verificationJobs![0]!.state = 'superseded';
      ctx.store.putSharedRun(runRec);

      await ctx.shared.webhooks.runOnce();
      const after = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(after.recovery.exhaustedEscalatedAt).toBeUndefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).not.toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('clears waitEscalatedAt, waitingSince, ownerNeeded, and escalations when a wait-escalated job is superseded', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-wsup1',
        requestId: 'req-claim-wsup1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-wsup1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      ctx.clock.advanceMs(WAIT_ESCALATION_MS);
      await ctx.shared.webhooks.runOnce();
      expect(
        ctx.shared.getVerificationJob('run-c6', job.jobId)!.recovery.waitEscalatedAt,
      ).toBeDefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toHaveLength(1);

      writeRepoFile(ctx.fx.repo, 'src/mod.ts', 'export const answer = 44;\n');
      git(ctx.fx.repo, ['add', '.']);
      git(ctx.fx.repo, ['commit', '-m', 'candidate-wait-sup']);
      const commit2 = git(ctx.fx.repo, ['rev-parse', 'HEAD']);
      const tree2 = await resolveCommittedTreeSha(ctx.fx.repo, commit2);
      ctx.store.upsertRunGitState({
        tenantId: ctx.tenantId,
        crewRunId: 'run-c6',
        baseBranch: 'main',
        baseSha: ctx.fx.baseSha,
        integrationBranch: 'integration/run-c6',
        integrationSha: commit2,
        updatedAt: ctx.clock.now().toISOString(),
      });
      const runRec = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      runRec.qaAttempt = 1;
      runRec.reviewedIntegrationSha = commit2;
      runRec.reviewedIntegrationTreeSha = tree2;
      ctx.store.putSharedRun(runRec);

      await ctx.shared.ensurePendingVerificationJob({
        scopeId: 'scope',
        runId: 'run-c6',
        stage: 'qa',
        target: {
          kind: 'integrated_qa',
          scopeId: 'scope',
          runId: 'run-c6',
          qaAttempt: 1,
          integratedCommitSha: commit2,
          integratedTreeSha: tree2,
        },
        checkId: 'synthetic.check',
        profileVersion: ctx.manifest.profileVersion,
        profileDigest: ctx.manifest.profileDigest,
        policyDigest: ctx.policy.policyDigest,
        inputsDigest: ctx.manifest.inputsDigest,
        requiredChecksDigest: requiredChecksDigestFor(ctx.policy, 'qa'),
        transferKey: 'bundle-run-c6-wv2',
      });

      await ctx.shared.webhooks.runOnce();
      const prior = ctx.shared.getVerificationJob('run-c6', job.jobId)!;
      expect(prior.state).toBe('superseded');
      expect(prior.recovery.waitEscalatedAt).toBeUndefined();
      expect(prior.recovery.waitingSince).toBeUndefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).not.toBe(true);
      expect(ctx.shared.getVerificationRecoveryEscalations('run-c6')).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('does not treat waiting_on_operator_triage as ownerNeeded when a wait-escalated job recovers', async () => {
    const ctx = await openHarness(kind);
    try {
      const job = await ctx.seedRunAndJob();
      const claim1 = await ctx.claimJob({
        token: ctx.hostAToken,
        session: ctx.sessionA,
        job,
        processInstanceId: 'proc-a-tri1',
        requestId: 'req-claim-tri1',
      });
      const c1 = claim1.body as { token: string; claimNonce: string };
      await ctx.reportJob({
        token: ctx.hostAToken,
        keyPair: ctx.keyA,
        session: ctx.sessionA,
        jobId: job.jobId,
        leaseToken: c1.token,
        claimNonce: c1.claimNonce,
        requestId: 'req-rep-tri1',
        reprobeOverrides: {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
          trusted: true,
        },
        resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
      });

      const runRec = ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!;
      runRec.waitReason = 'waiting_on_operator_triage';
      ctx.store.putSharedRun(runRec);

      ctx.clock.advanceMs(WAIT_ESCALATION_MS);
      await ctx.shared.webhooks.runOnce();
      expect(
        ctx.shared.getVerificationJob('run-c6', job.jobId)!.recovery.waitEscalatedAt,
      ).toBeDefined();
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);

      await ctx.grantB();
      await ctx.regHost({
        token: ctx.hostBToken,
        hostId: 'host-b',
        agentId: 'agent-b-tri',
        workspaceId: 'ws-b',
        bootId: 'boot-b-tri',
        reqId: 'reg-b-tri',
      });
      await ctx.shared.webhooks.runOnce();
      expect(ctx.shared.getVerificationJob('run-c6', job.jobId)!.state).toBe('pending');
      expect(ctx.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  if (kind === 'sqlite') {
    it('preserves failedEnvironments, environmentRepairs, waitingSince, waitEscalatedAt, replacementsUsed, and eligibilityGeneration across genuine SQLite close and reopen', async () => {
      const ctx = await openHarness('sqlite');
      let reopened: Awaited<ReturnType<typeof ctx.reopenSqlite>> | undefined;
      try {
        const job = await ctx.seedRunAndJob();
        const claim1 = await ctx.claimJob({
          token: ctx.hostAToken,
          session: ctx.sessionA,
          job,
          processInstanceId: 'proc-a-persist',
          requestId: 'req-claim-persist',
        });
        const c1 = claim1.body as { token: string; claimNonce: string };
        await ctx.reportJob({
          token: ctx.hostAToken,
          keyPair: ctx.keyA,
          session: ctx.sessionA,
          jobId: job.jobId,
          leaseToken: c1.token,
          claimNonce: c1.claimNonce,
          requestId: 'req-rep-persist',
          reprobeOverrides: {
            status: 'unavailable',
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            trusted: true,
          },
          resultOverrides: { outcome: 'unavailable', reason: 'runtime_unavailable' },
        });

        ctx.clock.advanceMs(WAIT_ESCALATION_MS);
        await ctx.shared.webhooks.runOnce();

        ctx.shared.recordEnvironmentRepairProof(ctx.opToken, {
          scopeId: 'scope',
          environmentId: ctx.derivedEnvA,
          repairEpoch: 1,
          reason: 'persisted repair proof',
          evidenceDigest: sha256('persist-repair-ev'),
        });

        const before = structuredClone(ctx.shared.getVerificationJob('run-c6', job.jobId)!);
        const beforeRepairs = structuredClone(
          ctx.store.getSharedScope(ctx.tenantId, 'scope')!.environmentRepairs,
        );
        expect(before.recovery.waitEscalatedAt).toBeDefined();
        expect(beforeRepairs).toHaveLength(1);

        reopened = await ctx.reopenSqlite();
        const after = reopened.shared.getVerificationJob('run-c6', job.jobId)!;
        const afterRepairs = reopened.store.getSharedScope(
          ctx.tenantId,
          'scope',
        )!.environmentRepairs;
        expect(after.state).toBe('waiting_unavailable');
        expect(after.recovery).toEqual(before.recovery);
        expect(after.eligibilityGeneration).toBe(before.eligibilityGeneration);
        expect(afterRepairs).toEqual(beforeRepairs);
        expect(reopened.store.getSharedRun(ctx.tenantId, 'run-c6')!.ownerNeeded).toBe(true);
      } finally {
        if (reopened) await reopened.close();
        else await ctx.close();
      }
    });
  }
});
