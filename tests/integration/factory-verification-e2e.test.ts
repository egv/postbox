import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign as ed25519Sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FastifyInstance } from 'fastify';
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
import type { GitHubComment, GitHubIssue } from '../../src/adapters/github';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedConfiguration,
  type SharedCredential,
  type SharedVerificationGrant,
  type SharedVerificationJobGeneration,
  type SharedVerificationJobRecord,
  type VerificationCheckResult,
} from '../../src/domain/shared';
import { VERIFICATION_WAIT_ESCALATION_MS } from '../../src/domain/verification-recovery';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { createSharedBridge } from '../../src/mcp/shared-bridge';
import { buildServices } from '../../src/services/container';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import {
  SHARED_REPO_PATHS_ENV,
  buildVerificationAttestationPayload,
  computeVerificationEvidenceDigest,
  computeVerificationReprobeReceiptDigest,
} from '../../src/services/shared';
import { parseVerificationAlertMarker } from '../../src/services/shared-github';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { FakeWaker } from '../helpers';
import { envelope, scopeInput, tenant } from '../helpers/shared-026';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const REPOSITORY_ID = '52';
const INSTALLATION_ID = '18';
const ARTIFACT_ORIGIN = 'https://artifacts.atlas.invalid';
const SANDBOX_ID = 'atlas-synthetic-sandbox-v1';

// Previously unknown synthetic verification pack (not built into verification-packs/).
const ATLAS_CAP = 'atlas-runtime';
const ATLAS_WORK_CHECK = 'synth.atlas.work';
const ATLAS_REVIEW_CHECK = 'synth.atlas.review';
const ATLAS_QA_CHECK = 'synth.atlas.qa';
const ATLAS_PROBE_REF = 'probe.atlas.v1';
const ATLAS_EXEC_REF = 'exec.atlas.v1';

let savedRepoPathsEnv: string | undefined;
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
  else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
  savedRepoPathsEnv = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Atlas Synthetic',
      GIT_AUTHOR_EMAIL: 'atlas@example.invalid',
      GIT_COMMITTER_NAME: 'Atlas Synthetic',
      GIT_COMMITTER_EMAIL: 'atlas@example.invalid',
    },
  }).trim();
}

function writeFileRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

interface CandidateArtifact {
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  files: Array<{ path: string; bytes: string; mode: 'file' }>;
  deletions: string[];
}

async function createAtlasGitRepo() {
  const root = makeTempDir('postbox-d4-atlas-');
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const artifactDir = join(root, 'artifacts');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  writeFileRel(workDir, 'README.md', '# atlas synthetic repo\n');
  writeFileRel(workDir, 'src/atlas-feature.txt', 'initial\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'base atlas commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const baseSha = git(workDir, ['rev-parse', 'HEAD']);

  async function makeCandidate(label: string, content: string): Promise<CandidateArtifact> {
    git(workDir, ['checkout', '-B', `atlas-${label}-${randomBytes(3).toString('hex')}`, baseSha]);
    writeFileRel(workDir, 'src/atlas-feature.txt', content);
    git(workDir, ['add', '-A']);
    git(workDir, ['commit', '-m', `candidate ${label}`]);
    const commitSha = git(workDir, ['rev-parse', 'HEAD']);
    const treeSha = await resolveCommittedTreeSha(workDir, commitSha);
    const sourceDigest = await computeCommittedSourceDigest(
      workDir,
      REPOSITORY_ID,
      baseSha,
      commitSha,
    );
    const bytes = readFileSync(join(workDir, 'src/atlas-feature.txt')).toString('base64');
    return {
      commitSha,
      treeSha,
      sourceDigest,
      files: [{ path: 'src/atlas-feature.txt', bytes, mode: 'file' }],
      deletions: [],
    };
  }

  return {
    root,
    bareDir,
    workDir,
    artifactDir,
    baseSha,
    candidateV1: await makeCandidate('v1', 'atlas feature v1 (missing boundary guard)\n'),
    candidateV2: await makeCandidate('v2', 'atlas feature v2 (boundary guard fixed)\n'),
  };
}

function makeKeyPair(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function makeAtlasManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { family: 'atlas-synthetic', checkId, mode: 'strict' };
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: [ATLAS_CAP],
    resourceBounds: {
      timeoutMs: 15_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 64,
      maxOutputBytes: 16_384,
    },
    isolation: {
      network: 'none' as const,
      readOnlyInput: true as const,
      scratchMode: 'disposable_outside_checkout' as const,
      noGitMetadata: true as const,
      noHostCredentials: true as const,
      sandboxBoundary: SANDBOX_ID,
    },
    expectedEvidence: [{ kind: 'atlas_report', requiredDigests: ['log'] }],
    probeRef: ATLAS_PROBE_REF,
    executorRef: ATLAS_EXEC_REF,
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}

function makeReadinessOffer(manifest: ApprovedProfileManifest, nowMs: number, ttlMs = 300_000) {
  return {
    scopeId: 'scope',
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    requiredCapabilities: [...manifest.requiredCapabilities],
    probedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    probeDigest: sha256(`atlas-ready-${manifest.checkId}-${nowMs}`),
  };
}

function makeSignedAtlasReport(params: {
  keyPair: ReturnType<typeof makeKeyPair>;
  job: SharedVerificationJobRecord;
  generation: SharedVerificationJobGeneration;
  sessionId: string;
  sessionGeneration: number;
  leaseToken: string;
  claimNonce: string;
  nowMs: number;
  requestId: string;
  bundleDigest: string;
  outcome: 'pass' | 'unavailable';
  reason?: VerificationCheckResult['reason'];
}) {
  const reason: VerificationCheckResult['reason'] =
    params.reason ?? (params.outcome === 'pass' ? 'verified_pass' : 'runtime_unavailable');
  const evidence = [
    { kind: 'atlas_report', digests: { log: sha256(`atlas-log-${params.requestId}`) } },
  ];
  const evidenceBundleDigest = computeVerificationEvidenceDigest(evidence);
  const resultBase = {
    checkId: params.job.checkId,
    profileVersion: params.job.profileVersion,
    profileDigest: params.job.profileDigest,
    policyDigest: params.job.policyDigest,
    inputDigest: params.job.inputDigest,
    assignmentGeneration: params.generation.generation,
    requiredChecksDigest: params.job.requiredChecksDigest,
    evidenceDigest: evidenceBundleDigest,
    outcome: params.outcome,
    reason,
  };
  const result: VerificationCheckResult =
    params.job.stage === 'qa' && params.job.target.kind === 'integrated_qa'
      ? { ...resultBase, stage: 'qa', target: params.job.target }
      : params.job.stage !== 'qa' && params.job.target.kind === 'candidate'
        ? { ...resultBase, stage: params.job.stage, target: params.job.target }
        : (() => {
            throw new Error('stage/target mismatch');
          })();
  const reprobeCore = {
    probeDigest: sha256(`atlas-reprobe-${params.requestId}`),
    probedAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 120_000).toISOString(),
    profileDigest: params.job.profileDigest,
    inputsDigest: params.job.inputsDigest,
    status: params.outcome === 'unavailable' ? ('unavailable' as const) : ('ready' as const),
    outcome: params.outcome === 'unavailable' ? ('unavailable' as const) : ('pass' as const),
    reason,
    trusted: true,
  };
  const reprobe = {
    ...reprobeCore,
    receiptDigest: computeVerificationReprobeReceiptDigest(
      reprobeCore as Parameters<typeof computeVerificationReprobeReceiptDigest>[0],
    ),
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
    reprobe: reprobe as Parameters<typeof buildVerificationAttestationPayload>[0]['reprobe'],
    executorRef: ATLAS_EXEC_REF,
    sandboxBoundaryId: SANDBOX_ID,
    environmentId: params.generation.environmentId,
    evidenceBundleDigest,
    issuedAt,
  });
  const canonical = canonicalCrewPayload(payload);
  const attestationDigest = sha256(canonical);
  const signature = ed25519Sign(null, Buffer.from(canonical), params.keyPair.privateKey).toString(
    'base64',
  );
  return {
    ...envelope(params.requestId),
    runId: params.job.runId,
    sessionId: params.sessionId,
    sessionGeneration: params.sessionGeneration,
    processInstanceId: params.generation.processInstanceId,
    jobId: params.job.jobId,
    generation: params.generation.generation,
    leaseId: params.generation.leaseId,
    token: params.leaseToken,
    result,
    reprobe,
    attestation: {
      keyId: params.keyPair.keyId,
      algorithm: 'ed25519' as const,
      nonce: params.claimNonce,
      issuedAt,
      executorRef: ATLAS_EXEC_REF,
      sandboxBoundaryId: SANDBOX_ID,
      environmentId: params.generation.environmentId,
      inputBundleDigest: params.bundleDigest,
      reprobeReceiptDigest: reprobe.receiptDigest,
      evidenceBundleDigest,
      attestationDigest,
      signature,
    },
    evidence,
  };
}

function makeAtlasPolicy(manifests: {
  work: ApprovedProfileManifest;
  review: ApprovedProfileManifest;
  qa: ApprovedProfileManifest;
}) {
  return {
    policyVersion: 'atlas-v1',
    checks: {
      [ATLAS_WORK_CHECK]: {
        profileVersion: manifests.work.profileVersion,
        profileDigest: manifests.work.profileDigest,
        inputsDigest: manifests.work.inputsDigest,
      },
      [ATLAS_REVIEW_CHECK]: {
        profileVersion: manifests.review.profileVersion,
        profileDigest: manifests.review.profileDigest,
        inputsDigest: manifests.review.inputsDigest,
      },
      [ATLAS_QA_CHECK]: {
        profileVersion: manifests.qa.profileVersion,
        profileDigest: manifests.qa.profileDigest,
        inputsDigest: manifests.qa.inputsDigest,
      },
    },
    rules: [
      {
        id: 'atlas-work-rule',
        match: { labels: ['atlas'], roles: ['dev'] as const },
        requireChecks: [ATLAS_WORK_CHECK],
      },
      {
        id: 'atlas-review-rule',
        match: { labels: ['atlas'], roles: ['reviewer'] as const },
        requireChecks: [ATLAS_REVIEW_CHECK],
      },
      {
        id: 'atlas-qa-rule',
        match: { labels: ['atlas'], roles: ['qa'] as const },
        requireChecks: [ATLAS_QA_CHECK],
      },
    ],
  };
}

async function openAtlasHarness(kind: 'memory' | 'sqlite') {
  const repo = await createAtlasGitRepo();
  const manifests = {
    work: makeAtlasManifest(ATLAS_WORK_CHECK),
    review: makeAtlasManifest(ATLAS_REVIEW_CHECK),
    qa: makeAtlasManifest(ATLAS_QA_CHECK),
  };
  const allDigests = [
    manifests.work.profileDigest,
    manifests.review.profileDigest,
    manifests.qa.profileDigest,
  ];
  const allCheckIds = [ATLAS_WORK_CHECK, ATLAS_REVIEW_CHECK, ATLAS_QA_CHECK];
  const clock = new FakeClock(new Date('2026-12-22T14:00:00.000Z'));
  const tokens = {
    operator: 'atlas-op-token',
    hostA: 'atlas-host-a-token',
    hostB: 'atlas-host-b-token',
  };
  const keys = {
    hostA: makeKeyPair('atlas-key-host-a'),
    hostB: makeKeyPair('atlas-key-host-b'),
  };
  const baseRepo = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID };
  const makeGrant = (allowBundleUpload: boolean): SharedVerificationGrant => ({
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: allCheckIds,
    profileDigests: allDigests,
    allowBundleRead: true,
    allowBundleUpload,
  });
  const wsA = [
    { id: 'ws-a1', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const },
    { id: 'ws-a2', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const },
  ];
  const wsB = [
    { id: 'ws-b1', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const },
    { id: 'ws-b2', repositoryId: REPOSITORY_ID, isolation: 'isolated' as const },
  ];
  const baseCred = {
    audience: 'shared-v1' as const,
    scopeIds: ['scope'],
    repositories: [baseRepo],
    capabilities: ['typescript', ATLAS_CAP],
    maxConcurrent: 4,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const credentials: SharedCredential[] = [
    {
      ...baseCred,
      id: 'cred-op',
      tokenHash: sha256(tokens.operator),
      userId: 'user-op',
      poolId: null,
      permissions: ['operator', 'audit', 'reconcile'],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      workspaces: [{ id: 'ws-op', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    },
    {
      ...baseCred,
      id: 'cred-host-a',
      tokenHash: sha256(tokens.hostA),
      userId: 'user-a',
      poolId: 'pool-a',
      permissions: ['contribute', 'plan'],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      workspaces: wsA,
      verificationGrant: makeGrant(true),
    },
    {
      ...baseCred,
      id: 'cred-host-b',
      tokenHash: sha256(tokens.hostB),
      userId: 'user-b',
      poolId: 'pool-b',
      permissions: ['contribute'],
      roles: ['worker', 'reviewer', 'qa'],
      workspaces: wsB,
      verificationGrant: makeGrant(false),
    },
  ];

  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo.bareDir}`;

  const comments: GitHubComment[] = [];
  const issues: GitHubIssue[] = [
    {
      id: '8801',
      number: 88,
      title: 'Synthetic atlas D4 rehearsal issue',
      body: 'Exercise unknown atlas verification pack end-to-end',
      labels: ['crew', 'atlas'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    },
  ];
  const pullRequests: Array<{
    number: number;
    url: string;
    state: 'open';
    headSha: string;
    headBranch: string;
    baseBranch: string;
    title: string;
    body: string;
  }> = [];
  const integrationRef = { headSha: repo.baseSha, treeSha: '' };
  const upsertPullRequest = vi.fn(
    async (
      _scope: unknown,
      input: {
        headBranch: string;
        baseBranch?: string;
        headSha?: string;
        title: string;
        body: string;
      },
      authorize?: () => void,
    ) => {
      authorize?.();
      const existing = pullRequests.find((pr) => pr.headBranch === input.headBranch);
      if (existing) return existing;
      const pr = {
        number: pullRequests.length + 1,
        url: `https://github.example.invalid/owner/repo/pull/${pullRequests.length + 1}`,
        state: 'open' as const,
        headSha: input.headSha ?? integrationRef.headSha,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch ?? 'main',
        title: input.title,
        body: input.body,
      };
      pullRequests.push(pr);
      return pr;
    },
  );
  const fakeGitHub = {
    verifyRepository: async (id: {
      installationId: string;
      repositoryId: string;
      owner: string;
      repository: string;
    }) => id,
    getIssue: async (_scope: unknown, num: number) => {
      const issue = issues.find((i) => i.number === num);
      if (!issue) throw new Error(`unexpected issue ${num}`);
      return issue;
    },
    listIssues: async () => issues,
    parent: async () => undefined,
    relation: async () => undefined,
    createIssue: async (_scope: unknown, title: string, body: string) => {
      const created: GitHubIssue = {
        id: String(8900 + issues.length),
        number: 89 + issues.length,
        title,
        body,
        labels: [],
        state: 'open',
        pullRequest: false,
        appCreator: true,
      };
      issues.push(created);
      return created;
    },
    comments: async () => [...comments],
    getComment: async (_scope: unknown, id: string) => {
      const found = comments.find((c) => c.id === id);
      if (!found) throw new Error(`unexpected comment ${id}`);
      return found;
    },
    writeComment: async (
      _scope: unknown,
      _num: number,
      body: string,
      id?: string,
      authorize: () => void = () => {},
    ) => {
      authorize();
      const existing = id ? comments.find((c) => c.id === id) : undefined;
      if (existing) {
        existing.body = body;
        return { ...existing };
      }
      const created: GitHubComment = { id: String(500 + comments.length), body, appCreator: true };
      comments.push(created);
      return { ...created };
    },
    getIssueDetails: async (_scope: unknown, num: number) => ({
      ...(issues.find((i) => i.number === num) ?? issues[0]!),
      authorLogin: 'author-atlas',
      assigneeLogins: [],
    }),
    listIssueCommentsDetailed: async () => [],
    syncIssueLabels: async () => undefined,
    getIntegrationRevision: async () => ({
      headSha: integrationRef.headSha,
      treeSha: integrationRef.treeSha,
    }),
    listPullRequests: async () => pullRequests,
    upsertPullRequest,
  };

  const sharedConfig: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'd4-k1',
    replayKey: Buffer.alloc(32, 0x51),
    credentials,
    verifierKeys: [
      {
        keyId: keys.hostA.keyId,
        publicKey: keys.hostA.publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-a',
        hostId: 'host-a',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        keyId: keys.hostB.keyId,
        publicKey: keys.hostB.publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-b',
        hostId: 'host-b',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    approvedProfileManifests: [manifests.work, manifests.review, manifests.qa],
    artifactOrigins: [ARTIFACT_ORIGIN],
    github: fakeGitHub as unknown as NonNullable<SharedConfiguration['github']>,
    verifyRepository: async (id) => id,
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['scope'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'author',
          reviewerMemberId: 'reviewer',
          reviewerUserId: 'review-user',
          manifestDigest: sha256('atlas-design-manifest'),
          decision: 'SHIP',
          proofEvidenceDigest: sha256('atlas-design-proof'),
          validatedByOperatorId: 'user-op',
        },
      },
    ],
  };

  const dbPath = kind === 'sqlite' ? join(repo.root, 'd4-atlas.sqlite') : undefined;
  const openBridges: Array<() => Promise<void>> = [];

  async function startInstance() {
    const store = dbPath ? new SqliteStore(dbPath) : new MemoryStore();
    const services = buildServices(
      {
        ...loadConfig({ AUTH_MODE: 'local' }),
        listenerProfile: 'shared' as const,
        shared: sharedConfig,
      },
      store,
      clock,
      new FakeSpawner(),
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const app: FastifyInstance = buildApp(services);
    await services.shared?.webhooks.stop();
    const poolInvites = new PoolInvitesService({
      coordinatorUrl: 'http://127.0.0.1:0',
      binaryBaseUrl: 'http://127.0.0.1:0',
      clock,
      store,
      bus: services.bus,
      wakeup: services.wakeup,
      shared: sharedConfig,
      artifactDirectory: repo.artifactDir,
      verificationBundleRepoPath: () => repo.bareDir,
      verifyGitHubIdentity: async () => null,
    });
    registerPoolJoinRoutes(app, poolInvites);
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return { store, services, poolInvites, app, baseUrl };
  }

  let current = await startInstance();

  return {
    repo,
    manifests,
    clock,
    tokens,
    keys,
    comments,
    pullRequests,
    integrationRef,
    upsertPullRequest,
    wsA,
    wsB,
    makeGrant,
    get store() {
      return current.store;
    },
    get services() {
      return current.services;
    },
    get poolInvites() {
      return current.poolInvites;
    },
    async request(path: string, body: unknown, token: string) {
      const res = await fetch(`${current.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async mcpClient(token: string, hostId: string) {
      const credFile = join(repo.root, `cred-${randomBytes(4).toString('hex')}`);
      writeFileSync(credFile, token, { mode: 0o600 });
      const bridge = createSharedBridge({
        coordinatorUrl: current.baseUrl,
        credentialFile: credFile,
        scopeId: 'scope',
        hostId,
        agentId: `agent-${hostId}`,
        capabilities: ['typescript', ATLAS_CAP],
        maxConcurrent: 4,
        artifactOrigins: [ARTIFACT_ORIGIN],
        workspaces: [
          { id: 'ws-b1', root: repo.workDir, repositoryId: REPOSITORY_ID, isolation: 'isolated' },
        ],
        profiles: [
          {
            role: 'worker',
            provider: 'fake',
            transport: 'cli',
            executable: process.execPath,
            args: ['-e', ''],
            allowedEnvKeys: [],
          },
        ],
      });
      const client = new Client({ name: 'd4-atlas-mcp', version: '1.0.0' }, { capabilities: {} });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
      const close = async () => {
        await Promise.all([client.close(), bridge.close()]);
      };
      openBridges.push(close);
      return {
        close,
        async call(tool: string, args: unknown) {
          const out = await client.callTool({
            name: tool,
            arguments: args as Record<string, unknown>,
          });
          const text = (out.content as Array<{ type: string; text: string }>)[0]!.text;
          return {
            isError: Boolean(out.isError),
            body: JSON.parse(text) as Record<string, unknown>,
          };
        },
      };
    },
    async reopen() {
      if (kind !== 'sqlite') return;
      while (openBridges.length > 0) await openBridges.pop()?.();
      await current.app.close();
      current.store.close();
      current = await startInstance();
    },
    async close() {
      while (openBridges.length > 0) await openBridges.pop()?.();
      await current.app.close();
      current.store.close();
    },
  };
}

const alertIntents = (store: MemoryStore | SqliteStore, runId: string) =>
  (store.getSharedRun(tenant, runId)?.projection?.intents ?? []).filter(
    (intent) => intent.kind === 'verification_alert',
  );
const alertComments = (comments: GitHubComment[]) =>
  comments.filter((c) => parseVerificationAlertMarker(c.body));

describe.each(['memory', 'sqlite'] as const)('D4 factory verification E2E (%s)', (kind) => {
  it('exercises unknown pack, A5 disabled, unavailable A -> wait/notify once -> B recovery, isolated stale A lease fence, preserved finding, independent SHIP/QA, and single PR', async () => {
    const h = await openAtlasHarness(kind);
    try {
      const nowMs = h.clock.now().getTime();
      const scopePut = await h.request(
        '/v1/shared/scopes/put',
        {
          ...scopeInput('d4-scope'),
          installationId: INSTALLATION_ID,
          repositoryId: REPOSITORY_ID,
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          eligibleLabel: 'crew',
          qaStage: 'required',
          maxConcurrent: 4,
          verificationPolicy: makeAtlasPolicy(h.manifests),
        },
        h.tokens.operator,
      );
      expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

      for (const [reqId, poolId, token, workspaces, roles, upload] of [
        [
          'd4-grant-a',
          'pool-a',
          h.tokens.hostA,
          h.wsA,
          ['planner', 'worker', 'reviewer', 'qa'],
          true,
        ],
        ['d4-grant-b', 'pool-b', h.tokens.hostB, h.wsB, ['worker', 'reviewer', 'qa'], false],
      ] as const) {
        const g = await h.request(
          '/v1/shared/grants/put',
          {
            ...envelope(reqId),
            scopeId: 'scope',
            poolId,
            expectedRevision: 0,
            roles,
            capabilities: ['typescript', ATLAS_CAP],
            workspaces,
            maxConcurrent: 4,
            enabled: true,
            verificationGrant: h.makeGrant(upload),
          },
          token,
        );
        expect(g.status, JSON.stringify(g.body)).toBe(200);
      }

      const registerHost = async (
        reqId: string,
        hostId: string,
        bootId: string,
        roles: string[],
        workspaceIds: string[],
        readiness: ReturnType<typeof makeReadinessOffer>[],
        token: string,
      ) => {
        const res = await h.request(
          '/v1/shared/hosts/register',
          {
            ...envelope(reqId),
            scopeId: 'scope',
            hostId,
            agentId: `agent-${hostId}`,
            bootId,
            runnerType: 'cli',
            provider: 'fake',
            roles,
            capabilities: ['typescript', ATLAS_CAP],
            workspaceIds,
            maxConcurrent: 4,
            protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
            readiness,
          },
          token,
        );
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body as { sessionId: string; generation: number };
      };

      // Runner A starts ready for work check; Runner B starts online with EMPTY readiness.
      let sessionA = await registerHost(
        'd4-reg-a',
        'host-a',
        'atlas-boot-a',
        ['planner', 'worker', 'reviewer', 'qa'],
        ['ws-a1', 'ws-a2'],
        [makeReadinessOffer(h.manifests.work, nowMs)],
        h.tokens.hostA,
      );
      await registerHost(
        'd4-reg-b-init',
        'host-b',
        'atlas-boot-b-0',
        ['worker', 'reviewer', 'qa'],
        ['ws-b1', 'ws-b2'],
        [],
        h.tokens.hostB,
      );

      // Admit run & claim planner lease.
      const admit = await h.request(
        '/v1/shared/admissions',
        { ...envelope('d4-admit'), scopeId: 'scope', parentIssueId: '8801', parentIssueNumber: 88 },
        h.tokens.operator,
      );
      expect(admit.status, JSON.stringify(admit.body)).toBe(200);
      const runId = String(admit.body.runId);
      h.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha: h.repo.baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: h.repo.baseSha,
        updatedAt: h.clock.now().toISOString(),
      });

      const planInbox = await h.request(
        '/v1/shared/inbox',
        {
          contractVersion: '1.0',
          correlationId: 'd4-plan-inbox',
          scopeId: 'scope',
          sessionId: sessionA.sessionId,
          generation: sessionA.generation,
          role: 'planner',
          limit: 20,
          waitMs: 0,
        },
        h.tokens.hostA,
      );
      const planInvite = (planInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
      const planClaim = await h.request(
        '/v1/shared/claims',
        {
          ...envelope('d4-plan-claim'),
          runId,
          sessionId: sessionA.sessionId,
          generation: sessionA.generation,
          kind: 'planning',
          processInstanceId: 'planner-a',
          invitationMessageId: planInvite.messageId,
          expectedPlanningAttempt: planInvite.planningAttempt,
          designReviewReceiptId: 'design',
        },
        h.tokens.hostA,
      );
      expect(planClaim.status, JSON.stringify(planClaim.body)).toBe(200);
      const statusPrePlan = await h.request(
        '/v1/shared/status',
        { contractVersion: '1.0', correlationId: 'd4-status', runId },
        h.tokens.operator,
      );
      const design = planClaim.body.designAuthorization as {
        manifestDigest: string;
        receiptId: string;
        registryRevision: number;
      };
      const basePlanBody = {
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        assignmentId: planClaim.body.assignmentId,
        token: planClaim.body.token,
        processInstanceId: planClaim.body.processInstanceId,
        planningAttempt: planClaim.body.planningAttempt,
        expectedRevision: statusPrePlan.body.revision,
        designManifestDigest: design.manifestDigest,
        designReviewReceiptId: design.receiptId,
        expectedDesignRegistryRevision: design.registryRevision,
      };
      const baseTask = {
        key: 'atlas-impl',
        title: 'Implement atlas feature',
        description: 'Synthetic atlas feature',
        dependsOn: [],
        substantial: false,
        integration: true,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      };

      // Real A5 plan-time negative control: evidence_only MUST be refused by pinned scope policy.
      const a5Plan = await h.request(
        '/v1/shared/plans',
        {
          ...basePlanBody,
          ...envelope('d4-plan-a5-denied'),
          tasks: [
            {
              ...baseTask,
              deliveryMode: 'evidence_only',
              evidenceOnlyDeclaration: {
                category: 'measurement',
                policyVersion: 'a5-v1',
                policyDigest: sha256('a5-policy'),
                requiredChecks: [ATLAS_WORK_CHECK],
              },
            },
          ],
        },
        h.tokens.hostA,
      );
      expect(a5Plan.status).toBe(403);
      expect(a5Plan.body.code).toBe('FORBIDDEN');
      expect(a5Plan.body.message).toBe(
        'evidence-only delivery is not enabled by pinned scope policy',
      );

      // Normal source-delivery plan succeeds.
      const planRes = await h.request(
        '/v1/shared/plans',
        { ...basePlanBody, ...envelope('d4-plan'), tasks: [baseTask] },
        h.tokens.hostA,
      );
      expect(planRes.status, JSON.stringify(planRes.body)).toBe(200);
      const taskId = String((planRes.body.tasks as Array<Record<string, unknown>>)[0]!.taskId);

      let mcpA = await h.mcpClient(h.tokens.hostA, 'host-a');
      let mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');

      const claimWork = async (reqId: string, expectedAttempt: number) => {
        const wInbox = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: `${reqId}-inbox`,
            scopeId: 'scope',
            sessionId: sessionA.sessionId,
            generation: sessionA.generation,
            role: 'worker',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.hostA,
        );
        const inv = (wInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const c = await h.request(
          '/v1/shared/claims',
          {
            ...envelope(reqId),
            runId,
            sessionId: sessionA.sessionId,
            generation: sessionA.generation,
            kind: 'work',
            taskId,
            expectedAttempt,
            processInstanceId: `${reqId}-proc`,
            invitationMessageId: inv.messageId,
            expectedEligibilityGeneration: inv.eligibilityGeneration,
          },
          h.tokens.hostA,
        );
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        return c.body as Record<string, unknown>;
      };

      const uploadAndDefer = async (
        prefix: string,
        work: Record<string, unknown>,
        attempt: number,
        candidate: CandidateArtifact,
      ) => {
        const upload = await mcpA.call('postbox_pool_verification_bundle_upload', {
          scopeId: 'scope',
          runId,
          taskId,
          attempt,
          sessionId: sessionA.sessionId,
          generation: sessionA.generation,
          assignmentId: work.assignmentId,
          token: work.token,
          processInstanceId: work.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: candidate.commitSha,
          treeSha: candidate.treeSha,
          sourceDigest: candidate.sourceDigest,
          files: candidate.files,
          deletions: candidate.deletions,
        });
        expect(upload.isError, JSON.stringify(upload.body)).toBe(false);
        const transferKey = String(upload.body.transferKey);
        const bundleDigest = String(upload.body.bundleDigest);
        const defer = await h.request(
          '/v1/shared/outcomes',
          {
            ...envelope(`${prefix}-defer`),
            runId,
            sessionId: sessionA.sessionId,
            generation: sessionA.generation,
            processInstanceId: work.processInstanceId,
            assignmentId: work.assignmentId,
            token: work.token,
            taskId,
            attempt,
            outcome: 'deferred_verification',
            evidenceDigest: bundleDigest,
            baseSha: h.repo.baseSha,
            commitSha: candidate.commitSha,
            treeSha: candidate.treeSha,
            sourceDigest: candidate.sourceDigest,
            transferKey,
            unavailableCheckIds: [ATLAS_WORK_CHECK],
          },
          h.tokens.hostA,
        );
        expect(defer.status, JSON.stringify(defer.body)).toBe(200);
        return { transferKey, bundleDigest };
      };

      const completeWork = async (
        prefix: string,
        work: Record<string, unknown>,
        attempt: number,
        candidate: CandidateArtifact,
        acceptedResult: unknown,
      ) => {
        const ev = `atlas-work-ev-${prefix}`;
        const evDigest = sha256(ev);
        await h.poolInvites.uploadArtifacts(h.tokens.hostA, {
          ...envelope(`${prefix}-art`),
          scopeId: 'scope',
          runId,
          taskId,
          attempt,
          sessionId: sessionA.sessionId,
          generation: sessionA.generation,
          assignmentId: String(work.assignmentId),
          token: String(work.token),
          processInstanceId: String(work.processInstanceId),
          manifest: JSON.stringify({ files: candidate.files }),
          evidence: ev,
          files: [],
        });
        git(h.repo.workDir, [
          'push',
          'origin',
          `${candidate.commitSha}:refs/heads/postbox/task-${attempt}`,
        ]);
        await h.poolInvites.gitState(h.tokens.hostA, {
          ...envelope(`${prefix}-git`),
          scopeId: 'scope',
          runId,
          taskId,
          attempt,
          sessionId: sessionA.sessionId,
          generation: sessionA.generation,
          assignmentId: String(work.assignmentId),
          token: String(work.token),
          processInstanceId: String(work.processInstanceId),
          action: 'record_attempt',
          baseSha: h.repo.baseSha,
          reviewedSha: candidate.commitSha,
          sourceDigest: candidate.sourceDigest,
        });
        const done = await h.request(
          '/v1/shared/outcomes',
          {
            ...envelope(`${prefix}-complete`),
            runId,
            sessionId: sessionA.sessionId,
            generation: sessionA.generation,
            processInstanceId: work.processInstanceId,
            assignmentId: work.assignmentId,
            token: work.token,
            taskId,
            attempt,
            outcome: 'completed',
            sourceDigest: candidate.sourceDigest,
            evidenceDigest: evDigest,
            checks: [{ name: 'test', status: 'pass', evidenceDigest: evDigest }],
            artifacts: [
              {
                kind: 'source',
                uri: `${ARTIFACT_ORIGIN}/source/${candidate.sourceDigest}`,
                digest: candidate.sourceDigest,
                shareWithTaskIds: [taskId],
              },
              {
                kind: 'evidence',
                uri: `${ARTIFACT_ORIGIN}/evidence/${evDigest}`,
                digest: evDigest,
                shareWithTaskIds: [taskId],
              },
            ],
            verificationResults: [acceptedResult],
          },
          h.tokens.hostA,
        );
        expect(done.status, JSON.stringify(done.body)).toBe(200);
      };

      // Producer (Runner A) saves immutable candidate v1 and defers verification.
      const workA0 = await claimWork('d4-work-a0', 0);
      const { transferKey: transferKeyV1, bundleDigest: bundleDigestV1 } = await uploadAndDefer(
        'd4-v1',
        workA0,
        0,
        h.repo.candidateV1,
      );

      // Runner A claims the verification job and reports confirmed infra unavailability.
      const vinboxA = await mcpA.call('postbox_shared_verification_inbox', {
        ...envelope('d4-vinbox-a'),
        scopeId: 'scope',
        runId,
        sessionId: sessionA.sessionId,
        sessionGeneration: sessionA.generation,
      });
      const vItemA = (vinboxA.body.items as Array<Record<string, unknown>>)[0]!;
      const claimVerifA = await mcpA.call('postbox_shared_verification_claim', {
        ...envelope('d4-vclaim-a'),
        runId,
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        sessionGeneration: sessionA.generation,
        processInstanceId: 'checker-a',
        jobId: vItemA.jobId,
        expectedEligibilityGeneration: vItemA.eligibilityGeneration,
      });
      expect(claimVerifA.isError, JSON.stringify(claimVerifA.body)).toBe(false);
      const jobAfterClaimA = h.store.getSharedRun(tenant, runId)!.coordination!
        .verificationJobs![0]!;
      const genA = jobAfterClaimA.generations[0]!;
      const staleAToken = String(claimVerifA.body.token);
      const staleANonce = String(claimVerifA.body.claimNonce);

      const unavailA = await mcpA.call(
        'postbox_shared_verification_report',
        makeSignedAtlasReport({
          keyPair: h.keys.hostA,
          job: jobAfterClaimA,
          generation: genA,
          sessionId: sessionA.sessionId,
          sessionGeneration: sessionA.generation,
          leaseToken: staleAToken,
          claimNonce: staleANonce,
          nowMs: h.clock.now().getTime(),
          requestId: 'd4-unavail-a',
          bundleDigest: bundleDigestV1,
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
        }),
      );
      expect(unavailA.isError, JSON.stringify(unavailA.body)).toBe(false);

      // No capable alternate runner online -> wait with ZERO attempt charge and ZERO budget burn.
      const waitingJob = h.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!;
      expect(waitingJob.state).toBe('waiting_unavailable');
      expect(waitingJob.recovery.replacementsUsed).toBe(0);
      expect(h.store.getTask(tenant, taskId)!.attempt).toBe(0);

      // Past wait escalation threshold: multiple sweeps & reconciles emit ONE sanitized notice.
      h.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 1_000);
      h.services.shared!.sweepVerificationRecovery();
      h.services.shared!.sweepVerificationRecovery();
      expect(
        (
          await h.request(
            '/v1/shared/reconcile',
            { ...envelope('d4-rec-wait-1'), runId },
            h.tokens.operator,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await h.request(
            '/v1/shared/reconcile',
            { ...envelope('d4-rec-wait-2'), runId },
            h.tokens.operator,
          )
        ).status,
      ).toBe(200);
      expect(alertIntents(h.store, runId)).toHaveLength(1);
      expect(alertIntents(h.store, runId)[0]).toMatchObject({
        noticeKind: 'missing_capability',
        alertStatus: 'active',
      });
      const waitComments = alertComments(h.comments);
      expect(waitComments).toHaveLength(1);
      expect(waitComments[0]!.body).toContain('### Missing verification capability');
      expect(waitComments[0]!.body).not.toContain(waitingJob.jobId);
      expect(waitComments[0]!.body).not.toContain(ATLAS_WORK_CHECK);

      // Verify durability across SQLite close/reopen while waiting on immutable saved input.
      if (kind === 'sqlite') {
        await h.reopen();
        mcpA = await h.mcpClient(h.tokens.hostA, 'host-a');
        mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');
        const reopenedJob = h.store.getSharedRun(tenant, runId)!.coordination!
          .verificationJobs![0]!;
        expect(reopenedJob.transferKey).toBe(transferKeyV1);
        expect(reopenedJob.state).toBe('waiting_unavailable');
        expect(alertIntents(h.store, runId)).toHaveLength(1);
      }

      // Bring up alternate capable Runner B (fresh readiness, valid grant, non-draining) + re-reg A.
      sessionA = await registerHost(
        'd4-reg-a-resumed',
        'host-a',
        'atlas-boot-a-resumed',
        ['planner', 'worker', 'reviewer', 'qa'],
        ['ws-a1', 'ws-a2'],
        [],
        h.tokens.hostA,
      );
      const sessionB = await registerHost(
        'd4-reg-b-ready',
        'host-b',
        'atlas-boot-b-ready',
        ['worker', 'reviewer', 'qa'],
        ['ws-b1', 'ws-b2'],
        [
          makeReadinessOffer(h.manifests.work, h.clock.now().getTime()),
          makeReadinessOffer(h.manifests.review, h.clock.now().getTime()),
          makeReadinessOffer(h.manifests.qa, h.clock.now().getTime()),
        ],
        h.tokens.hostB,
      );

      h.services.shared!.sweepVerificationRecovery();
      const requeuedJob = h.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!;
      expect(requeuedJob.state).toBe('pending');
      expect(requeuedJob.transferKey).toBe(transferKeyV1);
      expect(requeuedJob.recovery.replacementsUsed).toBe(1);
      expect(requeuedJob.eligibilityGeneration).toBeGreaterThan(
        jobAfterClaimA.eligibilityGeneration,
      );

      // Runner B claims and reads the EXACT same saved immutable bundle.
      const claimVerifB = await mcpB.call('postbox_shared_verification_claim', {
        ...envelope('d4-vclaim-b'),
        runId,
        scopeId: 'scope',
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
        processInstanceId: 'checker-b',
        jobId: requeuedJob.jobId,
        expectedEligibilityGeneration: requeuedJob.eligibilityGeneration,
      });
      expect(claimVerifB.isError, JSON.stringify(claimVerifB.body)).toBe(false);
      const jobAfterClaimB = h.store.getSharedRun(tenant, runId)!.coordination!
        .verificationJobs![0]!;
      const genB = jobAfterClaimB.generations[jobAfterClaimB.generations.length - 1]!;
      const readBundleB = await mcpB.call('postbox_pool_verification_bundle_read', {
        scopeId: 'scope',
        runId,
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
        processInstanceId: 'checker-b',
        jobId: jobAfterClaimB.jobId,
        generation: genB.generation,
        leaseId: genB.leaseId,
        token: String(claimVerifB.body.token),
        transferKey: transferKeyV1,
      });
      expect(readBundleB.isError, JSON.stringify(readBundleB.body)).toBe(false);
      expect(readBundleB.body.bundleDigest).toBe(bundleDigestV1);
      expect(readBundleB.body.sourceDigest).toBe(h.repo.candidateV1.sourceDigest);

      // Isolate lease/generation fencing: send stale A generation/leaseId/token under A's RESUMED session.
      const staleARenew = await h.request(
        '/v1/shared/verification/renew',
        {
          ...envelope('d4-stale-a-renew'),
          runId,
          sessionId: sessionA.sessionId,
          sessionGeneration: sessionA.generation,
          processInstanceId: genA.processInstanceId,
          jobId: jobAfterClaimA.jobId,
          generation: genA.generation,
          leaseId: genA.leaseId,
          token: staleAToken,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        },
        h.tokens.hostA,
      );
      expect(staleARenew.status).toBe(409);
      expect(staleARenew.body.code).toBe('STALE_ASSIGNMENT');

      const staleAReport = await h.request(
        '/v1/shared/verification/report',
        makeSignedAtlasReport({
          keyPair: h.keys.hostA,
          job: jobAfterClaimA,
          generation: genA,
          sessionId: sessionA.sessionId,
          sessionGeneration: sessionA.generation,
          leaseToken: staleAToken,
          claimNonce: staleANonce,
          nowMs: h.clock.now().getTime(),
          requestId: 'd4-stale-a-late-pass',
          bundleDigest: bundleDigestV1,
          outcome: 'pass',
        }),
        h.tokens.hostA,
      );
      expect(staleAReport.status).toBe(409);
      expect(staleAReport.body.code).toBe('STALE_ASSIGNMENT');
      const afterStaleA = h.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!;
      expect(afterStaleA.generations[0]!.state).not.toBe('passed');
      expect(afterStaleA.latestGeneration).toBe(genB.generation);

      // Runner B completes verification pass for v1.
      const passWorkV1 = await mcpB.call(
        'postbox_shared_verification_report',
        makeSignedAtlasReport({
          keyPair: h.keys.hostB,
          job: jobAfterClaimB,
          generation: genB,
          sessionId: sessionB.sessionId,
          sessionGeneration: sessionB.generation,
          leaseToken: String(claimVerifB.body.token),
          claimNonce: String(claimVerifB.body.claimNonce),
          nowMs: h.clock.now().getTime(),
          requestId: 'd4-pass-work-v1',
          bundleDigest: bundleDigestV1,
          outcome: 'pass',
        }),
      );
      expect(passWorkV1.isError, JSON.stringify(passWorkV1.body)).toBe(false);

      // Zero replay of producer work: same single work assignment resumed; task not yet completed.
      expect(
        h.store
          .getSharedRun(tenant, runId)!
          .coordination!.assignments.filter((a) => a.kind === 'work'),
      ).toHaveLength(1);
      expect(h.store.getTask(tenant, taskId)!.state).not.toBe('completed');
      expect(h.store.getTask(tenant, taskId)!.attempt).toBe(0);
      expect(h.pullRequests).toHaveLength(0);

      const resumedV1 = await claimWork('d4-work-resume-v1', 0);
      expect(resumedV1.assignmentId).toBe(workA0.assignmentId);
      await completeWork('d4-v1', resumedV1, 0, h.repo.candidateV1, passWorkV1.body.acceptedResult);

      const claimReview = async (
        reqId: string,
        expectedAttempt: number,
        expectedSourceDigest: string,
      ) => {
        const inbox = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: `${reqId}-inbox`,
            scopeId: 'scope',
            sessionId: sessionB.sessionId,
            generation: sessionB.generation,
            role: 'reviewer',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.hostB,
        );
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const c = await h.request(
          '/v1/shared/claims',
          {
            ...envelope(reqId),
            runId,
            sessionId: sessionB.sessionId,
            generation: sessionB.generation,
            kind: 'review',
            taskId,
            expectedAttempt,
            expectedSourceDigest,
            processInstanceId: `${reqId}-proc`,
            invitationMessageId: inv.messageId,
          },
          h.tokens.hostB,
        );
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        return c.body as Record<string, unknown>;
      };

      const passPendingVerificationJob = async (stage: 'review' | 'qa', reqPrefix: string) => {
        const vinbox = await mcpB.call('postbox_shared_verification_inbox', {
          ...envelope(`${reqPrefix}-vinbox`),
          scopeId: 'scope',
          runId,
          sessionId: sessionB.sessionId,
          sessionGeneration: sessionB.generation,
        });
        const item = (vinbox.body.items as Array<Record<string, unknown>>).find(
          (i) => i.stage === stage,
        )!;
        const vclaim = await mcpB.call('postbox_shared_verification_claim', {
          ...envelope(`${reqPrefix}-vclaim`),
          runId,
          scopeId: 'scope',
          sessionId: sessionB.sessionId,
          sessionGeneration: sessionB.generation,
          processInstanceId: `${reqPrefix}-checker`,
          jobId: item.jobId,
          expectedEligibilityGeneration: item.eligibilityGeneration,
        });
        expect(vclaim.isError, JSON.stringify(vclaim.body)).toBe(false);
        const runNow = h.store.getSharedRun(tenant, runId)!;
        const job = runNow.coordination!.verificationJobs!.find((j) => j.jobId === item.jobId)!;
        const gen = job.generations[job.generations.length - 1]!;
        // Match established C7 fixture pattern: work-stage bundle uses the real MCP upload path,
        // while review/qa-stage verification bundles are seeded directly in the store.
        const tKey = job.transferKey ?? `transfer-${reqPrefix}`;
        job.transferKey = tKey;
        runNow.coordination!.verificationBundles ??= [];
        let bundle = runNow.coordination!.verificationBundles.find((b) => b.transferKey === tKey);
        if (!bundle) {
          bundle = {
            transferKey: tKey,
            bundleDigest: sha256(`atlas-bundle-${tKey}`),
            scopeId: 'scope',
            runId,
            stage,
            target: job.target,
            createdAt: h.clock.now().toISOString(),
          };
          runNow.coordination!.verificationBundles.push(bundle);
          h.store.putSharedRun(runNow);
        }
        const rep = await mcpB.call(
          'postbox_shared_verification_report',
          makeSignedAtlasReport({
            keyPair: h.keys.hostB,
            job,
            generation: gen,
            sessionId: sessionB.sessionId,
            sessionGeneration: sessionB.generation,
            leaseToken: String(vclaim.body.token),
            claimNonce: String(vclaim.body.claimNonce),
            nowMs: h.clock.now().getTime(),
            requestId: `${reqPrefix}-pass`,
            bundleDigest: bundle.bundleDigest,
            outcome: 'pass',
          }),
        );
        expect(rep.isError, JSON.stringify(rep.body)).toBe(false);
      };

      const reviewBody = (
        reqId: string,
        rev: Record<string, unknown>,
        attempt: number,
        candidate: CandidateArtifact,
        overrides: Record<string, unknown>,
      ) => ({
        ...envelope(reqId),
        runId,
        sessionId: sessionB.sessionId,
        generation: sessionB.generation,
        processInstanceId: rev.processInstanceId,
        assignmentId: rev.assignmentId,
        token: rev.token,
        taskId,
        attempt,
        sourceDigest: candidate.sourceDigest,
        evidenceDigest: sha256(reqId),
        ...overrides,
      });

      // Readiness alone MUST NOT satisfy verification evidence: SHIP blocked before review check runs.
      const rev0 = await claimReview('d4-rev-0', 0, h.repo.candidateV1.sourceDigest);
      const readinessOnlyShip = await h.request(
        '/v1/shared/reviews',
        reviewBody('d4-readiness-only-ship', rev0, 0, h.repo.candidateV1, {
          decision: 'SHIP',
          feedback: 'Must fail: readiness is not evidence',
        }),
        h.tokens.hostB,
      );
      expect(readinessOnlyShip.status).toBe(409);
      expect(readinessOnlyShip.body.code).toBe('DEPENDENCY_BLOCKED');

      // Block review verification -> execute check -> submit genuine NEEDS_WORK finding.
      expect(
        (
          await h.request(
            '/v1/shared/reviews',
            reviewBody('d4-rev-0-block', rev0, 0, h.repo.candidateV1, {
              decision: 'BLOCKED_VERIFICATION',
              feedback: 'Run atlas review check',
              unavailableCheckIds: [ATLAS_REVIEW_CHECK],
              findings: [],
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      await passPendingVerificationJob('review', 'd4-rev0');

      const findingFeedback = 'Atlas finding: missing boundary check in src/atlas-feature.txt';
      const rev0AfterCheck = await claimReview('d4-rev-0-nw', 0, h.repo.candidateV1.sourceDigest);
      const needsWork = await h.request(
        '/v1/shared/reviews',
        reviewBody('d4-needs-work', rev0AfterCheck, 0, h.repo.candidateV1, {
          decision: 'NEEDS_WORK',
          feedback: findingFeedback,
          findings: [
            {
              id: 'finding-atlas-1',
              severity: 'P1',
              filePath: 'src/atlas-feature.txt',
              line: 1,
              inDiff: true,
              title: 'Missing boundary check',
              detail: findingFeedback,
              class: 'standard',
              disposition: 'blocking',
              deleteOrSimplifyTarget: null,
            },
          ],
        }),
        h.tokens.hostB,
      );
      expect(needsWork.status, JSON.stringify(needsWork.body)).toBe(200);
      expect(h.store.getTask(tenant, taskId)!.attempt).toBe(1);
      expect(h.pullRequests).toHaveLength(0);

      // Producer fixes finding in candidate v2 (attempt 1), verifies work check v2, completes.
      const workA1 = await claimWork('d4-work-a1', 1);
      const { bundleDigest: bundleDigestV2 } = await uploadAndDefer(
        'd4-v2',
        workA1,
        1,
        h.repo.candidateV2,
      );
      const vinboxB2 = await mcpB.call('postbox_shared_verification_inbox', {
        ...envelope('d4-vinbox-b2'),
        scopeId: 'scope',
        runId,
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
      });
      const v2WorkItem = (vinboxB2.body.items as Array<Record<string, unknown>>).find(
        (i) => i.stage === 'work',
      )!;
      const v2WorkClaim = await mcpB.call('postbox_shared_verification_claim', {
        ...envelope('d4-vclaim-b2'),
        runId,
        scopeId: 'scope',
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
        processInstanceId: 'checker-b-v2',
        jobId: v2WorkItem.jobId,
        expectedEligibilityGeneration: v2WorkItem.eligibilityGeneration,
      });
      const v2Job = h.store
        .getSharedRun(tenant, runId)!
        .coordination!.verificationJobs!.find((j) => j.jobId === v2WorkItem.jobId)!;
      const v2Pass = await mcpB.call(
        'postbox_shared_verification_report',
        makeSignedAtlasReport({
          keyPair: h.keys.hostB,
          job: v2Job,
          generation: v2Job.generations[v2Job.generations.length - 1]!,
          sessionId: sessionB.sessionId,
          sessionGeneration: sessionB.generation,
          leaseToken: String(v2WorkClaim.body.token),
          claimNonce: String(v2WorkClaim.body.claimNonce),
          nowMs: h.clock.now().getTime(),
          requestId: 'd4-pass-work-v2',
          bundleDigest: bundleDigestV2,
          outcome: 'pass',
        }),
      );
      expect(v2Pass.isError, JSON.stringify(v2Pass.body)).toBe(false);
      await completeWork(
        'd4-v2',
        await claimWork('d4-work-resume-v2', 1),
        1,
        h.repo.candidateV2,
        v2Pass.body.acceptedResult,
      );

      // Fresh independent review on v2: verify review check -> emit SHIP; prior finding preserved.
      const rev1 = await claimReview('d4-rev-1', 1, h.repo.candidateV2.sourceDigest);
      expect(
        (
          await h.request(
            '/v1/shared/reviews',
            reviewBody('d4-rev-1-block', rev1, 1, h.repo.candidateV2, {
              decision: 'BLOCKED_VERIFICATION',
              feedback: 'Run atlas review check on v2',
              unavailableCheckIds: [ATLAS_REVIEW_CHECK],
              findings: [],
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      await passPendingVerificationJob('review', 'd4-rev1');
      const rev1ShipClaim = await claimReview('d4-rev-1-ship', 1, h.repo.candidateV2.sourceDigest);
      expect(
        (
          await h.request(
            '/v1/shared/reviews',
            reviewBody('d4-ship', rev1ShipClaim, 1, h.repo.candidateV2, {
              decision: 'SHIP',
              feedback: 'Independent SHIP after finding resolved and atlas review verified',
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);

      // Verify genuine NEEDS_WORK verdict AND structured finding survive alongside SHIP.
      const reviews = h.store.listReviewsForRun(runId);
      const preservedNeedsWork = reviews.find((r) => r.decision === 'NEEDS_WORK');
      expect(preservedNeedsWork?.feedback).toBe(findingFeedback);
      expect(preservedNeedsWork?.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'finding-atlas-1',
            severity: 'P1',
            filePath: 'src/atlas-feature.txt',
            line: 1,
            disposition: 'blocking',
          }),
        ]),
      );
      expect(reviews.some((r) => r.decision === 'SHIP' && r.attempt === 1)).toBe(true);

      // Advance to mandatory QA on exact integrated commit/tree v2.
      h.integrationRef.headSha = h.repo.candidateV2.commitSha;
      h.integrationRef.treeSha = h.repo.candidateV2.treeSha;
      h.store.upsertTaskAttemptGit({
        tenantId: tenant,
        crewRunId: runId,
        taskId,
        attempt: 1,
        baseSha: h.repo.baseSha,
        reviewedSha: h.repo.candidateV2.commitSha,
        integratedSha: h.repo.candidateV2.commitSha,
        rescueRef: null,
        updatedAt: h.clock.now().toISOString(),
      });
      h.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha: h.repo.baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: h.repo.candidateV2.commitSha,
        updatedAt: h.clock.now().toISOString(),
      });
      expect(
        (
          await h.request(
            '/v1/shared/reconcile',
            { ...envelope('d4-rec-to-qa'), runId },
            h.tokens.operator,
          )
        ).status,
      ).toBe(200);
      expect(h.pullRequests).toHaveLength(0);
      expect(h.upsertPullRequest).not.toHaveBeenCalled();

      const claimQa = async (reqId: string, expectedAttempt: number) => {
        const inbox = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: `${reqId}-inbox`,
            scopeId: 'scope',
            sessionId: sessionB.sessionId,
            generation: sessionB.generation,
            role: 'qa',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.hostB,
        );
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const c = await h.request(
          '/v1/shared/claims',
          {
            ...envelope(reqId),
            runId,
            sessionId: sessionB.sessionId,
            generation: sessionB.generation,
            kind: 'qa',
            expectedAttempt,
            expectedIntegrationSha: h.repo.candidateV2.commitSha,
            processInstanceId: `${reqId}-proc`,
            invitationMessageId: inv.messageId,
          },
          h.tokens.hostB,
        );
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        return c.body as Record<string, unknown>;
      };

      const qaVerdict = (
        reqId: string,
        qa: Record<string, unknown>,
        attempt: number,
        overrides: Record<string, unknown>,
      ) => ({
        ...envelope(reqId),
        runId,
        sessionId: sessionB.sessionId,
        generation: sessionB.generation,
        processInstanceId: qa.processInstanceId,
        assignmentId: qa.assignmentId,
        token: qa.token,
        attempt,
        reviewedIntegrationSha: h.repo.candidateV2.commitSha,
        headSha: h.repo.candidateV2.commitSha,
        observedTreeSha: h.repo.candidateV2.treeSha,
        worktreeDirty: false,
        criteriaChecks: [],
        commandEvidence: [],
        findings: [],
        ...overrides,
      });

      const qa0 = await claimQa('d4-qa-0', 0);
      expect(
        (
          await h.request(
            '/v1/shared/qa/verdicts',
            qaVerdict('d4-qa-block-0', qa0, 0, {
              verdict: 'QA_BLOCKED_VERIFICATION',
              unavailableCheckIds: [ATLAS_QA_CHECK],
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      await passPendingVerificationJob('qa', 'd4-qa0');
      // QA check pass alone without QA_PASS verdict MUST still block PR.
      expect(h.pullRequests).toHaveLength(0);

      // Negative control 1: mismatched treeSha returns 409, fences lease, and bumps qaAttempt to 1.
      const qaNegTree = await claimQa('d4-qa-neg-tree', 0);
      const badTree = await h.request(
        '/v1/shared/qa/verdicts',
        qaVerdict('d4-qa-bad-tree', qaNegTree, 0, {
          observedTreeSha: h.repo.candidateV1.treeSha,
          verdict: 'QA_PASS',
          criteriaChecks: [
            { criterion: 'Boundary fix', passed: true, evidence: 'mismatched tree' },
          ],
          commandEvidence: [{ command: ATLAS_QA_CHECK, exitCode: 0, evidence: 'ok' }],
        }),
        h.tokens.hostB,
      );
      expect(badTree.status).toBe(409);
      expect(h.store.getSharedRun(tenant, runId)!.qaAttempt).toBe(1);

      // Negative control 2: mismatched commitSha returns 409 without releasing attempt-1 lease.
      const qaAttempt1 = await claimQa('d4-qa-attempt-1', 1);
      const badCommit = await h.request(
        '/v1/shared/qa/verdicts',
        qaVerdict('d4-qa-bad-commit', qaAttempt1, 1, {
          reviewedIntegrationSha: h.repo.candidateV1.commitSha,
          headSha: h.repo.candidateV1.commitSha,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Boundary fix', passed: true, evidence: 'mismatched sha' }],
          commandEvidence: [{ command: ATLAS_QA_CHECK, exitCode: 0, evidence: 'ok' }],
        }),
        h.tokens.hostB,
      );
      expect(badCommit.status).toBe(409);
      expect(h.pullRequests).toHaveLength(0);

      // Pass fresh QA verification check bound to attempt 1, then submit valid QA_PASS -> ONE PR.
      expect(
        (
          await h.request(
            '/v1/shared/qa/verdicts',
            qaVerdict('d4-qa-block-1', qaAttempt1, 1, {
              verdict: 'QA_BLOCKED_VERIFICATION',
              unavailableCheckIds: [ATLAS_QA_CHECK],
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      await passPendingVerificationJob('qa', 'd4-qa1');
      const qaFinal = await claimQa('d4-qa-final', 1);
      const qaPassPayload = qaVerdict('d4-qa-pass', qaFinal, 1, {
        verdict: 'QA_PASS',
        criteriaChecks: [
          { criterion: 'Boundary fix verified', passed: true, evidence: 'atlas ok' },
        ],
        commandEvidence: [{ command: ATLAS_QA_CHECK, exitCode: 0, evidence: 'ok' }],
      });
      const qaPass = await h.request('/v1/shared/qa/verdicts', qaPassPayload, h.tokens.hostB);
      expect(qaPass.status, JSON.stringify(qaPass.body)).toBe(200);
      expect(h.pullRequests).toHaveLength(1);
      expect(h.pullRequests[0]?.headSha).toBe(h.repo.candidateV2.commitSha);
      expect(h.upsertPullRequest).toHaveBeenCalledTimes(1);

      // Idempotent replay keeps exactly one PR.
      expect(
        (await h.request('/v1/shared/qa/verdicts', qaPassPayload, h.tokens.hostB)).status,
      ).toBe(200);
      expect(h.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(h.pullRequests).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
});
