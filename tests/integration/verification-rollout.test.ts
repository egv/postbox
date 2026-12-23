import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
import { PostboxError } from '../../src/domain/errors';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedConfiguration,
  type SharedCredential,
  type SharedVerificationGrant,
} from '../../src/domain/shared';
import { evaluateVerificationReadinessEligibility } from '../../src/domain/verification-eligibility';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { createSharedBridge } from '../../src/mcp/shared-bridge';
import { buildServices } from '../../src/services/container';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { ProjectConfigService } from '../../src/services/project-config';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { SHARED_REPO_PATHS_ENV } from '../../src/services/shared';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../helpers';
import { envelope, scopeInput, tenant } from '../helpers/shared-026';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const REPOSITORY_ID = '61';
const INSTALLATION_ID = '21';
const ARTIFACT_ORIGIN = 'https://artifacts.rollout.invalid';
const SANDBOX_ID = 'rollout-synthetic-sandbox-v1';

const ROLLOUT_CAP = 'rollout-runtime';
const ROLLOUT_WORK_CHECK = 'synth.rollout.work';
const ROLLOUT_REVIEW_CHECK = 'synth.rollout.review';
const ROLLOUT_QA_CHECK = 'synth.rollout.qa';
const ROLLOUT_PROBE_REF = 'probe.rollout.v1';
const ROLLOUT_EXEC_REF = 'exec.rollout.v1';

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
      GIT_AUTHOR_NAME: 'Rollout Synthetic',
      GIT_AUTHOR_EMAIL: 'rollout@example.invalid',
      GIT_COMMITTER_NAME: 'Rollout Synthetic',
      GIT_COMMITTER_EMAIL: 'rollout@example.invalid',
    },
  }).trim();
}

function writeFileRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeKeyPair(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function makeRolloutManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { family: 'rollout-synthetic', checkId, mode: 'strict' };
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: [ROLLOUT_CAP],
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
    expectedEvidence: [{ kind: 'rollout_report', requiredDigests: ['log'] }],
    probeRef: ROLLOUT_PROBE_REF,
    executorRef: ROLLOUT_EXEC_REF,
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
    probeDigest: sha256(`rollout-ready-${manifest.checkId}-${nowMs}`),
  };
}

function makeRolloutPolicy(manifests: {
  work: ApprovedProfileManifest;
  review: ApprovedProfileManifest;
  qa: ApprovedProfileManifest;
}) {
  return {
    policyVersion: 'rollout-v1',
    checks: {
      [ROLLOUT_WORK_CHECK]: {
        profileVersion: manifests.work.profileVersion,
        profileDigest: manifests.work.profileDigest,
        inputsDigest: manifests.work.inputsDigest,
      },
      [ROLLOUT_REVIEW_CHECK]: {
        profileVersion: manifests.review.profileVersion,
        profileDigest: manifests.review.profileDigest,
        inputsDigest: manifests.review.inputsDigest,
      },
      [ROLLOUT_QA_CHECK]: {
        profileVersion: manifests.qa.profileVersion,
        profileDigest: manifests.qa.profileDigest,
        inputsDigest: manifests.qa.inputsDigest,
      },
    },
    rules: [
      {
        id: 'rollout-work-rule',
        match: { labels: ['rollout'], roles: ['dev' as const] },
        requireChecks: [ROLLOUT_WORK_CHECK],
      },
      {
        id: 'rollout-review-rule',
        match: { labels: ['rollout'], roles: ['reviewer' as const] },
        requireChecks: [ROLLOUT_REVIEW_CHECK],
      },
      {
        id: 'rollout-qa-rule',
        match: { labels: ['rollout'], roles: ['qa' as const] },
        requireChecks: [ROLLOUT_QA_CHECK],
      },
    ],
  };
}

interface CandidateArtifact {
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  files: Array<{ path: string; bytes: string; mode: 'file' }>;
  deletions: string[];
}

async function createRolloutGitRepo() {
  const root = makeTempDir('postbox-d5-rollout-');
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const artifactDir = join(root, 'artifacts');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  writeFileRel(workDir, 'README.md', '# rollout synthetic repo\n');
  writeFileRel(workDir, 'src/rollout.txt', 'base\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'base rollout commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const baseSha = git(workDir, ['rev-parse', 'HEAD']);

  git(workDir, ['checkout', '-B', `rollout-c1-${randomBytes(3).toString('hex')}`, baseSha]);
  writeFileRel(workDir, 'src/rollout.txt', 'candidate-1\n');
  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'candidate 1']);
  const commitSha = git(workDir, ['rev-parse', 'HEAD']);
  const treeSha = await resolveCommittedTreeSha(workDir, commitSha);
  const sourceDigest = await computeCommittedSourceDigest(
    workDir,
    REPOSITORY_ID,
    baseSha,
    commitSha,
  );
  const bytes = readFileSync(join(workDir, 'src/rollout.txt')).toString('base64');
  const candidate: CandidateArtifact = {
    commitSha,
    treeSha,
    sourceDigest,
    files: [{ path: 'src/rollout.txt', bytes, mode: 'file' }],
    deletions: [],
  };

  return { root, bareDir, workDir, artifactDir, baseSha, candidate };
}

async function openRolloutHarness(
  kind: 'memory' | 'sqlite',
  operatorScopeIds: string[] = ['scope'],
) {
  const repo = await createRolloutGitRepo();
  const manifests = {
    work: makeRolloutManifest(ROLLOUT_WORK_CHECK),
    review: makeRolloutManifest(ROLLOUT_REVIEW_CHECK),
    qa: makeRolloutManifest(ROLLOUT_QA_CHECK),
  };
  const allDigests = [
    manifests.work.profileDigest,
    manifests.review.profileDigest,
    manifests.qa.profileDigest,
  ];
  const allCheckIds = [ROLLOUT_WORK_CHECK, ROLLOUT_REVIEW_CHECK, ROLLOUT_QA_CHECK];
  const clock = new FakeClock(new Date('2026-12-22T15:00:00.000Z'));
  const tokens = {
    operator: 'rollout-op-token',
    hostA: 'rollout-host-a-token',
    hostB: 'rollout-host-b-token',
  };
  const keys = {
    hostA: makeKeyPair('rollout-key-host-a'),
    hostB: makeKeyPair('rollout-key-host-b'),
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
    capabilities: ['typescript', ROLLOUT_CAP],
    maxConcurrent: 4,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const credentials: SharedCredential[] = [
    {
      ...baseCred,
      id: 'cred-op',
      scopeIds: operatorScopeIds,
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
      id: '9101',
      number: 91,
      title: 'Synthetic rollout D5 issue',
      body: 'Exercise scope disable/drain and rollout safety gates',
      labels: ['crew', 'rollout'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    },
    {
      id: '9102',
      number: 92,
      title: 'Synthetic rollout D5 blocked admission issue',
      body: 'Must be refused while scope is disabled',
      labels: ['crew', 'rollout'],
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
      const pr = {
        number: pullRequests.length + 1,
        url: `https://github.example.invalid/owner/repo/pull/${pullRequests.length + 1}`,
        state: 'open' as const,
        headSha: input.headSha ?? repo.baseSha,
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
      const issue = issues.find((entry) => entry.number === num);
      if (!issue) throw new Error(`unexpected issue ${num}`);
      return issue;
    },
    listIssues: async () => issues,
    parent: async () => undefined,
    relation: async () => undefined,
    createIssue: async (_scope: unknown, title: string, body: string) => {
      const created: GitHubIssue = {
        id: String(9200 + issues.length),
        number: 92 + issues.length,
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
      const found = comments.find((entry) => entry.id === id);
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
      const created: GitHubComment = {
        id: id ?? String(600 + comments.length),
        body,
        appCreator: true,
      };
      comments.push(created);
      return { ...created };
    },
    getIssueDetails: async (_scope: unknown, num: number) => ({
      ...(issues.find((entry) => entry.number === num) ?? issues[0]!),
      authorLogin: 'author-rollout',
      assigneeLogins: [],
    }),
    listIssueCommentsDetailed: async () => [],
    syncIssueLabels: async () => undefined,
    getIntegrationRevision: async () => ({
      headSha: repo.baseSha,
      treeSha: '',
    }),
    listPullRequests: async () => pullRequests,
    upsertPullRequest,
  };

  const sharedConfig: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'd5-k1',
    replayKey: Buffer.alloc(32, 0x62),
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
          manifestDigest: sha256('rollout-design-manifest'),
          decision: 'SHIP',
          proofEvidenceDigest: sha256('rollout-design-proof'),
          validatedByOperatorId: 'user-op',
        },
      },
    ],
  };

  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared: sharedConfig,
  };
  const dbPath = kind === 'sqlite' ? join(repo.root, 'd5-rollout.sqlite') : undefined;
  const store = dbPath ? new SqliteStore(dbPath) : new MemoryStore();
  const services = buildServices(
    config,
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
  const openBridges: Array<() => Promise<void>> = [];

  return {
    config,
    repo,
    manifests,
    clock,
    tokens,
    credentials,
    pullRequests,
    upsertPullRequest,
    wsA,
    wsB,
    makeGrant,
    store,
    services,
    poolInvites,
    async request(method: 'GET' | 'POST', path: string, token: string, body?: unknown) {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async mcpClient(token: string, hostId: string) {
      const credFile = join(repo.root, `cred-${randomBytes(4).toString('hex')}`);
      writeFileSync(credFile, token, { mode: 0o600 });
      const bridge = createSharedBridge({
        coordinatorUrl: baseUrl,
        credentialFile: credFile,
        scopeId: 'scope',
        hostId,
        agentId: `agent-${hostId}`,
        capabilities: ['typescript', ROLLOUT_CAP],
        maxConcurrent: 4,
        artifactOrigins: [ARTIFACT_ORIGIN],
        workspaces: [
          { id: 'ws-a1', root: repo.workDir, repositoryId: REPOSITORY_ID, isolation: 'isolated' },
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
      const client = new Client({ name: 'd5-rollout-mcp', version: '1.0.0' }, { capabilities: {} });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await bridge.connect(st);
      await client.connect(ct);
      openBridges.push(async () => {
        await client.close();
        await bridge.close();
      });
      return {
        async call(name: string, args: Record<string, unknown>) {
          const result = await client.callTool({ name, arguments: args });
          const content = result.content as Array<{ type: string; text: string }>;
          return {
            isError: Boolean(result.isError),
            body: JSON.parse(content[0]!.text) as Record<string, unknown>,
          };
        },
      };
    },
    async close() {
      while (openBridges.length > 0) await openBridges.pop()!();
      await services.shared?.webhooks.stop();
      await app.close();
      if (store instanceof SqliteStore) store.close();
    },
  };
}

describe('D5 sensitivity control', () => {
  it('rejects a draining session in evaluateVerificationReadinessEligibility', () => {
    const nowMs = Date.parse('2026-12-22T15:00:00.000Z');
    const manifest = makeRolloutManifest(ROLLOUT_WORK_CHECK);
    const readinessResult = evaluateVerificationReadinessEligibility({
      scopeId: 'scope',
      stage: 'work',
      policy: {
        ...makeRolloutPolicy({
          work: manifest,
          review: makeRolloutManifest(ROLLOUT_REVIEW_CHECK),
          qa: makeRolloutManifest(ROLLOUT_QA_CHECK),
        }),
        policyDigest: sha256('rollout-v1-sensitivity'),
        stageChecks: {
          work: [ROLLOUT_WORK_CHECK],
          review: [ROLLOUT_REVIEW_CHECK],
          qa: [ROLLOUT_QA_CHECK],
        },
      },
      requiredChecks: [ROLLOUT_WORK_CHECK],
      session: {
        sessionId: 'sess-drain',
        scopeId: 'scope',
        generation: 1,
        status: 'active',
        expiresAt: '2026-12-22T16:00:00.000Z',
        activity: 'draining',
        capabilities: [ROLLOUT_CAP],
        readiness: [makeReadinessOffer(manifest, nowMs)],
      },
      grantCapabilities: [ROLLOUT_CAP],
      credentialCapabilities: [ROLLOUT_CAP],
      nowMs,
      requireNotDraining: true,
      requireAuthorityLists: true,
    });
    expect(readinessResult.eligible).toBe(false);
    expect(readinessResult.status).toBe('waiting_unavailable');
  });
});

describe.each(['memory', 'sqlite'] as const)('D5 verification rollout safety (%s)', (kind) => {
  it('gracefully drains runners (preserving inflight renewal), hard-disables scope (preserving exact pins, pending work, evidence, and active state), keeps A5 disabled, and refuses revoked authority', async () => {
    const h = await openRolloutHarness(kind);
    try {
      const nowMs = h.clock.now().getTime();
      const policy = makeRolloutPolicy(h.manifests);
      const baseScopeBody = {
        ...scopeInput('d5-scope'),
        installationId: INSTALLATION_ID,
        repositoryId: REPOSITORY_ID,
        allowedPoolIds: ['pool-a', 'pool-b'],
        plannerPoolIds: ['pool-a'],
        eligibleLabel: 'crew',
        qaStage: 'required' as const,
        reviewIndependence: 'distinct_user' as const,
        maxConcurrent: 4,
        verificationPolicy: policy,
      };
      const putScope = await h.request(
        'POST',
        '/v1/shared/scopes/put',
        h.tokens.operator,
        baseScopeBody,
      );
      expect(putScope.status, JSON.stringify(putScope.body)).toBe(200);
      const scopeRev1 = Number(putScope.body.revision);

      // Verify .postbox/crew.yaml config seam enforces canonical containment and rejects symlinks.
      const cfgSvc = new ProjectConfigService(h.config, [h.repo.root], true);
      cfgSvc.write(h.repo.workDir, { maxParallelWorkers: 2 });
      expect(cfgSvc.read(h.repo.workDir).maxParallelWorkers).toBe(2);
      const symlinkRepo = makeTempDir('postbox-d5-sym-');
      mkdirSync(join(symlinkRepo, '.postbox'), { recursive: true });
      const outside = join(h.repo.root, 'outside.yaml');
      writeFileSync(outside, 'maxParallelWorkers: 9\n', 'utf8');
      symlinkSync(outside, join(symlinkRepo, '.postbox', 'crew.yaml'));
      const symSvc = new ProjectConfigService(h.config, [symlinkRepo], true);
      expect(() => symSvc.read(symlinkRepo)).toThrow(PostboxError);

      for (const [reqId, poolId, token, workspaces, roles, upload] of [
        [
          'd5-grant-a',
          'pool-a',
          h.tokens.hostA,
          h.wsA,
          ['planner', 'worker', 'reviewer', 'qa'],
          true,
        ],
        ['d5-grant-b', 'pool-b', h.tokens.hostB, h.wsB, ['worker', 'reviewer', 'qa'], false],
      ] as const) {
        const g = await h.request('POST', '/v1/shared/grants/put', token, {
          ...envelope(reqId),
          scopeId: 'scope',
          poolId,
          expectedRevision: 0,
          roles,
          capabilities: ['typescript', ROLLOUT_CAP],
          workspaces,
          maxConcurrent: 4,
          enabled: true,
          verificationGrant: h.makeGrant(upload),
        });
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
        const res = await h.request('POST', '/v1/shared/hosts/register', token, {
          ...envelope(reqId),
          scopeId: 'scope',
          hostId,
          agentId: `agent-${hostId}`,
          bootId,
          runnerType: 'cli',
          provider: 'fake',
          roles,
          capabilities: ['typescript', ROLLOUT_CAP],
          workspaceIds,
          maxConcurrent: 4,
          protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
          readiness,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body as { sessionId: string; generation: number };
      };

      const sessionA = await registerHost(
        'd5-reg-a',
        'host-a',
        'rollout-boot-a',
        ['planner', 'worker', 'reviewer', 'qa'],
        ['ws-a1', 'ws-a2'],
        [makeReadinessOffer(h.manifests.work, nowMs)],
        h.tokens.hostA,
      );
      const sessionB = await registerHost(
        'd5-reg-b',
        'host-b',
        'rollout-boot-b',
        ['worker', 'reviewer', 'qa'],
        ['ws-b1', 'ws-b2'],
        [makeReadinessOffer(h.manifests.work, nowMs)],
        h.tokens.hostB,
      );

      // Admit run & submit plan with active task, queued task, and A5 evidence_only task.
      const admit = await h.request('POST', '/v1/shared/admissions', h.tokens.operator, {
        ...envelope('d5-admit'),
        scopeId: 'scope',
        parentIssueId: '9101',
        parentIssueNumber: 91,
      });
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

      const planInbox = await h.request('POST', '/v1/shared/inbox', h.tokens.hostA, {
        contractVersion: '1.0',
        correlationId: 'd5-plan-inbox',
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        role: 'planner',
        limit: 20,
        waitMs: 0,
      });
      const planInvite = (planInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
      const planClaim = await h.request('POST', '/v1/shared/claims', h.tokens.hostA, {
        ...envelope('d5-plan-claim'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        kind: 'planning',
        processInstanceId: 'planner-a',
        invitationMessageId: planInvite.messageId,
        expectedPlanningAttempt: planInvite.planningAttempt,
        designReviewReceiptId: 'design',
      });
      expect(planClaim.status, JSON.stringify(planClaim.body)).toBe(200);

      const statusRes = await h.request('POST', '/v1/shared/status', h.tokens.operator, {
        contractVersion: '1.0',
        correlationId: 'd5-status',
        runId,
      });
      expect(statusRes.status, JSON.stringify(statusRes.body)).toBe(200);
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
        expectedRevision: statusRes.body.revision,
        designManifestDigest: design.manifestDigest,
        designReviewReceiptId: design.receiptId,
        expectedDesignRegistryRevision: design.registryRevision,
      };
      const implTask = {
        key: 'rollout-impl',
        title: 'Primary rollout verification task',
        description: 'Primary rollout verification task',
        dependsOn: [],
        substantial: false,
        integration: false,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      };
      const queuedTask = {
        key: 'rollout-queued',
        title: 'Queued task for inflight lease renewal across drain',
        description: 'Queued task to verify new claims stop on drain/disable',
        dependsOn: [],
        substantial: false,
        integration: false,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      };
      // A5 evidence_only plan MUST be rejected by pinned scope policy.
      const a5Plan = await h.request('POST', '/v1/shared/plans', h.tokens.hostA, {
        ...basePlanBody,
        ...envelope('d5-plan-a5-denied'),
        tasks: [
          {
            ...implTask,
            deliveryMode: 'evidence_only',
            evidenceOnlyDeclaration: {
              category: 'measurement',
              policyVersion: 'a5-v1',
              policyDigest: sha256('rollout-a5-policy'),
              requiredChecks: [ROLLOUT_WORK_CHECK],
            },
          },
        ],
      });
      expect(a5Plan.status).toBe(403);
      expect(a5Plan.body.code).toBe('FORBIDDEN');
      expect(a5Plan.body.message).toBe(
        'evidence-only delivery is not enabled by pinned scope policy',
      );
      const planRes = await h.request('POST', '/v1/shared/plans', h.tokens.hostA, {
        ...basePlanBody,
        ...envelope('d5-plan-submit'),
        tasks: [
          implTask,
          queuedTask,
          {
            ...implTask,
            key: 'rollout-integrate',
            title: 'Terminal integration task',
            description: 'Unique terminal integration task',
            dependsOn: ['rollout-impl', 'rollout-queued'],
            integration: true,
          },
        ],
      });
      expect(planRes.status, JSON.stringify(planRes.body)).toBe(200);
      const plannedTasks = planRes.body.tasks as Array<Record<string, unknown>>;
      const taskIdPrimary = String(plannedTasks.find((t) => t.key === 'rollout-impl')!.taskId);
      const taskIdQueued = String(plannedTasks.find((t) => t.key === 'rollout-queued')!.taskId);
      const pinnedPolicyBefore = structuredClone(
        h.store.getSharedRun(tenant, runId)?.effectiveVerificationPolicy,
      );
      expect(pinnedPolicyBefore?.policyVersion).toBe('rollout-v1');

      // Claim primary task on host-a, save immutable candidate bundle, and enqueue pending verification job.
      const workerInboxA = await h.request('POST', '/v1/shared/inbox', h.tokens.hostA, {
        contractVersion: '1.0',
        correlationId: 'd5-winbox-a',
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        role: 'worker',
        limit: 20,
        waitMs: 0,
      });
      const deliveriesA = workerInboxA.body.deliveries as Array<Record<string, unknown>>;
      const implInvite = deliveriesA.find((d) => d.taskId === taskIdPrimary)!;
      const queuedInvite = deliveriesA.find((d) => d.taskId === taskIdQueued)!;
      expect(implInvite).toBeDefined();
      expect(queuedInvite).toBeDefined();

      const workClaim = await h.request('POST', '/v1/shared/claims', h.tokens.hostA, {
        ...envelope('d5-work-claim-a'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        kind: 'work',
        taskId: taskIdPrimary,
        expectedAttempt: 0,
        processInstanceId: 'worker-a',
        invitationMessageId: implInvite.messageId,
        expectedEligibilityGeneration: implInvite.eligibilityGeneration,
      });
      expect(workClaim.status, JSON.stringify(workClaim.body)).toBe(200);

      // Keep a second active task lease across drain (renewed while drained),
      // while saving immutable candidate work & pending verification job on primary.
      const mcpA = await h.mcpClient(h.tokens.hostA, 'host-a');
      const mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');
      const upload = await mcpA.call('postbox_pool_verification_bundle_upload', {
        scopeId: 'scope',
        runId,
        taskId: taskIdPrimary,
        attempt: 0,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        assignmentId: workClaim.body.assignmentId,
        token: workClaim.body.token,
        processInstanceId: 'worker-a',
        baseSha: h.repo.baseSha,
        commitSha: h.repo.candidate.commitSha,
        treeSha: h.repo.candidate.treeSha,
        sourceDigest: h.repo.candidate.sourceDigest,
        files: h.repo.candidate.files,
        deletions: h.repo.candidate.deletions,
      });
      expect(upload.isError, JSON.stringify(upload.body)).toBe(false);
      const bundleDigest = String(upload.body.bundleDigest);
      const transferKey = String(upload.body.transferKey);

      // Defer primary task into a pending verification job (preserving immutable bundle).
      const defer = await h.request('POST', '/v1/shared/outcomes', h.tokens.hostA, {
        ...envelope('d5-defer'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        processInstanceId: 'worker-a',
        assignmentId: workClaim.body.assignmentId,
        token: workClaim.body.token,
        taskId: taskIdPrimary,
        attempt: 0,
        outcome: 'deferred_verification',
        evidenceDigest: bundleDigest,
        baseSha: h.repo.baseSha,
        commitSha: h.repo.candidate.commitSha,
        treeSha: h.repo.candidate.treeSha,
        sourceDigest: h.repo.candidate.sourceDigest,
        transferKey,
        unavailableCheckIds: [ROLLOUT_WORK_CHECK],
      });
      expect(defer.status, JSON.stringify(defer.body)).toBe(200);

      // Claim queued task on host-a BEFORE drain so host-a holds a legitimate inflight lease.
      const inflightClaim = await h.request('POST', '/v1/shared/claims', h.tokens.hostA, {
        ...envelope('d5-inflight-claim-a'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        kind: 'work',
        taskId: taskIdQueued,
        expectedAttempt: 0,
        processInstanceId: 'worker-a-inflight',
        invitationMessageId: queuedInvite.messageId,
        expectedEligibilityGeneration: queuedInvite.eligibilityGeneration,
      });
      expect(inflightClaim.status, JSON.stringify(inflightClaim.body)).toBe(200);

      const pendingJobBefore = h.store.getSharedRun(tenant, runId)!.coordination!
        .verificationJobs![0]!;
      expect(pendingJobBefore.state).toBe('pending');
      expect(pendingJobBefore.inputDigest).toBeDefined();

      // ------------------------------------------------------------------
      // 1) Runner Drain: stops NEW claims, preserves inflight lease renewal
      // ------------------------------------------------------------------
      const drainRes = await h.request('POST', '/v1/factory/runners/drain', h.tokens.operator, {
        correlationId: 'd5-drain-a',
        nodeId: sessionA.sessionId,
        draining: true,
      });
      expect(drainRes.status, JSON.stringify(drainRes.body)).toBe(200);
      expect(drainRes.body).toMatchObject({
        nodeId: sessionA.sessionId,
        state: 'draining',
        draining: true,
      });
      // New verification claim on drained host-a is refused.
      const vclaimDrained = await mcpA.call('postbox_shared_verification_claim', {
        ...envelope('d5-vclaim-drained'),
        runId,
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        sessionGeneration: sessionA.generation,
        processInstanceId: 'checker-a-drained',
        jobId: pendingJobBefore.jobId,
        expectedEligibilityGeneration: pendingJobBefore.eligibilityGeneration,
      });
      expect(vclaimDrained.isError).toBe(true);
      expect(vclaimDrained.body.code).toBe('DEPENDENCY_BLOCKED');

      // New work deliveries are withheld from drained host-a's inbox.
      const drainedInbox = await h.request('POST', '/v1/shared/inbox', h.tokens.hostA, {
        contractVersion: '1.0',
        correlationId: 'd5-drained-inbox',
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        role: 'worker',
        limit: 20,
        waitMs: 0,
      });
      expect(
        (drainedInbox.body.deliveries as Array<Record<string, unknown>>).filter(
          (d) => d.kind === 'work_available',
        ),
      ).toEqual([]);

      // Legitimate inflight lease renewal on drained host-a SUCCEEDS.
      h.clock.advanceMs(5_000);
      const renewWhileDrained = await h.request('POST', '/v1/shared/leases/renew', h.tokens.hostA, {
        ...envelope('d5-renew-drained'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        processInstanceId: 'worker-a-inflight',
        assignmentId: inflightClaim.body.assignmentId,
        kind: 'work',
        taskId: taskIdQueued,
        attempt: 0,
        processState: 'running',
        token: inflightClaim.body.token,
        expectedLeaseRevision: inflightClaim.body.leaseRevision,
        renewSequence: Number(inflightClaim.body.leaseRevision) + 1,
        progressSequence: 0,
      });
      expect(renewWhileDrained.status, JSON.stringify(renewWhileDrained.body)).toBe(200);

      // Undrain restores host-a cleanly.
      const undrainRes = await h.request('POST', '/v1/factory/runners/drain', h.tokens.operator, {
        correlationId: 'd5-undrain-a',
        nodeId: sessionA.sessionId,
        draining: false,
      });
      expect(undrainRes.status, JSON.stringify(undrainRes.body)).toBe(200);
      expect(undrainRes.body).toMatchObject({ state: 'online', draining: false });

      // Negative control: readiness alone on host-b NEVER approves verification or triggers PR.
      const vInboxB = await mcpB.call('postbox_shared_verification_inbox', {
        ...envelope('d5-vinbox-b-ready-only'),
        scopeId: 'scope',
        runId,
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
      });
      expect((vInboxB.body.items as Array<Record<string, unknown>>).length).toBeGreaterThan(0);
      expect(h.store.getSharedRun(tenant, runId)!.coordination!.verificationJobs![0]!.state).toBe(
        'pending',
      );
      expect(h.upsertPullRequest).toHaveBeenCalledTimes(0);

      // ------------------------------------------------------------------
      // 2) Scope disable via scope_put({ enabled: false }) preserves policy
      // ------------------------------------------------------------------
      const scopeBeforeDisable = structuredClone(h.store.getSharedScope(tenant, 'scope')!);
      const disableViaPut = await h.request('POST', '/v1/shared/scopes/put', h.tokens.operator, {
        ...baseScopeBody,
        requestId: 'd5-scope-disable-put',
        expectedRevision: scopeRev1,
        enabled: false,
      });
      expect(disableViaPut.status, JSON.stringify(disableViaPut.body)).toBe(200);
      const scopeAfterPutDisable = h.store.getSharedScope(tenant, 'scope')!;
      expect(scopeAfterPutDisable.enabled).toBe(false);
      expect(scopeAfterPutDisable.verificationPolicy).toEqual(
        scopeBeforeDisable.verificationPolicy,
      );
      expect(scopeAfterPutDisable.reviewIndependence).toBe('distinct_user');
      expect(scopeAfterPutDisable.evidenceOnlyPolicy).toBeUndefined();

      // New admission, new verification claim, and new task claim are all refused.
      const blockedAdmit = await h.request('POST', '/v1/shared/admissions', h.tokens.operator, {
        ...envelope('d5-admit-disabled'),
        scopeId: 'scope',
        parentIssueId: '9102',
        parentIssueNumber: 92,
      });
      expect(blockedAdmit.status).toBe(403);
      expect(String(blockedAdmit.body.message)).toMatch(/scope is disabled/i);

      const blockedVclaim = await mcpB.call('postbox_shared_verification_claim', {
        ...envelope('d5-vclaim-disabled'),
        runId,
        scopeId: 'scope',
        sessionId: sessionB.sessionId,
        sessionGeneration: sessionB.generation,
        processInstanceId: 'checker-b-disabled',
        jobId: pendingJobBefore.jobId,
        expectedEligibilityGeneration: pendingJobBefore.eligibilityGeneration,
      });
      expect(blockedVclaim.isError).toBe(true);
      expect(blockedVclaim.body.code).toBe('FORBIDDEN');
      expect(String(blockedVclaim.body.message)).toMatch(/scope is disabled/i);

      // Inflight lease renewal is also refused while scope is disabled (this.scope() gate),
      // while the stored lease record, pending job, saved bundle, and pinned run policy stay intact.
      const blockedRenew = await h.request('POST', '/v1/shared/leases/renew', h.tokens.hostA, {
        ...envelope('d5-renew-disabled'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        processInstanceId: 'worker-a-inflight',
        assignmentId: inflightClaim.body.assignmentId,
        kind: 'work',
        taskId: taskIdQueued,
        attempt: 0,
        processState: 'running',
        token: inflightClaim.body.token,
        expectedLeaseRevision: renewWhileDrained.body.leaseRevision,
        renewSequence: Number(renewWhileDrained.body.leaseRevision) + 1,
        progressSequence: 0,
      });
      expect(blockedRenew.status).toBe(403);
      expect(String(blockedRenew.body.message)).toMatch(/scope is disabled/i);

      const runAfterDisable = h.store.getSharedRun(tenant, runId)!;
      expect(runAfterDisable.effectiveVerificationPolicy).toEqual(pinnedPolicyBefore);
      expect(runAfterDisable.coordination!.verificationJobs![0]).toMatchObject({
        jobId: pendingJobBefore.jobId,
        inputDigest: pendingJobBefore.inputDigest,
        state: 'pending',
      });
      expect(
        runAfterDisable.coordination!.assignments.find(
          (a) => a.assignmentId === inflightClaim.body.assignmentId,
        )?.state,
      ).toBe('active');
      expect(h.pullRequests).toHaveLength(0);

      // Re-enable to exercise FactoryOperatorService factory_scope_disable directly.
      const reenable = await h.request('POST', '/v1/shared/scopes/put', h.tokens.operator, {
        ...baseScopeBody,
        requestId: 'd5-scope-reenable',
        expectedRevision: Number(disableViaPut.body.revision),
        enabled: true,
      });
      expect(reenable.status, JSON.stringify(reenable.body)).toBe(200);

      // Stale revision on factory_scope_disable is refused.
      const staleDisable = await h.request(
        'POST',
        '/v1/factory/scopes/disable',
        h.tokens.operator,
        {
          correlationId: 'd5-op-disable-stale',
          requestId: 'd5-op-disable-stale',
          scopeId: 'scope',
          expectedRevision: scopeRev1,
        },
      );
      expect(staleDisable.status).toBe(409);
      expect(staleDisable.body.code).toBe('STALE_REVISION');

      const opDisable = await h.request('POST', '/v1/factory/scopes/disable', h.tokens.operator, {
        correlationId: 'd5-op-disable',
        requestId: 'd5-op-disable',
        scopeId: 'scope',
        expectedRevision: Number(reenable.body.revision),
      });
      expect(opDisable.status, JSON.stringify(opDisable.body)).toBe(200);
      expect(opDisable.body.enabled).toBe(false);

      // Audit tail retains disable and drain operations.
      const auditTail = await h.request(
        'GET',
        '/v1/factory/audit/tail?limit=20',
        h.tokens.operator,
      );
      expect(auditTail.status).toBe(200);
      const actions = (auditTail.body.events as Array<Record<string, unknown>>).map(
        (e) => e.action,
      );
      expect(actions).toContain('scope_disable');
      expect(actions).toContain('runner_drain');

      // Exact stored pins MUST survive factory_scope_disable BEFORE any re-enable.
      expect(h.store.getSharedRun(tenant, runId)!.effectiveVerificationPolicy).toEqual(
        pinnedPolicyBefore,
      );
      const scopeAfterOpDisable = h.store.getSharedScope(tenant, 'scope')!;
      expect(scopeAfterOpDisable.enabled).toBe(false);
      expect(scopeAfterOpDisable.verificationPolicy).toEqual(scopeBeforeDisable.verificationPolicy);
      expect(scopeAfterOpDisable.reviewIndependence).toBe('distinct_user');
      expect(scopeAfterOpDisable.evidenceOnlyPolicy).toBeUndefined();
      expect(Object.hasOwn(scopeAfterOpDisable, 'evidenceOnlyPolicy')).toBe(false);

      // ------------------------------------------------------------------
      // 3) Re-enable from stored post-disable record (never masking drops)
      // ------------------------------------------------------------------
      const reenableAfterOp = await h.request('POST', '/v1/shared/scopes/put', h.tokens.operator, {
        ...envelope('d5-scope-reenable-2'),
        scopeId: scopeAfterOpDisable.scopeId,
        expectedRevision: Number(opDisable.body.revision),
        integrationId: scopeAfterOpDisable.integrationId,
        installationId: scopeAfterOpDisable.installationId,
        repositoryId: scopeAfterOpDisable.repositoryId,
        owner: scopeAfterOpDisable.owner,
        repository: scopeAfterOpDisable.repository,
        eligibleLabel: scopeAfterOpDisable.eligibleLabel,
        allowedPoolIds: scopeAfterOpDisable.allowedPoolIds,
        plannerPoolIds: scopeAfterOpDisable.plannerPoolIds,
        requiredChecks: scopeAfterOpDisable.requiredChecks,
        maxConcurrent: scopeAfterOpDisable.maxConcurrent,
        enabled: true,
        acceptedDesignReceiptId: scopeAfterOpDisable.acceptedDesignReceiptId,
        ...(scopeAfterOpDisable.qaStage === undefined
          ? {}
          : { qaStage: scopeAfterOpDisable.qaStage }),
        ...(scopeAfterOpDisable.baseBranch === undefined
          ? {}
          : { baseBranch: scopeAfterOpDisable.baseBranch }),
        ...(scopeAfterOpDisable.reviewIndependence === undefined
          ? {}
          : { reviewIndependence: scopeAfterOpDisable.reviewIndependence }),
        ...(scopeAfterOpDisable.evidenceOnlyPolicy === undefined
          ? {}
          : { evidenceOnlyPolicy: scopeAfterOpDisable.evidenceOnlyPolicy }),
        ...(scopeAfterOpDisable.verificationPolicy === undefined
          ? {}
          : { verificationPolicy: scopeAfterOpDisable.verificationPolicy }),
      });
      expect(reenableAfterOp.status, JSON.stringify(reenableAfterOp.body)).toBe(200);
      const scopeAfterReenable = h.store.getSharedScope(tenant, 'scope')!;
      expect(scopeAfterReenable.verificationPolicy).toEqual(scopeBeforeDisable.verificationPolicy);
      expect(scopeAfterReenable.reviewIndependence).toBe('distinct_user');
      expect(scopeAfterReenable.evidenceOnlyPolicy).toBeUndefined();

      const revokeRes = await h.request('POST', '/v1/factory/runners/revoke', h.tokens.operator, {
        correlationId: 'd5-revoke-a',
        nodeId: sessionA.sessionId,
      });
      expect(revokeRes.status, JSON.stringify(revokeRes.body)).toBe(200);
      expect(h.store.getSharedSession(tenant, sessionA.sessionId)?.status).toBe('fenced');
      expect(h.credentials.find((c) => c.id === 'cred-host-a')?.revokedAt).not.toBeNull();

      // Revoked host-a authority is rejected on both lease renewal and verification claim.
      const revokedRenew = await h.request('POST', '/v1/shared/leases/renew', h.tokens.hostA, {
        ...envelope('d5-renew-revoked'),
        runId,
        sessionId: sessionA.sessionId,
        generation: sessionA.generation,
        processInstanceId: 'worker-a-inflight',
        assignmentId: inflightClaim.body.assignmentId,
        kind: 'work',
        taskId: taskIdQueued,
        attempt: 0,
        processState: 'running',
        token: inflightClaim.body.token,
        expectedLeaseRevision: renewWhileDrained.body.leaseRevision,
        renewSequence: Number(renewWhileDrained.body.leaseRevision) + 1,
        progressSequence: 0,
      });
      expect(revokedRenew.status, JSON.stringify(revokedRenew.body)).toBe(401);
      expect(revokedRenew.body.code).toBe('UNAUTHENTICATED');

      const revokedVclaim = await mcpA.call('postbox_shared_verification_claim', {
        ...envelope('d5-vclaim-revoked'),
        runId,
        scopeId: 'scope',
        sessionId: sessionA.sessionId,
        sessionGeneration: sessionA.generation,
        processInstanceId: 'checker-a-revoked',
        jobId: pendingJobBefore.jobId,
        expectedEligibilityGeneration: pendingJobBefore.eligibilityGeneration,
      });
      expect(revokedVclaim.isError).toBe(true);
      expect(revokedVclaim.body.code).toBe('UNAUTHENTICATED');
      expect(String(revokedVclaim.body.message)).toMatch(
        /valid shared bearer credential required/i,
      );

      // Zero unearned approvals, zero PRs created without mandatory verification + QA_PASS.
      expect(h.upsertPullRequest).toHaveBeenCalledTimes(0);
      expect(h.pullRequests).toHaveLength(0);
      const finalRun = h.store.getSharedRun(tenant, runId)!;
      expect(finalRun.coordination!.verificationJobs![0]!.state).toBe('pending');
    } finally {
      await h.close();
    }
  });

  it('preserves present disabled evidenceOnlyPolicy and preserves absence of optional policy fields on factory_scope_disable', async () => {
    const h = await openRolloutHarness(kind, ['scope', 'scope-bare']);
    try {
      const disabledEvidenceOnly = {
        enabled: false,
        policyVersion: 'a5-disabled-v1',
        policyDigest: sha256('a5-disabled-policy'),
        allowedCategories: ['measurement' as const],
        requiredChecks: [ROLLOUT_WORK_CHECK],
      };
      const policy = makeRolloutPolicy(h.manifests);
      const putWithDisabledEvi = await h.request(
        'POST',
        '/v1/shared/scopes/put',
        h.tokens.operator,
        {
          ...scopeInput('d5-evi-scope'),
          installationId: INSTALLATION_ID,
          repositoryId: REPOSITORY_ID,
          allowedPoolIds: ['pool-a', 'pool-b'],
          plannerPoolIds: ['pool-a'],
          eligibleLabel: 'crew',
          qaStage: 'required',
          reviewIndependence: 'distinct_user',
          evidenceOnlyPolicy: disabledEvidenceOnly,
          verificationPolicy: policy,
        },
      );
      expect(putWithDisabledEvi.status, JSON.stringify(putWithDisabledEvi.body)).toBe(200);
      const before = structuredClone(h.store.getSharedScope(tenant, 'scope')!);

      const disableRes = await h.request('POST', '/v1/factory/scopes/disable', h.tokens.operator, {
        correlationId: 'd5-evi-disable',
        requestId: 'd5-evi-disable',
        scopeId: 'scope',
        expectedRevision: Number(putWithDisabledEvi.body.revision),
      });
      expect(disableRes.status, JSON.stringify(disableRes.body)).toBe(200);
      const after = h.store.getSharedScope(tenant, 'scope')!;
      expect(after.enabled).toBe(false);
      expect(after.verificationPolicy).toEqual(before.verificationPolicy);
      expect(after.reviewIndependence).toBe('distinct_user');
      expect(after.evidenceOnlyPolicy).toEqual(disabledEvidenceOnly);
      expect(after.evidenceOnlyPolicy?.enabled).toBe(false);

      // Second scope with all three optional policy fields absent MUST stay absent after disable.
      const putBare = await h.request('POST', '/v1/shared/scopes/put', h.tokens.operator, {
        ...scopeInput('d5-bare-scope'),
        scopeId: 'scope-bare',
        installationId: INSTALLATION_ID,
        repositoryId: REPOSITORY_ID,
        allowedPoolIds: ['pool-a'],
        plannerPoolIds: ['pool-a'],
        eligibleLabel: 'crew',
      });
      expect(putBare.status, JSON.stringify(putBare.body)).toBe(200);
      const disableBare = await h.request('POST', '/v1/factory/scopes/disable', h.tokens.operator, {
        correlationId: 'd5-bare-disable',
        requestId: 'd5-bare-disable',
        scopeId: 'scope-bare',
        expectedRevision: Number(putBare.body.revision),
      });
      expect(disableBare.status, JSON.stringify(disableBare.body)).toBe(200);
      const bareAfter = h.store.getSharedScope(tenant, 'scope-bare')!;
      expect(bareAfter.enabled).toBe(false);
      expect(Object.hasOwn(bareAfter, 'verificationPolicy')).toBe(false);
      expect(Object.hasOwn(bareAfter, 'reviewIndependence')).toBe(false);
      expect(Object.hasOwn(bareAfter, 'evidenceOnlyPolicy')).toBe(false);
    } finally {
      await h.close();
    }
  });
});
