import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import Database from 'better-sqlite3';
import { createServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Ajv from 'ajv';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeCommittedSourceDigest,
  computeCommittedSourceManifest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  executeApprovedVerificationProfile,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import type { GitHubComment, GitHubIssue } from '../../src/adapters/github';
import { SharedRunner } from '../../src/adapters/shared-runner';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import { sharedSchemaDefinitions } from '../../src/contracts/shared-schema';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { EffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedAssignmentRecord,
  type SharedConfiguration,
  type SharedCredential,
  type SharedOutcomeRecord,
  type SharedReviewBinding,
  type SharedVerificationGrant,
} from '../../src/domain/shared';
import type { Task } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { buildServices } from '../../src/services/container';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import {
  activeOrClearedRecheckForTask,
  activeRecheckForTask,
  boundActiveRecheckForCandidate,
  boundRecheckForTaskReview,
} from '../../src/domain/factory-legacy-recovery';
import { SHARED_REPO_PATHS_ENV } from '../../src/services/shared';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { FakeWaker } from '../helpers';
import { envelope, scopeInput, tenant } from '../helpers/shared-026';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

const REPOSITORY_ID = '53';
const INSTALLATION_ID = '19';
const SANDBOX_ID = 'd3-transport-sandbox-v1';
const VERIF_CAP = 'd3-runtime';
const REVIEW_CHECK_ID = 'synth.d3.review';
const QA_CHECK_ID = 'synth.d3.qa';
const PROBE_REF = 'probe.d3.v1';
const EXEC_REF = 'exec.d3.v1';

function isExecutableFile(binPath: string): boolean {
  try {
    const st = statSync(realpathSync(binPath));
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function hasRealLinuxSandboxPrereqs(): boolean {
  if (process.platform !== 'linux') return false;
  if (!isExecutableFile('/usr/bin/bwrap')) return false;
  if (!isExecutableFile('/usr/bin/systemd-run')) return false;
  if (!isExecutableFile('/usr/bin/systemctl')) return false;
  if (!process.env.DBUS_SESSION_BUS_ADDRESS || !process.env.XDG_RUNTIME_DIR) return false;
  return true;
}

const REAL_SANDBOX_AVAILABLE = hasRealLinuxSandboxPrereqs();

let savedRepoPathsEnv: string | undefined;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
  else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
  savedRepoPathsEnv = undefined;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'D3 Synthetic',
      GIT_AUTHOR_EMAIL: 'd3@example.invalid',
      GIT_COMMITTER_NAME: 'D3 Synthetic',
      GIT_COMMITTER_EMAIL: 'd3@example.invalid',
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
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    privateKey,
  };
}

function makeManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { family: 'd3-synthetic', checkId, mode: 'strict' };
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: [VERIF_CAP],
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
    expectedEvidence: [{ kind: 'd3_report', requiredDigests: ['log'] }],
    probeRef: PROBE_REF,
    executorRef: EXEC_REF,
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
    probeDigest: sha256(`d3-ready-${manifest.checkId}-${nowMs}`),
  };
}

function makeRealD3Registry(dir: string): ApprovedProbeHandlerRegistry {
  const probeScript = join(dir, 'd3-probe.js');
  const execScript = join(dir, 'd3-exec.js');
  writeFileSync(
    probeScript,
    `process.stdout.write(JSON.stringify({ ready: true, outcome: "pass", reason: "verified_pass", evidenceDigest: "f".repeat(64) }));\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    execScript,
    `const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const inputRoot = req.inputDir || "/input";
  const hasGit = fs.existsSync(path.join(inputRoot, ".git"));
  const featurePath = path.join(inputRoot, "src/feature.ts");
  const featureText = fs.existsSync(featurePath) ? fs.readFileSync(featurePath, "utf8") : "";
  let inputReadOnly = false;
  try {
    fs.writeFileSync(featurePath, "tampered");
  } catch {
    inputReadOnly = true;
  }
  const secretLeak = Boolean(
    process.env.POSTBOX_BEARER_TOKEN || process.env.AWS_SECRET_ACCESS_KEY,
  );
  fs.writeFileSync(path.join(process.cwd(), "scratch-check.txt"), "disposable");
  const ok = !hasGit && inputReadOnly && !secretLeak && featureText.includes("export const v = 1;");
  const digest = crypto.createHash("sha256").update(JSON.stringify({
    hasGit,
    inputReadOnly,
    secretLeak,
    featureText,
    envKeys: Object.keys(process.env).sort(),
  })).digest("hex");
  process.stdout.write(JSON.stringify({
    outcome: ok ? "pass" : "assertion_failure",
    reason: ok ? "verified_pass" : "assertion_failed",
    evidence: [{ kind: "d3_report", digests: { log: digest } }],
  }));
});
`,
    { mode: 0o600 },
  );
  return {
    probes: {
      [PROBE_REF]: {
        executablePath: process.execPath,
        args: [probeScript],
        readOnlyFiles: [probeScript],
      },
    },
    executors: new Set([EXEC_REF]),
    executorSpecs: {
      [EXEC_REF]: {
        executablePath: process.execPath,
        args: [execScript],
        readOnlyFiles: [execScript],
      },
    },
    sandboxBoundaries: {
      [SANDBOX_ID]: createLinuxCgroupBwrapBoundary(SANDBOX_ID),
    },
  };
}

function makeEffectivePolicy(manifests: {
  review: ApprovedProfileManifest;
  qa: ApprovedProfileManifest;
}): EffectiveVerificationPolicy {
  const policyBody = {
    policyVersion: 'd3-v1',
    checks: {
      [REVIEW_CHECK_ID]: {
        profileVersion: manifests.review.profileVersion,
        profileDigest: manifests.review.profileDigest,
        inputsDigest: manifests.review.inputsDigest,
        requiredCapabilities: [VERIF_CAP],
      },
      [QA_CHECK_ID]: {
        profileVersion: manifests.qa.profileVersion,
        profileDigest: manifests.qa.profileDigest,
        inputsDigest: manifests.qa.inputsDigest,
        requiredCapabilities: [VERIF_CAP],
      },
    },
    rules: [],
    stageChecks: {
      work: [] as string[],
      review: [REVIEW_CHECK_ID],
      qa: [QA_CHECK_ID],
    },
  };
  return {
    ...policyBody,
    policyDigest: sha256(canonicalCrewPayload(policyBody)),
  };
}

async function startArtifactServer() {
  const blobs = new Map<string, Buffer>();
  const server: HttpServer = createServer((req, res) => {
    const urlPath = req.url ?? '/';
    const data = blobs.get(urlPath);
    if (!data) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP artifact listener');
  const origin = `http://127.0.0.1:${addr.port}`;
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  return {
    origin,
    put(path: string, content: string | Buffer): { uri: string; digest: string } {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      blobs.set(path, buf);
      return { uri: `${origin}${path}`, digest: sha256(buf) };
    },
  };
}

async function openD3Harness(
  kind: 'memory' | 'sqlite',
  opts: {
    taskState?: Task['state'];
    taskAttempt?: number;
    reviewIterationCap?: number;
    withActiveRecheck?: boolean;
  } = {},
) {
  const root = makeTempDir('postbox-d3-transport-');
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const bundleDir = join(root, 'verification-bundles');
  const artifactDir = join(root, 'artifacts');
  const scratchBase = join(root, 'scratch');
  const handlerDir = join(root, 'handlers');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  mkdirSync(scratchBase, { recursive: true, mode: 0o700 });
  mkdirSync(handlerDir, { recursive: true, mode: 0o700 });
  const registry = makeRealD3Registry(handlerDir);

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  writeFileRel(workDir, 'README.md', '# d3 transport synthetic repo\n');
  writeFileRel(workDir, 'src/feature.ts', 'export const v = 0;\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'base commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const baseSha = git(workDir, ['rev-parse', 'HEAD']);

  // Candidate commit at N (pushed to attempt-1 only; never attempt-2).
  const taskAttempt = opts.taskAttempt ?? 2;
  const sourceAttempt = taskAttempt - 1;
  git(workDir, ['checkout', '-B', 'candidate-work', baseSha]);
  writeFileRel(workDir, 'src/feature.ts', 'export const v = 1;\n');
  git(workDir, ['add', 'src/feature.ts']);
  git(workDir, ['commit', '-m', 'candidate N=1']);
  const commitSha = git(workDir, ['rev-parse', 'HEAD']);
  const treeSha = await resolveCommittedTreeSha(workDir, commitSha);
  const sourceDigest = await computeCommittedSourceDigest(
    workDir,
    REPOSITORY_ID,
    baseSha,
    commitSha,
  );

  const manifests = {
    review: makeManifest(REVIEW_CHECK_ID),
    qa: makeManifest(QA_CHECK_ID),
  };
  const allDigests = [manifests.review.profileDigest, manifests.qa.profileDigest];
  const allCheckIds = [REVIEW_CHECK_ID, QA_CHECK_ID];
  const clock = new FakeClock(new Date('2026-12-23T08:00:00.000Z'));
  const tokens = {
    operator: 'd3-op-token',
    verifierA: 'd3-verif-a-token',
    verifierB: 'd3-verif-b-token',
    reviewer: 'd3-rev-token',
    qa: 'd3-qa-token',
  };
  const keys = {
    verifierA: makeKeyPair('d3-key-verif-a'),
    verifierB: makeKeyPair('d3-key-verif-b'),
  };
  const artifacts = await startArtifactServer();
  const baseRepo = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID };
  const makeGrant = (allowBundleRead: boolean): SharedVerificationGrant => ({
    enabled: true,
    stages: ['review', 'qa'],
    checkIds: allCheckIds,
    profileDigests: allDigests,
    allowBundleRead,
    allowBundleUpload: false,
  });
  const baseCred = {
    audience: 'shared-v1' as const,
    scopeIds: ['scope'],
    repositories: [baseRepo],
    capabilities: ['typescript', VERIF_CAP],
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
      id: 'cred-verif-a',
      tokenHash: sha256(tokens.verifierA),
      userId: 'user-verif-a',
      poolId: 'pool-verif-a',
      permissions: ['contribute'],
      roles: ['reviewer', 'qa'],
      workspaces: [{ id: 'ws-va', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      verificationGrant: makeGrant(true),
    },
    {
      ...baseCred,
      id: 'cred-verif-b',
      tokenHash: sha256(tokens.verifierB),
      userId: 'user-verif-b',
      poolId: 'pool-verif-b',
      permissions: ['contribute'],
      roles: ['reviewer', 'qa'],
      workspaces: [{ id: 'ws-vb', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      verificationGrant: makeGrant(true),
    },
    {
      ...baseCred,
      id: 'cred-rev',
      tokenHash: sha256(tokens.reviewer),
      userId: 'user-reviewer-fresh',
      poolId: 'pool-rev',
      permissions: ['contribute'],
      roles: ['reviewer'],
      workspaces: [{ id: 'ws-rev', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    },
    {
      ...baseCred,
      id: 'cred-qa',
      tokenHash: sha256(tokens.qa),
      userId: 'user-qa-fresh',
      poolId: 'pool-qa',
      permissions: ['contribute'],
      roles: ['qa'],
      workspaces: [{ id: 'ws-qa', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    },
  ];

  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${bareDir}`;

  const comments: GitHubComment[] = [];
  const issues: GitHubIssue[] = [
    {
      id: '9301',
      number: 93,
      title: 'Synthetic D3 transport issue',
      body: 'Exercise real D3 verifier bundle retrieval',
      labels: ['crew'],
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
    comments: async () => [...comments],
    getComment: async (_scope: unknown, id: string) => {
      const found = comments.find((c) => c.id === id);
      if (!found) throw new Error(`unexpected comment ${id}`);
      return found;
    },
    writeComment: async (_scope: unknown, _num: number, body: string, id?: string) => {
      const existing = id ? comments.find((c) => c.id === id) : undefined;
      if (existing) {
        existing.body = body;
        return { ...existing };
      }
      const created: GitHubComment = { id: String(700 + comments.length), body, appCreator: true };
      comments.push(created);
      return { ...created };
    },
    getIssueDetails: async (_scope: unknown, num: number) => ({
      ...(issues.find((i) => i.number === num) ?? issues[0]!),
      authorLogin: 'author-d3',
      assigneeLogins: [],
    }),
    listIssueCommentsDetailed: async () => [],
    syncIssueLabels: async () => undefined,
    getIntegrationRevision: async (_scope: unknown, branch: string) => {
      let head = '';
      try {
        head = git(bareDir, ['rev-parse', `refs/heads/${branch}`]);
      } catch {
        head = '';
      }
      if (!head)
        return { headSha: baseSha, treeSha: await resolveCommittedTreeSha(bareDir, baseSha) };
      return { headSha: head, treeSha: await resolveCommittedTreeSha(bareDir, head) };
    },
    listPullRequests: async () => [...pullRequests],
    upsertPullRequest: vi.fn(
      async (
        _scope: unknown,
        input: {
          headBranch: string;
          headSha: string;
          baseBranch: string;
          title: string;
          body: string;
        },
      ) => {
        const existing = pullRequests.find((pr) => pr.headBranch === input.headBranch);
        if (existing) {
          Object.assign(existing, {
            headSha: input.headSha,
            title: input.title,
            body: input.body,
          });
          return { ...existing };
        }
        const created = {
          number: pullRequests.length + 1,
          url: `https://github.example/owner/repo/pull/${pullRequests.length + 1}`,
          state: 'open' as const,
          headSha: input.headSha,
          headBranch: input.headBranch,
          baseBranch: input.baseBranch,
          title: input.title,
          body: input.body,
        };
        pullRequests.push(created);
        return { ...created };
      },
    ),
  };

  const sharedConfig: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'd3-k1',
    replayKey: Buffer.alloc(32, 0x63),
    credentials,
    verifierKeys: [
      {
        keyId: keys.verifierA.keyId,
        publicKey: keys.verifierA.publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-verif-a',
        hostId: 'host-verif-a',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        keyId: keys.verifierB.keyId,
        publicKey: keys.verifierB.publicKeyPem,
        tenantId: tenant,
        scopeId: 'scope',
        poolId: 'pool-verif-b',
        hostId: 'host-verif-b',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    approvedProfileManifests: [manifests.review, manifests.qa],
    artifactOrigins: [artifacts.origin],
    github: fakeGitHub as unknown as NonNullable<SharedConfiguration['github']>,
    verifyRepository: async (id) => id,
    acceptedDesigns: [],
  };

  const dbPath = kind === 'sqlite' ? join(root, 'd3-transport.sqlite') : undefined;
  let database = dbPath ? new Database(dbPath) : undefined;
  let store: MemoryStore | SqliteStore = database
    ? new SqliteStore(dbPath!, () => database!)
    : new MemoryStore();
  const openServer = async (
    currentStore: MemoryStore | SqliteStore,
    currentDb?: Database.Database,
  ) => {
    const nextServices = buildServices(
      {
        ...loadConfig({ AUTH_MODE: 'local' }),
        listenerProfile: 'shared' as const,
        shared: sharedConfig,
      },
      currentStore,
      clock,
      new FakeSpawner(),
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const nextPoolInvites = new PoolInvitesService({
      coordinatorUrl: 'http://127.0.0.1:0',
      binaryBaseUrl: 'http://127.0.0.1:0',
      clock,
      store: currentStore,
      ...(currentDb ? { database: currentDb } : {}),
      bus: nextServices.bus,
      wakeup: nextServices.wakeup,
      shared: sharedConfig,
      artifactDirectory: artifactDir,
      verificationBundleDirectory: bundleDir,
      verificationBundleRepoPath: () => bareDir,
      publicationRemote: () => bareDir,
      verifyGitHubIdentity: async () => null,
    });
    const nextApp: FastifyInstance = buildApp(nextServices, {
      factoryOperator: { poolInvites: nextPoolInvites },
    });
    registerPoolJoinRoutes(nextApp, nextPoolInvites);
    await nextServices.shared?.webhooks.stop();
    const nextBaseUrl = await nextApp.listen({ host: '127.0.0.1', port: 0 });
    return {
      services: nextServices,
      poolInvites: nextPoolInvites,
      app: nextApp,
      baseUrl: nextBaseUrl,
    };
  };
  let opened = await openServer(store, database);
  let services = opened.services;
  let poolInvites = opened.poolInvites;
  let app = opened.app;
  let baseUrl = opened.baseUrl;
  let serverClosed = false;
  cleanups.push(async () => {
    if (serverClosed) return;
    serverClosed = true;
    await app.close();
    if (store instanceof SqliteStore) store.close();
  });
  const reopenCoordinator = async () => {
    await app.close();
    if (dbPath && store instanceof SqliteStore) {
      store.close();
      database = new Database(dbPath);
      store = new SqliteStore(dbPath, () => database!);
    }
    opened = await openServer(store, database);
    services = opened.services;
    poolInvites = opened.poolInvites;
    app = opened.app;
    baseUrl = opened.baseUrl;
    return { store, services, poolInvites, app, baseUrl };
  };

  const post = async (path: string, body: unknown, token: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  // Configure scope, grants, and verifier sessions.
  const scopePut = await post(
    '/v1/shared/scopes/put',
    {
      ...scopeInput('d3-scope'),
      installationId: INSTALLATION_ID,
      repositoryId: REPOSITORY_ID,
      allowedPoolIds: ['pool-verif-a', 'pool-verif-b', 'pool-rev', 'pool-qa'],
      plannerPoolIds: ['pool-rev'],
      eligibleLabel: 'crew',
      requiredChecks: [REVIEW_CHECK_ID],
      qaStage: 'required',
      maxConcurrent: 4,
      verificationPolicy: {
        policyVersion: 'd3-v1',
        checks: {
          [REVIEW_CHECK_ID]: {
            profileVersion: manifests.review.profileVersion,
            profileDigest: manifests.review.profileDigest,
            inputsDigest: manifests.review.inputsDigest,
          },
          [QA_CHECK_ID]: {
            profileVersion: manifests.qa.profileVersion,
            profileDigest: manifests.qa.profileDigest,
            inputsDigest: manifests.qa.inputsDigest,
          },
        },
        rules: [
          {
            id: 'd3-review-rule',
            match: { labels: ['crew'], roles: ['reviewer'] },
            requireChecks: [REVIEW_CHECK_ID],
          },
          {
            id: 'd3-qa-rule',
            match: { labels: ['crew'], roles: ['qa'] },
            requireChecks: [QA_CHECK_ID],
          },
        ],
      },
    },
    tokens.operator,
  );
  expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

  for (const [reqId, poolId, token, wsId, roles, verificationGrant] of [
    ['d3-grant-va', 'pool-verif-a', tokens.verifierA, 'ws-va', ['reviewer', 'qa'], makeGrant(true)],
    ['d3-grant-vb', 'pool-verif-b', tokens.verifierB, 'ws-vb', ['reviewer', 'qa'], makeGrant(true)],
    ['d3-grant-rev', 'pool-rev', tokens.reviewer, 'ws-rev', ['reviewer'], undefined],
    ['d3-grant-qa', 'pool-qa', tokens.qa, 'ws-qa', ['qa'], undefined],
  ] as const) {
    const g = await post(
      '/v1/shared/grants/put',
      {
        ...envelope(reqId),
        scopeId: 'scope',
        poolId,
        expectedRevision: 0,
        roles,
        capabilities: ['typescript', VERIF_CAP],
        workspaces: [{ id: wsId, repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 4,
        enabled: true,
        ...(verificationGrant ? { verificationGrant } : {}),
      },
      token,
    );
    expect(g.status, JSON.stringify(g.body)).toBe(200);
  }

  const registerVerifier = async (reqId: string, hostId: string, token: string, wsId: string) => {
    const res = await post(
      '/v1/shared/hosts/register',
      {
        ...envelope(reqId),
        scopeId: 'scope',
        hostId,
        agentId: `agent-${hostId}`,
        bootId: `boot-${hostId}-${randomBytes(2).toString('hex')}`,
        runnerType: 'cli',
        provider: 'fake',
        roles: ['reviewer', 'qa'],
        capabilities: ['typescript', VERIF_CAP],
        workspaceIds: [wsId],
        maxConcurrent: 4,
        protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
        readiness: [
          makeReadinessOffer(manifests.review, clock.now().getTime()),
          makeReadinessOffer(manifests.qa, clock.now().getTime()),
        ],
      },
      token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as { sessionId: string; generation: number };
  };

  const sessionA = await registerVerifier('d3-reg-va', 'host-verif-a', tokens.verifierA, 'ws-va');
  const sessionB = await registerVerifier('d3-reg-vb', 'host-verif-b', tokens.verifierB, 'ws-vb');

  // Admit a run and seed legitimate historical eligible N=1 candidate + NEEDS_WORK.
  const admitted = await post(
    '/v1/shared/admissions',
    {
      ...envelope('d3-admit'),
      scopeId: 'scope',
      parentIssueId: '9301',
      parentIssueNumber: 93,
    },
    tokens.operator,
  );
  expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
  const runId = String(admitted.body.runId);
  const taskId = 'task-d3-1';

  // Push candidate commit to remote branch attempt-N ONLY (never attempt-(N+1)).
  git(workDir, [
    'push',
    'origin',
    `${commitSha}:refs/heads/postbox/${runId}/${taskId}/a${sourceAttempt}`,
  ]);

  const nowIso = clock.now().toISOString();
  const farFuture = new Date(clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
  const priorReviewId = 'rev-legacy-d3-1';
  const producerAssignmentId = 'assign-work-producer-d3-1';
  const policy = makeEffectivePolicy(manifests);

  // Real worktree evidence artifact with pin.attempt === N (1).
  const pinJson = JSON.stringify({
    kind: 'postbox-worktree',
    runId,
    taskId,
    attempt: sourceAttempt,
    repositoryId: REPOSITORY_ID,
    sourceDigest,
    baseSha,
    reviewedSha: commitSha,
  });
  const evBlob = artifacts.put(`/evidence/${taskId}-${sourceAttempt}.json`, pinJson);
  const sourceManifest = await computeCommittedSourceManifest(
    workDir,
    REPOSITORY_ID,
    baseSha,
    commitSha,
  );
  const sourceManifestJson = canonicalCrewPayload(sourceManifest);
  const srcBlob = artifacts.put(`/source/${sourceDigest}`, sourceManifestJson);
  for (const file of sourceManifest.files) {
    if (file.mode === 'deleted') continue;
    const encodedPath = file.path.split('/').map(encodeURIComponent).join('/');
    const fileBytes = readFileSync(join(workDir, file.path));
    const fileBlob = artifacts.put(`/source/${encodedPath}`, fileBytes);
    expect(fileBlob.digest).toBe(file.digest);
  }
  expect(srcBlob.digest).toBe(sourceDigest);
  const evidenceDigest = evBlob.digest;
  const checks = [{ name: REVIEW_CHECK_ID, status: 'pass' as const, evidenceDigest }];
  const checksDigest = sha256(canonicalCrewPayload(checks));

  const run = store.getCrewRun(tenant, runId)!;
  store.updateCrewRun({
    ...run,
    state: 'executing',
    config: {
      ...run.config,
      reviewIterationCap: opts.reviewIterationCap ?? 2,
    },
  });

  store.insertTask({
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: 'Legacy verification-only blocked task for D3 transport E2E',
    state: opts.taskState ?? 'blocked',
    claimedBy: null,
    attempt: taskAttempt,
    dependsOn: [],
    createdAt: nowIso,
    updatedAt: nowIso,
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
    attempt: sourceAttempt,
    baseSha,
    reviewedSha: commitSha,
    integratedSha: null,
    rescueRef: null,
    updatedAt: nowIso,
  });

  store.insertReview({
    id: priorReviewId,
    tenantId: tenant,
    crewRunId: runId,
    taskId,
    attempt: sourceAttempt,
    decision: 'NEEDS_WORK',
    feedback: 'Legacy verification runner unavailable during review checks',
    findings: [],
    createdAt: nowIso,
  });

  const metadata = store.getSharedRun(tenant, runId)!;
  metadata.effectiveVerificationPolicy = policy;
  metadata.stage = 'in_review';
  metadata.qaStage = 'required';
  metadata.taskLabels[taskId] = {
    key: taskId,
    title: 'D3 Transport Task',
    capabilities: ['typescript'],
    reviewCapabilities: ['typescript'],
    integration: false,
  };
  const producer: SharedAssignmentRecord = {
    assignmentId: producerAssignmentId,
    kind: 'work',
    runId,
    scopeId: 'scope',
    taskId,
    attempt: sourceAttempt,
    credentialId: 'cred-worker-orig',
    userId: 'user-worker-1',
    poolId: 'pool-worker',
    hostId: 'host-worker-1',
    agentId: 'agent-worker-1',
    sessionId: 'sess-worker-1',
    generation: 1,
    memberId: 'member-worker-1',
    workspaceId: 'ws-worker-1',
    tokenHash: sha256('tok-worker-orig'),
    processInstanceId: 'proc-worker-1',
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: farFuture,
    renewBy: farFuture,
    noProgressDeadlineAt: farFuture,
    continuousDeadlineAt: farFuture,
    state: 'fenced',
    requiredChecks: [REVIEW_CHECK_ID],
    sourceDigest,
    checksDigest,
    createdAt: nowIso,
    updatedAt: nowIso,
    invitationMessageId: 'inv-work-orig',
  };
  const outcome: SharedOutcomeRecord = {
    taskId,
    attempt: sourceAttempt,
    assignmentId: producerAssignmentId,
    outcome: 'completed',
    sourceDigest,
    evidenceDigest,
    checks,
    checksDigest,
    artifacts: [
      {
        uri: srcBlob.uri,
        digest: sourceDigest,
        shareWithTaskIds: [taskId],
        kind: 'source',
      },
      {
        uri: evBlob.uri,
        digest: evBlob.digest,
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
    sourceDigest,
    checksDigest,
    evidenceDigest,
    reviewerUserId: 'user-reviewer-legacy',
    reviewerMemberId: 'member-reviewer-legacy',
  };
  metadata.coordination!.assignments.push(producer);
  metadata.coordination!.outcomes.push(outcome);
  metadata.coordination!.reviewBindings.push(binding);
  store.putSharedRun(metadata);

  const recheckRequest = () => ({
    requestId: 'd3-exec-req-1',
    dryRun: false,
    confirmVerificationOnly: true,
    scopeId: 'scope',
    runId,
    taskId,
    expectedRevision: store.getCrewRevision(tenant, runId),
    expectedTaskAttempt: taskAttempt,
    sourceAttempt,
    priorReviewId,
    originalProducerMemberId: 'member-worker-1',
    originalProducerUserId: 'user-worker-1',
    baseSha,
    commitSha,
    treeSha,
    sourceDigest,
    checksDigest,
    policyDigest: policy.policyDigest,
  });

  const claimRecheckVerification = async (
    reqPrefix: string,
    session = sessionA,
    token = tokens.verifierA,
    processInstanceId = 'checker-va',
  ) => {
    const inbox = await post(
      '/v1/shared/verification/inbox',
      {
        ...envelope(`${reqPrefix}-inbox`),
        scopeId: 'scope',
        runId,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
      },
      token,
    );
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
    const items = inbox.body.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(1);
    const item = items[0]!;
    const claim = await post(
      '/v1/shared/verification/claim',
      {
        ...envelope(`${reqPrefix}-claim`),
        runId,
        scopeId: 'scope',
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId,
        jobId: item.jobId,
        expectedEligibilityGeneration: item.eligibilityGeneration,
      },
      token,
    );
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const job = store
      .getSharedRun(tenant, runId)!
      .coordination!.verificationJobs!.find((j) => j.jobId === item.jobId)!;
    const gen = job.generations[job.generations.length - 1]!;
    return {
      job,
      gen,
      token: String(claim.body.token),
      claimNonce: String(claim.body.claimNonce),
      readArgs: {
        scopeId: 'scope',
        runId,
        sessionId: session.sessionId,
        sessionGeneration: session.generation,
        processInstanceId,
        jobId: job.jobId,
        generation: gen.generation,
        leaseId: gen.leaseId,
        token: String(claim.body.token),
        transferKey: job.transferKey!,
      },
    };
  };

  const executeOnRetrievedBundle = async (params: {
    claimed: Awaited<ReturnType<typeof claimRecheckVerification>>;
    bundle: Record<string, unknown>;
    signer?: ReturnType<typeof makeKeyPair>;
  }) => {
    const beforeScratchEntries = new Set(readdirSync(scratchBase));
    const signer = params.signer ?? keys.verifierA;
    const execOut = await executeApprovedVerificationProfile({
      manifest: manifests.review,
      registry,
      scratchBaseDir: scratchBase,
      checkoutRoots: [workDir],
      now: () => clock.now(),
      ttlMs: 120_000,
      attestationSigner: {
        keyId: signer.keyId,
        privateKeyPem: signer.privateKeyPem,
      },
      job: {
        jobId: params.claimed.job.jobId,
        generation: params.claimed.gen.generation,
        leaseId: params.claimed.gen.leaseId,
        token: params.claimed.token,
        claimNonce: params.claimed.claimNonce,
        stage: params.claimed.job.stage,
        target: params.claimed.job.target,
        policyDigest: params.claimed.job.policyDigest,
        inputDigest: params.claimed.job.inputDigest,
        requiredChecksDigest: params.claimed.job.requiredChecksDigest,
        profileDigest: params.claimed.job.profileDigest,
        inputsDigest: params.claimed.job.inputsDigest,
        environmentId: params.claimed.gen.environmentId,
        transferKey: params.claimed.readArgs.transferKey,
      },
      bundle: params.bundle as never,
    });
    expect(execOut.cleanedUp).toBe(true);
    expect(new Set(readdirSync(scratchBase))).toEqual(beforeScratchEntries);
    return execOut;
  };

  const fakeDriver = (executeTurn: ProviderDriver['executeTurn']): ProviderDriver => ({
    id: 'codex',
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  });

  const makeTurnkeyRunner = async (opts: {
    name: string;
    role: 'reviewer' | 'qa';
    token: string;
    workspaceId: string;
    driver: ProviderDriver;
    coordinatorUrl?: string;
    hostId?: string;
  }) => {
    const postboxHome = makeTempDir(`postbox-d3-runner-${opts.name}-`);
    const credFile = join(postboxHome, 'credential.token');
    writeFileSync(credFile, opts.token, { mode: 0o600 });
    const runner = new SharedRunner(
      {
        coordinatorUrl: opts.coordinatorUrl ?? baseUrl,
        credentialFile: credFile,
        scopeId: 'scope',
        hostId: opts.hostId ?? `host-${opts.name}`,
        agentId: `agent-${opts.name}`,
        capabilities: ['typescript', VERIF_CAP],
        maxConcurrent: 1,
        workspaces: [
          {
            id: opts.workspaceId,
            repositoryId: REPOSITORY_ID,
            isolation: 'isolated',
            root: join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1'),
          },
        ],
        artifactOrigins: [artifacts.origin],
        profiles: [
          {
            role: opts.role,
            provider: 'codex',
            transport: 'cli',
            executable: process.execPath,
            args: [],
            allowedEnvKeys: [],
          },
        ],
      },
      {
        now: () => clock.now().getTime(),
        ...(opts.role === 'qa'
          ? {
              verificationReadiness: {
                catalog: new Map(),
                registry,
                ttlMs: 60_000,
              },
            }
          : {}),
        turnkey: {
          postboxHome,
          repoScope: 'owner/repo',
          remoteUrl: bareDir,
          baseBranch: 'main',
          driver: opts.driver,
        },
      },
    );
    cleanups.push(() => runner.stop());
    return { runner, postboxHome };
  };

  return {
    root,
    bareDir,
    workDir,
    baseSha,
    commitSha,
    treeSha,
    sourceDigest,
    evidenceDigest,
    checksDigest,
    policy,
    manifests,
    registry,
    scratchBase,
    get store() {
      return store;
    },
    get services() {
      return services;
    },
    get poolInvites() {
      return poolInvites;
    },
    get baseUrl() {
      return baseUrl;
    },
    get database() {
      return database;
    },
    sharedConfig,
    clock,
    tokens,
    keys,
    artifacts,
    fakeGitHub,
    pullRequests,
    runId,
    taskId,
    taskAttempt,
    sourceAttempt,
    priorReviewId,
    producerAssignmentId,
    sessionA,
    sessionB,
    post,
    reopenCoordinator,
    recheckRequest,
    claimRecheckVerification,
    executeOnRetrievedBundle,
    fakeDriver,
    makeTurnkeyRunner,
  };
}

describe.each(['memory', 'sqlite'] as const)(
  'D3 transport Card 1: real verifier bundle retrieval (%s)',
  (kind) => {
    it('completes confirmed recheck -> verification_inbox -> verification_claim -> verification_renew -> bundle_read (pre-materialized)', async () => {
      const h = await openD3Harness(kind);
      const execRes = await h.post(
        '/v1/factory/verification/recheck',
        h.recheckRequest(),
        h.tokens.operator,
      );
      expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
      expect(execRes.body).toMatchObject({ mode: 'execute', eligible: true, outcome: 'scheduled' });

      const priorReviewBefore = canonicalCrewPayload(h.store.listReviewsForTask(h.taskId));
      const priorOutcomeBefore = canonicalCrewPayload(
        h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes,
      );

      const claimed = await h.claimRecheckVerification('premat');
      const renewRes = await h.post(
        '/v1/shared/verification/renew',
        {
          ...envelope('premat-renew'),
          runId: h.runId,
          sessionId: h.sessionA.sessionId,
          sessionGeneration: h.sessionA.generation,
          processInstanceId: claimed.gen.processInstanceId,
          jobId: claimed.job.jobId,
          generation: claimed.gen.generation,
          leaseId: claimed.gen.leaseId,
          token: claimed.token,
          expectedLeaseRevision: 0,
          renewSequence: 1,
        },
        h.tokens.verifierA,
      );
      expect(renewRes.status, JSON.stringify(renewRes.body)).toBe(200);

      const bundleRes = await h.post(
        '/v1/shared/verification-bundles/read',
        claimed.readArgs,
        h.tokens.verifierA,
      );
      expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
      expect(bundleRes.body.sourceDigest).toBe(h.sourceDigest);
      expect(bundleRes.body.commitSha).toBe(h.commitSha);
      expect(bundleRes.body.treeSha).toBe(h.treeSha);
      expect((bundleRes.body.target as Record<string, unknown>).workAttempt).toBe(h.sourceAttempt);

      const afterMeta = h.store.getSharedRun(tenant, h.runId)!;
      expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();
      expect(canonicalCrewPayload(h.store.listReviewsForTask(h.taskId))).toBe(priorReviewBefore);
      expect(canonicalCrewPayload(afterMeta.coordination!.outcomes)).toBe(priorOutcomeBefore);
      expect(h.pullRequests).toHaveLength(0);
    });

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'executes approved profile on pre-materialized bundle, rejects wrong key and tampered digest, reports pass -> review_ready',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        expect(execRes.body).toMatchObject({
          mode: 'execute',
          eligible: true,
          outcome: 'scheduled',
        });

        const priorReviewBefore = canonicalCrewPayload(h.store.listReviewsForTask(h.taskId));
        const priorOutcomeBefore = canonicalCrewPayload(
          h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes,
        );

        const claimed = await h.claimRecheckVerification('premat-exec');
        const renewRes = await h.post(
          '/v1/shared/verification/renew',
          {
            ...envelope('premat-exec-renew'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            jobId: claimed.job.jobId,
            generation: claimed.gen.generation,
            leaseId: claimed.gen.leaseId,
            token: claimed.token,
            expectedLeaseRevision: 0,
            renewSequence: 1,
          },
          h.tokens.verifierA,
        );
        expect(renewRes.status, JSON.stringify(renewRes.body)).toBe(200);

        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        expect(bundleRes.body.sourceDigest).toBe(h.sourceDigest);
        expect(bundleRes.body.commitSha).toBe(h.commitSha);
        expect(bundleRes.body.treeSha).toBe(h.treeSha);
        expect((bundleRes.body.target as Record<string, unknown>).workAttempt).toBe(
          h.sourceAttempt,
        );

        // Run approved profile executor inside real sandbox boundary on retrieved bundle bytes.
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        expect(execOut.envelope.attestation.inputBundleDigest).toBe(bundleRes.body.bundleDigest);

        // Negative controls: wrong signing key (403) and tampered inputBundleDigest (409) must be rejected.
        const wrongKeyOut = await h.executeOnRetrievedBundle({
          claimed,
          bundle: bundleRes.body,
          signer: h.keys.verifierB,
        });
        const wrongKeyRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('premat-report-wrong-key'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...wrongKeyOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(wrongKeyRes.status, JSON.stringify(wrongKeyRes.body)).toBe(403);

        const tamperedRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('premat-report-tampered-bundle'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
            attestation: {
              ...execOut.envelope.attestation,
              inputBundleDigest: sha256('tampered-bundle-digest'),
            },
          },
          h.tokens.verifierA,
        );
        expect(tamperedRes.status, JSON.stringify(tamperedRes.body)).toBe(409);

        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('premat-report-pass'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);
        expect(reportRes.body.state).toBe('passed');

        const afterMeta = h.store.getSharedRun(tenant, h.runId)!;
        const recheck = afterMeta.coordination!.legacyVerificationRechecks![0]!;
        expect(recheck.state).toBe('review_ready');
        const reviewInvite = afterMeta.coordination!.invitations.find(
          (inv) =>
            inv.kind === 'review' &&
            inv.taskId === h.taskId &&
            inv.attempt === h.taskAttempt &&
            inv.state === 'active',
        );
        expect(reviewInvite).toBeDefined();
        expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();
        expect(canonicalCrewPayload(h.store.listReviewsForTask(h.taskId))).toBe(priorReviewBefore);
        expect(canonicalCrewPayload(afterMeta.coordination!.outcomes)).toBe(priorOutcomeBefore);
        expect(h.pullRequests).toHaveLength(0);
      },
    );

    it('materializes missing bundle from coordinator Git during verification_bundle_read on a needs_human at-cap recheck', async () => {
      const h = await openD3Harness(kind, {
        taskState: 'needs_human',
        taskAttempt: 2,
        reviewIterationCap: 2,
      });
      const execRes = await h.post(
        '/v1/factory/verification/recheck',
        h.recheckRequest(),
        h.tokens.operator,
      );
      expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);

      // Simulate missing verificationBundles metadata entry so readVerificationBundle takes needsMaterialize: true.
      const meta = h.store.getSharedRun(tenant, h.runId)!;
      meta.coordination!.verificationBundles = [];
      h.store.putSharedRun(meta);

      const claimed = await h.claimRecheckVerification('missing-bundle');
      const bundleRes = await h.post(
        '/v1/shared/verification-bundles/read',
        claimed.readArgs,
        h.tokens.verifierA,
      );
      expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
      expect(bundleRes.body.sourceDigest).toBe(h.sourceDigest);
      expect(bundleRes.body.commitSha).toBe(h.commitSha);
      expect(bundleRes.body.treeSha).toBe(h.treeSha);

      // Confirm coordinator persisted the materialized record.
      const matMeta = h.store.getSharedRun(tenant, h.runId)!;
      expect(
        matMeta.coordination!.verificationBundles?.some(
          (b) => b.transferKey === claimed.readArgs.transferKey,
        ),
      ).toBe(true);
    });

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'executes approved profile on coordinator-materialized missing bundle and reports pass -> review_ready',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind, {
          taskState: 'needs_human',
          taskAttempt: 2,
          reviewIterationCap: 2,
        });
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);

        // Simulate missing verificationBundles metadata entry so readVerificationBundle takes needsMaterialize: true.
        const meta = h.store.getSharedRun(tenant, h.runId)!;
        meta.coordination!.verificationBundles = [];
        h.store.putSharedRun(meta);

        const claimed = await h.claimRecheckVerification('missing-bundle-exec');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        expect(bundleRes.body.sourceDigest).toBe(h.sourceDigest);
        expect(bundleRes.body.commitSha).toBe(h.commitSha);
        expect(bundleRes.body.treeSha).toBe(h.treeSha);

        const matMeta = h.store.getSharedRun(tenant, h.runId)!;
        expect(
          matMeta.coordination!.verificationBundles?.some(
            (b) => b.transferKey === claimed.readArgs.transferKey,
          ),
        ).toBe(true);

        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        expect(execOut.envelope.attestation.inputBundleDigest).toBe(bundleRes.body.bundleDigest);

        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('missing-bundle-report-pass'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);
        expect(reportRes.body.state).toBe('passed');
        const afterMeta = h.store.getSharedRun(tenant, h.runId)!;
        expect(afterMeta.coordination!.legacyVerificationRechecks![0]!.state).toBe('review_ready');
      },
    );

    it('denies closed on missing/stale/failed/cleared recheck, policy drift, TOCTOU drift, mismatched pins, non-adjacent sourceAttempt, and wrong verifier lease', async () => {
      const h = await openD3Harness(kind);
      const execRes = await h.post(
        '/v1/factory/verification/recheck',
        h.recheckRequest(),
        h.tokens.operator,
      );
      expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
      const claimed = await h.claimRecheckVerification('denial');

      const readBundle = () =>
        h.post('/v1/shared/verification-bundles/read', claimed.readArgs, h.tokens.verifierA);

      // Baseline positive check.
      expect((await readBundle()).status).toBe(200);

      // Wrong verifier lease denied closed.
      const wrongVerifier = await h.post(
        '/v1/shared/verification-bundles/read',
        {
          ...claimed.readArgs,
          sessionId: h.sessionB.sessionId,
          sessionGeneration: h.sessionB.generation,
        },
        h.tokens.verifierB,
      );
      expect(wrongVerifier.status).toBe(409);

      const originalMeta = structuredClone(h.store.getSharedRun(tenant, h.runId)!);
      const restore = () => h.store.putSharedRun(structuredClone(originalMeta));

      // 1. Missing recheck (ordinary N+1 task reading N bundle denied closed).
      const mNoRecheck = structuredClone(originalMeta);
      mNoRecheck.coordination!.legacyVerificationRechecks = [];
      h.store.putSharedRun(mNoRecheck);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 2. Failed recheck denied closed.
      const mFailed = structuredClone(originalMeta);
      mFailed.coordination!.legacyVerificationRechecks![0]!.state = 'failed';
      h.store.putSharedRun(mFailed);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 3. Cleared recheck denied closed.
      const mCleared = structuredClone(originalMeta);
      mCleared.coordination!.legacyVerificationRechecks![0]!.state = 'cleared';
      h.store.putSharedRun(mCleared);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 4. Policy drift denied closed.
      const mPolicyDrift = structuredClone(originalMeta);
      mPolicyDrift.effectiveVerificationPolicy!.policyDigest = sha256('drifted-policy');
      h.store.putSharedRun(mPolicyDrift);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 5. Mismatched requiredChecksDigest denied closed.
      const mReqDigest = structuredClone(originalMeta);
      mReqDigest.coordination!.legacyVerificationRechecks![0]!.requiredChecksDigest =
        sha256('drifted-required-checks');
      h.store.putSharedRun(mReqDigest);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 6. Mismatched producer assignment id denied closed.
      const mProducer = structuredClone(originalMeta);
      mProducer.coordination!.legacyVerificationRechecks![0]!.priorProducerAssignmentId =
        'assign-wrong-producer';
      h.store.putSharedRun(mProducer);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 7. Mismatched sourceDigest denied closed.
      const mSourceDigest = structuredClone(originalMeta);
      mSourceDigest.coordination!.legacyVerificationRechecks![0]!.sourceDigest =
        sha256('wrong-source-digest');
      h.store.putSharedRun(mSourceDigest);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 8. Non-adjacent sourceAttempt (!== task.attempt - 1) denied closed.
      const mNonAdj = structuredClone(originalMeta);
      mNonAdj.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 0;
      h.store.putSharedRun(mNonAdj);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 9. TOCTOU drift during async bundle read denied closed.
      const resolveDiffSpy = vi
        .spyOn(
          h.poolInvites as unknown as {
            resolveActualDiffPathsFromRepo: (...args: unknown[]) => Promise<string[]>;
          },
          'resolveActualDiffPathsFromRepo',
        )
        .mockImplementationOnce(async () => {
          const drifted = h.store.getSharedRun(tenant, h.runId)!;
          drifted.coordination!.legacyVerificationRechecks![0]!.state = 'failed';
          h.store.putSharedRun(drifted);
          return ['src/feature.ts'];
        });
      const toctouRes = await readBundle();
      resolveDiffSpy.mockRestore();
      expect(toctouRes.status).toBe(409);
      restore();

      // 9b. Mismatched commitSha, originalProducerMemberId, priorReviewId, newer N+1 outcome, and quarantine denied closed.
      const mCommitSha = structuredClone(originalMeta);
      mCommitSha.coordination!.legacyVerificationRechecks![0]!.commitSha = 'f'.repeat(40);
      h.store.putSharedRun(mCommitSha);
      expect((await readBundle()).status).toBe(409);
      restore();

      const mProducerMember = structuredClone(originalMeta);
      mProducerMember.coordination!.legacyVerificationRechecks![0]!.originalProducerMemberId =
        'member-other';
      h.store.putSharedRun(mProducerMember);
      expect((await readBundle()).status).toBe(409);
      restore();

      const mPriorReview = structuredClone(originalMeta);
      mPriorReview.coordination!.legacyVerificationRechecks![0]!.priorReviewId = 'rev-other';
      h.store.putSharedRun(mPriorReview);
      expect((await readBundle()).status).toBe(409);
      restore();

      const mNewerOutcome = structuredClone(originalMeta);
      mNewerOutcome.coordination!.outcomes.push({
        ...mNewerOutcome.coordination!.outcomes[0]!,
        attempt: h.taskAttempt,
      });
      h.store.putSharedRun(mNewerOutcome);
      expect((await readBundle()).status).toBe(409);
      restore();

      const mQuarantine = structuredClone(originalMeta);
      mQuarantine.coordination!.quarantines.push({
        assignmentId: h.producerAssignmentId,
        reason: 'synthetic quarantine',
        quarantinedAt: h.clock.now().toISOString(),
      } as never);
      h.store.putSharedRun(mQuarantine);
      expect((await readBundle()).status).toBe(409);
      restore();

      // 9c. TOCTOU drift during missing-bundle coordinator materialization refuses to persist bundle record.
      const mMissing = structuredClone(originalMeta);
      mMissing.coordination!.verificationBundles = [];
      h.store.putSharedRun(mMissing);
      const materializeSpy = vi
        .spyOn(
          h.poolInvites as unknown as {
            readVerifiedCoordinatorCommitBundle: (...args: unknown[]) => Promise<unknown>;
          },
          'readVerifiedCoordinatorCommitBundle',
        )
        .mockImplementationOnce(async (...args: unknown[]) => {
          const orig = (
            PoolInvitesService.prototype as unknown as {
              readVerifiedCoordinatorCommitBundle: (...a: unknown[]) => Promise<unknown>;
            }
          ).readVerifiedCoordinatorCommitBundle;
          const result = await orig.apply(h.poolInvites, args);
          const drifted = h.store.getSharedRun(tenant, h.runId)!;
          drifted.coordination!.legacyVerificationRechecks![0]!.state = 'failed';
          h.store.putSharedRun(drifted);
          return result;
        });
      const matToctouRes = await readBundle();
      materializeSpy.mockRestore();
      expect(matToctouRes.status).toBe(409);
      expect(
        h.store.getSharedRun(tenant, h.runId)!.coordination!.verificationBundles ?? [],
      ).toHaveLength(0);
      restore();

      // 10. Ordinary non-recheck review bundle read remains unchanged (task.attempt === workAttempt, completed producer).
      const mOrdinary = structuredClone(originalMeta);
      mOrdinary.coordination!.legacyVerificationRechecks = [];
      const ordinaryProducer = mOrdinary.coordination!.assignments.find(
        (a) => a.assignmentId === h.producerAssignmentId,
      )!;
      ordinaryProducer.state = 'completed';
      h.store.putSharedRun(mOrdinary);
      const taskNow = h.store.getTask(tenant, h.taskId)!;
      h.store.updateTask({ ...taskNow, state: 'completed', attempt: h.sourceAttempt });
      const ordinaryRes = await readBundle();
      expect(ordinaryRes.status, JSON.stringify(ordinaryRes.body)).toBe(200);
      expect(ordinaryRes.body.sourceDigest).toBe(h.sourceDigest);

      // 11. Direct matcher controls for exact adjacency and safe-integer attempts (activeRecheckForTask & boundActiveRecheckForCandidate).
      const mAdjCheck = structuredClone(originalMeta);
      const taskRef = h.store.getTask(tenant, h.taskId)!;
      const validTask = { ...taskRef, state: 'blocked' as const, attempt: h.taskAttempt };
      expect(activeRecheckForTask(mAdjCheck, validTask)).toBeDefined();
      expect(activeRecheckForTask(mAdjCheck, { ...validTask, attempt: 0 })).toBeUndefined();
      expect(activeRecheckForTask(mAdjCheck, { ...validTask, attempt: 1.5 })).toBeUndefined();
      mAdjCheck.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 0;
      expect(activeRecheckForTask(mAdjCheck, validTask)).toBeUndefined();
      expect(
        boundActiveRecheckForCandidate({
          metadata: mAdjCheck,
          task: validTask,
          target: claimed.job.target as Extract<typeof claimed.job.target, { kind: 'candidate' }>,
          policyDigest: h.policy.policyDigest,
        }),
      ).toBeUndefined();
      mAdjCheck.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 1.5;
      expect(activeRecheckForTask(mAdjCheck, validTask)).toBeUndefined();
    });
  },
);

describe.each(['memory', 'sqlite'] as const)(
  'D3 transport Card 2: turnkey review, publication recovery, and integrated QA (%s)',
  (kind) => {
    it('enforces exact-adjacency sourceAttempt in schemas, activeOrClearedRecheckForTask, and WorktreeSlotPool', async () => {
      const ajv = new Ajv({ strict: false });
      const execSchema = {
        $defs: sharedSchemaDefinitions,
        $ref: '#/$defs/ExecutionAssignment',
      };
      const validateExec = ajv.compile(execSchema);
      const baseExec = {
        assignmentId: 'assign-1',
        kind: 'review',
        runId: 'run-1',
        taskId: 'task-1',
        attempt: 2,
        memberId: 'mem-1',
        sessionId: 'sess-1',
        generation: 1,
        workspaceId: 'ws-1',
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
        token: 't'.repeat(43),
        leaseRevision: 0,
        processInstanceId: 'proc-1',
        progressSequence: 0,
        noProgressDeadlineAt: '2099-01-01T00:00:00.000Z',
        continuousDeadlineAt: '2099-01-01T00:00:00.000Z',
        renewBy: '2099-01-01T00:00:00.000Z',
        requiredChecks: [],
        context: 'review context',
        artifacts: [],
        sourceDigest: sha256('src'),
      };
      expect(validateExec(baseExec), JSON.stringify(validateExec.errors)).toBe(true);
      expect(validateExec({ ...baseExec, sourceAttempt: 1 })).toBe(true);
      expect(validateExec({ ...baseExec, sourceAttempt: -1 })).toBe(false);
      expect(validateExec({ ...baseExec, sourceAttempt: 1.5 })).toBe(false);

      const pubOutputSchema = poolInviteContract.publication.outputSchema;
      const basePending = {
        publications: [
          {
            runId: 'run-1',
            taskId: 'task-1',
            attempt: 2,
            sourceDigest: sha256('src'),
            baseSha: 'a'.repeat(40),
            reviewedSha: 'b'.repeat(40),
            artifacts: [],
          },
        ],
      };
      expect(Value.Check(pubOutputSchema, basePending)).toBe(true);
      expect(
        Value.Check(pubOutputSchema, {
          publications: [{ ...basePending.publications[0]!, sourceAttempt: 1 }],
        }),
      ).toBe(true);
      expect(
        Value.Check(pubOutputSchema, {
          publications: [{ ...basePending.publications[0]!, sourceAttempt: -1 }],
        }),
      ).toBe(false);
      expect(
        Value.Check(pubOutputSchema, {
          publications: [{ ...basePending.publications[0]!, sourceAttempt: 1.5 }],
        }),
      ).toBe(false);

      // Direct WorktreeSlotPool check: fresh host with remote containing ONLY attempt-N (1).
      const h = await openD3Harness(kind);
      const poolHome = makeTempDir('postbox-d3-slotpool-');
      const poolStoreAttempts = new Map<string, unknown>();
      const savedRuns = new Map<string, unknown>();
      const pool = new WorktreeSlotPool({
        postboxHome: poolHome,
        maxSlots: 1,
        store: {
          getRun: (id) => savedRuns.get(`${id.tenantId}:${id.runId}`) as never,
          saveRun: (state) => void savedRuns.set(`${state.tenantId}:${state.crewRunId}`, state),
          getAttempt: (id) =>
            poolStoreAttempts.get(`${id.tenantId}:${id.runId}:${id.taskId}:${id.attempt}`) as never,
          saveAttempt: (rec) =>
            void poolStoreAttempts.set(
              `${rec.tenantId}:${rec.crewRunId}:${rec.taskId}:${rec.attempt}`,
              rec,
            ),
        },
      });
      await pool.prepareRun({
        tenantId: tenant,
        runId: h.runId,
        repoScope: 'owner/repo',
        remoteUrl: h.bareDir,
        baseBranch: 'main',
      });

      // Non-adjacent / invalid sourceAttempt must be rejected closed.
      for (const bad of [0, 2, 3, -1, 1.5]) {
        await expect(
          pool.claimReview({
            tenantId: tenant,
            runId: h.runId,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceAttempt: bad,
            baseSha: h.baseSha,
            reviewedSha: h.commitSha,
          } as never),
        ).rejects.toThrow(/sourceAttempt/i);
      }

      // Push a new candidate commit to a1 ONLY *after* prepareRun so it is NOT in the local clone cache.
      writeFileSync(join(h.workDir, 'late-d3.txt'), 'pushed after prepareRun\n', 'utf8');
      git(h.workDir, ['add', 'late-d3.txt']);
      git(h.workDir, ['commit', '-m', 'Late candidate commit on a1 only']);
      const lateCommitSha = git(h.workDir, ['rev-parse', 'HEAD']);
      const lateTaskId = 'task-d3-late';
      git(h.workDir, [
        'push',
        'origin',
        `${lateCommitSha}:refs/heads/postbox/${h.runId}/${lateTaskId}/a${h.sourceAttempt}`,
      ]);

      // Omitting sourceAttempt tries to fetch a2 and MUST NOT fall back to a1.
      await expect(
        pool.claimReview({
          tenantId: tenant,
          runId: h.runId,
          taskId: lateTaskId,
          attempt: h.taskAttempt,
          baseSha: h.baseSha,
          reviewedSha: lateCommitSha,
        }),
      ).rejects.toThrow();
      expect(poolStoreAttempts.has(`${tenant}:${h.runId}:${lateTaskId}:${h.taskAttempt}`)).toBe(
        false,
      );

      // Valid sourceAttempt: N fetches a1 directly and creates ZERO synthetic N+1 row in pool store.
      const slot = await pool.claimReview({
        tenantId: tenant,
        runId: h.runId,
        taskId: lateTaskId,
        attempt: h.taskAttempt,
        sourceAttempt: h.sourceAttempt,
        baseSha: h.baseSha,
        reviewedSha: lateCommitSha,
      } as never);
      expect(slot.attempt).toBe(h.taskAttempt);
      expect(poolStoreAttempts.has(`${tenant}:${h.runId}:${lateTaskId}:${h.sourceAttempt}`)).toBe(
        true,
      );
      expect(poolStoreAttempts.has(`${tenant}:${h.runId}:${lateTaskId}:${h.taskAttempt}`)).toBe(
        false,
      );
      await pool.release(slot);

      // activeOrClearedRecheckForTask enforces exact adjacency and safe-integer attempts.
      const execRes = await h.post(
        '/v1/factory/verification/recheck',
        h.recheckRequest(),
        h.tokens.operator,
      );
      expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
      const meta = structuredClone(h.store.getSharedRun(tenant, h.runId)!);
      const taskRef = h.store.getTask(tenant, h.taskId)!;
      expect(activeOrClearedRecheckForTask(meta, taskRef)).toBeDefined();
      expect(activeOrClearedRecheckForTask(meta, { ...taskRef, attempt: 1.5 })).toBeUndefined();
      meta.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 0;
      expect(activeOrClearedRecheckForTask(meta, taskRef)).toBeUndefined();
      meta.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 1.5;
      expect(activeOrClearedRecheckForTask(meta, taskRef)).toBeUndefined();
    });

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'runs full D3 E2E: confirmed recheck -> real verifier -> fresh turnkey reviewer SHIP -> publication confirm -> integrated QA_PASS -> one simulated PR',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);
        const priorReviewBefore = canonicalCrewPayload(h.store.listReviewsForTask(h.taskId));
        const priorOutcomeBefore = canonicalCrewPayload(
          h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes,
        );

        // 1. Confirmed D3 recheck + real verifier bundle retrieval + trusted sandbox execution -> review_ready.
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        const claimed = await h.claimRecheckVerification('e2e-rev');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('e2e-rev-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);
        expect(reportRes.body.state).toBe('passed');
        expect(
          h.store.getSharedRun(tenant, h.runId)!.coordination!.legacyVerificationRechecks![0]!
            .state,
        ).toBe('review_ready');

        // 2. Fresh independent turnkey reviewer (empty postboxHome, zero local commit cache; remote has ONLY attempt-N).
        let reviewerCheckedCommit = '';
        const { runner: reviewer } = await h.makeTurnkeyRunner({
          name: 'fresh-rev',
          role: 'reviewer',
          token: h.tokens.reviewer,
          workspaceId: 'ws-rev',
          driver: h.fakeDriver(async ({ cwd }) => {
            reviewerCheckedCommit = git(cwd, ['rev-parse', 'HEAD']);
            return {
              kind: 'completed',
              sessionId: null,
              outcome: {
                decision: 'SHIP',
                feedback: 'Independent fresh reviewer verified unchanged D3 candidate.',
              },
            };
          }),
        });
        await reviewer.step();
        await reviewer.settle();

        expect(reviewerCheckedCommit, JSON.stringify(reviewer.events)).toBe(h.commitSha);
        const afterShipMeta = h.store.getSharedRun(tenant, h.runId)!;
        expect(afterShipMeta.coordination!.legacyVerificationRechecks![0]!.state).toBe('cleared');
        expect(h.store.getTask(tenant, h.taskId)?.state).toBe('completed');
        expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();
        const sourceGitAfterShip = h.store.getTaskAttemptGit(
          tenant,
          h.runId,
          h.taskId,
          h.sourceAttempt,
        );
        expect(sourceGitAfterShip?.reviewedSha).toBe(h.commitSha);
        expect(sourceGitAfterShip?.integratedSha).toBe(h.commitSha);
        expect(h.pullRequests).toHaveLength(0);

        // Prior N review and outcome remain completely immutable.
        const reviews = h.store.listReviewsForTask(h.taskId);
        expect(reviews.find((r) => r.id === h.priorReviewId)?.decision).toBe('NEEDS_WORK');
        expect(reviews.some((r) => r.attempt === h.taskAttempt && r.decision === 'SHIP')).toBe(
          true,
        );
        expect(
          canonicalCrewPayload(
            afterShipMeta.coordination!.outcomes.filter((o) => o.attempt === h.sourceAttempt),
          ),
        ).toBe(priorOutcomeBefore);
        expect(afterShipMeta.coordination!.outcomes.some((o) => o.attempt === h.taskAttempt)).toBe(
          false,
        );
        expect(priorReviewBefore).toContain(h.priorReviewId);

        // 3. Coordinator reconcile starts mandatory QA stage (NO premature PR before QA pass).
        const recon1 = await h.post(
          '/v1/shared/reconcile',
          { ...envelope('e2e-recon-1'), runId: h.runId },
          h.tokens.operator,
        );
        expect(recon1.status, JSON.stringify(recon1.body)).toBe(200);
        expect(h.pullRequests).toHaveLength(0);

        // 4. Fresh independent QA runner claims QA assignment, requests QA verification job via QA_BLOCKED_VERIFICATION, then after real verifier passes, reports QA_PASS.
        let qaTurns = 0;
        const { runner: qaRunner } = await h.makeTurnkeyRunner({
          name: 'fresh-qa',
          role: 'qa',
          token: h.tokens.qa,
          workspaceId: 'ws-qa',
          driver: h.fakeDriver(async ({ cwd }) => {
            expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(h.commitSha);
            qaTurns += 1;
            if (qaTurns === 1) {
              return {
                kind: 'completed',
                sessionId: null,
                outcome: {
                  verdict: 'QA_BLOCKED_VERIFICATION',
                  summary: 'Integrated QA verification check must run on trusted verifier.',
                  criteriaChecks: [
                    { criterion: 'D3 candidate integrated', passed: true, evidence: 'checked out' },
                  ],
                  commandEvidence: [],
                  findings: [],
                  unavailableCheckIds: [QA_CHECK_ID],
                },
              };
            }
            return {
              kind: 'completed',
              sessionId: null,
              outcome: {
                verdict: 'QA_PASS',
                summary: 'Fresh integrated QA passed for exact commit and tree.',
                criteriaChecks: [
                  { criterion: 'D3 candidate integrated', passed: true, evidence: 'verified' },
                ],
                commandEvidence: [
                  { command: 'git rev-parse HEAD', exitCode: 0, evidence: h.commitSha },
                ],
                findings: [],
              },
            };
          }),
        });
        await qaRunner.step();
        await qaRunner.settle();

        const preQaMeta = h.store.getSharedRun(tenant, h.runId)!;
        const qaJobs = (preQaMeta.coordination!.verificationJobs ?? []).filter(
          (j) => j.stage === 'qa',
        );
        expect(qaJobs.length, JSON.stringify(qaRunner.events)).toBeGreaterThanOrEqual(1);
        expect(h.pullRequests).toHaveLength(0);

        // Execute real QA-stage verification job on exact integrated commit/tree.
        const qaClaimed = await h.claimRecheckVerification('e2e-qa-verif');
        const qaBundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          qaClaimed.readArgs,
          h.tokens.verifierA,
        );
        expect(qaBundleRes.status, JSON.stringify(qaBundleRes.body)).toBe(200);
        const qaExecOut = await executeApprovedVerificationProfile({
          manifest: h.manifests.qa,
          registry: h.registry,
          scratchBaseDir: h.scratchBase,
          checkoutRoots: [h.workDir],
          now: () => h.clock.now(),
          ttlMs: 120_000,
          attestationSigner: {
            keyId: h.keys.verifierA.keyId,
            privateKeyPem: h.keys.verifierA.privateKeyPem,
          },
          job: {
            jobId: qaClaimed.job.jobId,
            generation: qaClaimed.gen.generation,
            leaseId: qaClaimed.gen.leaseId,
            token: qaClaimed.token,
            claimNonce: qaClaimed.claimNonce,
            stage: qaClaimed.job.stage,
            target: qaClaimed.job.target,
            policyDigest: qaClaimed.job.policyDigest,
            inputDigest: qaClaimed.job.inputDigest,
            requiredChecksDigest: qaClaimed.job.requiredChecksDigest,
            profileDigest: qaClaimed.job.profileDigest,
            inputsDigest: qaClaimed.job.inputsDigest,
            environmentId: qaClaimed.gen.environmentId,
            transferKey: qaClaimed.readArgs.transferKey,
          },
          bundle: qaBundleRes.body as never,
        });
        expect(qaExecOut.envelope.result.outcome).toBe('pass');
        const qaReportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('e2e-qa-verif-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: qaClaimed.gen.processInstanceId,
            ...qaExecOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(qaReportRes.status, JSON.stringify(qaReportRes.body)).toBe(200);
        expect(qaReportRes.body.state).toBe('passed');

        // Reconcile after QA verification passes; fresh QA runner claims and submits QA_PASS.
        const recon2 = await h.post(
          '/v1/shared/reconcile',
          { ...envelope('e2e-recon-2'), runId: h.runId },
          h.tokens.operator,
        );
        expect(recon2.status, JSON.stringify(recon2.body)).toBe(200);
        await qaRunner.step();
        await qaRunner.settle();

        // Final reconcile delivers EXACTLY ONE simulated delivery PR and completes the run.
        const recon3 = await h.post(
          '/v1/shared/reconcile',
          { ...envelope('e2e-recon-3'), runId: h.runId },
          h.tokens.operator,
        );
        expect(recon3.status, JSON.stringify(recon3.body)).toBe(200);
        expect(h.pullRequests, JSON.stringify(qaRunner.events)).toHaveLength(1);
        expect(h.pullRequests[0]!.headSha).toBe(h.commitSha);
        expect(h.store.getCrewRun(tenant, h.runId)?.state).toBe('done');
      },
    );

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'recovers interrupted D3 publication after SHIP + intent (including SQLite reopen) via fresh runner reconcilePublications with zero synthetic N+1 pins',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);

        // 1. Real D3 verification pass -> review_ready.
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        const claimed = await h.claimRecheckVerification('recov-verif');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('recov-verif-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);

        // 2. Register reviewer host, claim N+1 review assignment (assert sourceAttempt === N),
        //    record durable intent + submit SHIP, then interrupt BEFORE confirm.
        const regRev = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('recov-reg-rev'),
            scopeId: 'scope',
            hostId: 'host-recov-rev',
            agentId: 'agent-recov-rev',
            bootId: 'boot-recov-rev-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(regRev.status, JSON.stringify(regRev.body)).toBe(200);
        const revSession = regRev.body as { sessionId: string; generation: number };
        const inbox = await h.post(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'recov-rev-inbox',
            scopeId: 'scope',
            sessionId: revSession.sessionId,
            generation: revSession.generation,
            role: 'reviewer',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.reviewer,
        );
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>).find(
          (i) => i.kind === 'review_available' && i.taskId === h.taskId,
        )!;
        expect(inv, JSON.stringify(inbox.body)).toBeDefined();

        const claimRes = await h.post(
          '/v1/shared/claims',
          {
            ...envelope('recov-rev-claim'),
            runId: h.runId,
            sessionId: revSession.sessionId,
            generation: revSession.generation,
            processInstanceId: 'proc-recov-rev-1',
            kind: 'review',
            taskId: h.taskId,
            expectedAttempt: h.taskAttempt,
            expectedSourceDigest: h.sourceDigest,
            invitationMessageId: inv.messageId,
          },
          h.tokens.reviewer,
        );
        expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);
        expect(claimRes.body.sourceAttempt).toBe(h.sourceAttempt);
        expect(claimRes.body.attempt).toBe(h.taskAttempt);

        // Record durable publication intent at N+1.
        const intentRes = await h.post(
          '/v1/shared/pool-publication',
          {
            ...envelope('recov-pub-intent'),
            action: 'intent',
            scopeId: 'scope',
            runId: h.runId,
            sessionId: revSession.sessionId,
            generation: revSession.generation,
            assignmentId: claimRes.body.assignmentId,
            processInstanceId: 'proc-recov-rev-1',
            token: claimRes.body.token,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            baseSha: h.baseSha,
            reviewedSha: h.commitSha,
          },
          h.tokens.reviewer,
        );
        expect(intentRes.status, JSON.stringify(intentRes.body)).toBe(200);
        expect(intentRes.body.state).toBe('intent');
        expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();

        // Submit SHIP review through supported API (interrupted before git integration & confirm).
        const shipRes = await h.post(
          '/v1/shared/reviews',
          {
            ...envelope('recov-rev-ship'),
            runId: h.runId,
            sessionId: revSession.sessionId,
            generation: revSession.generation,
            assignmentId: claimRes.body.assignmentId,
            processInstanceId: 'proc-recov-rev-1',
            token: claimRes.body.token,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            decision: 'SHIP',
            feedback: 'Verified candidate before interrupted publication.',
            evidenceDigest: h.evidenceDigest,
          },
          h.tokens.reviewer,
        );
        expect(shipRes.status, JSON.stringify(shipRes.body)).toBe(200);
        expect(
          h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.sourceAttempt)?.integratedSha,
        ).toBeNull();
        expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();

        // 3. Reopen coordinator on SQLite to prove durable persisted publication recovery.
        const reopened = kind === 'sqlite' ? await h.reopenCoordinator() : undefined;
        const activeBaseUrl = reopened?.baseUrl ?? h.baseUrl;

        // Pending publication emits sourceAttempt === N.
        const freshReg = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('recov-reg-fresh'),
            scopeId: 'scope',
            hostId: 'host-recov-fresh',
            agentId: 'agent-recov-fresh',
            bootId: 'boot-recov-fresh-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(freshReg.status, JSON.stringify(freshReg.body)).toBe(200);
        const pendingRes = await h.post(
          '/v1/shared/pool-publication',
          {
            ...envelope('recov-pub-pending'),
            action: 'pending',
            scopeId: 'scope',
            sessionId: freshReg.body.sessionId,
            generation: freshReg.body.generation,
          },
          h.tokens.reviewer,
        );
        expect(pendingRes.status, JSON.stringify(pendingRes.body)).toBe(200);
        const pendingItems = pendingRes.body.publications as Array<Record<string, unknown>>;
        expect(pendingItems).toHaveLength(1);
        expect(pendingItems[0]!.attempt).toBe(h.taskAttempt);
        expect(pendingItems[0]!.sourceAttempt).toBe(h.sourceAttempt);

        // 4. Fresh runner reconciles pending publication (no local commit cache, remote has ONLY attempt-N).
        const { runner: recoveryRunner } = await h.makeTurnkeyRunner({
          name: 'recov-runner',
          role: 'reviewer',
          token: h.tokens.reviewer,
          workspaceId: 'ws-rev',
          coordinatorUrl: activeBaseUrl,
          driver: h.fakeDriver(async () => {
            throw new Error('driver must not run during publication recovery');
          }),
        });
        await recoveryRunner.step();
        await recoveryRunner.settle();

        const activeStore = reopened?.store ?? h.store;
        expect(
          activeStore.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt),
        ).toBeUndefined();
        expect(
          activeStore.getTaskAttemptGit(tenant, h.runId, h.taskId, h.sourceAttempt)?.integratedSha,
        ).toBe(h.commitSha);
        expect(h.pullRequests).toHaveLength(0);

        // Replay confirm is idempotent with zero duplicate effects.
        const replayRes = await h.post(
          '/v1/shared/pool-publication',
          {
            ...envelope('recov-pub-confirm-replay'),
            action: 'confirm',
            scopeId: 'scope',
            sessionId: freshReg.body.sessionId,
            generation: freshReg.body.generation,
            runId: h.runId,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            reviewedSha: h.commitSha,
            integratedSha: h.commitSha,
          },
          h.tokens.reviewer,
        );
        expect(replayRes.status, JSON.stringify(replayRes.body)).toBe(200);
        expect(replayRes.body.state).toBe('published');
        expect(replayRes.body.integratedSha).toBe(h.commitSha);
        expect(
          activeStore.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt),
        ).toBeUndefined();
      },
    );

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'routes BLOCKED_VERIFICATION review submission using sourceAttempt N (blockReviewAsync)',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        const claimed = await h.claimRecheckVerification('block-verif');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('block-verif-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);

        const regRev = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('block-reg-rev'),
            scopeId: 'scope',
            hostId: 'host-block-rev',
            agentId: 'agent-block-rev',
            bootId: 'boot-block-rev-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(regRev.status, JSON.stringify(regRev.body)).toBe(200);
        const inbox = await h.post(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'block-rev-inbox',
            scopeId: 'scope',
            sessionId: regRev.body.sessionId,
            generation: regRev.body.generation,
            role: 'reviewer',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.reviewer,
        );
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        expect(inv, JSON.stringify(inbox.body)).toBeDefined();
        const claimRes = await h.post(
          '/v1/shared/claims',
          {
            ...envelope('block-rev-claim'),
            runId: h.runId,
            sessionId: regRev.body.sessionId,
            generation: regRev.body.generation,
            processInstanceId: 'proc-block-rev-1',
            kind: 'review',
            taskId: h.taskId,
            expectedAttempt: h.taskAttempt,
            expectedSourceDigest: h.sourceDigest,
            invitationMessageId: inv.messageId,
          },
          h.tokens.reviewer,
        );
        expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);

        const blockRes = await h.post(
          '/v1/shared/reviews',
          {
            ...envelope('block-rev-submit'),
            runId: h.runId,
            sessionId: regRev.body.sessionId,
            generation: regRev.body.generation,
            assignmentId: claimRes.body.assignmentId,
            processInstanceId: 'proc-block-rev-1',
            token: claimRes.body.token,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Required review check temporarily unavailable on reviewer host.',
            evidenceDigest: h.evidenceDigest,
            unavailableCheckIds: [REVIEW_CHECK_ID],
          },
          h.tokens.reviewer,
        );
        expect(blockRes.status, JSON.stringify(blockRes.body)).toBe(200);
        expect(h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt)).toBeUndefined();
      },
    );

    it('denies closed on invalid boundRecheckForTaskReview bindings and omits sourceAttempt on ordinary non-recheck reviews and pending publications', async () => {
      const h = await openD3Harness(kind);
      const execRes = await h.post(
        '/v1/factory/verification/recheck',
        h.recheckRequest(),
        h.tokens.operator,
      );
      expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);

      // Move seeded recheck to review_ready strictly to exercise boundRecheckForTaskReview pure denial controls.
      const baseMeta = structuredClone(h.store.getSharedRun(tenant, h.runId)!);
      const baseTask = h.store.getTask(tenant, h.taskId)!;
      baseMeta.coordination!.legacyVerificationRechecks![0]!.state = 'review_ready';
      expect(
        boundRecheckForTaskReview({ metadata: baseMeta, task: baseTask, mode: 'review_ready' }),
      ).toBeDefined();
      expect(
        boundRecheckForTaskReview({ metadata: baseMeta, task: baseTask, mode: 'cleared' }),
      ).toBeUndefined();

      // 1. Wrong task state.
      expect(
        boundRecheckForTaskReview({
          metadata: baseMeta,
          task: { ...baseTask, state: 'completed' },
          mode: 'review_ready',
        }),
      ).toBeUndefined();
      // 2. Non-adjacent sourceAttempt.
      const mAdj = structuredClone(baseMeta);
      mAdj.coordination!.legacyVerificationRechecks![0]!.sourceAttempt = 0;
      expect(
        boundRecheckForTaskReview({ metadata: mAdj, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      // 3. Duplicate matching rechecks.
      const mDup = structuredClone(baseMeta);
      mDup.coordination!.legacyVerificationRechecks!.push(
        structuredClone(mDup.coordination!.legacyVerificationRechecks![0]!),
      );
      expect(
        boundRecheckForTaskReview({ metadata: mDup, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      // 4. Cleared without clearedByReviewId.
      const mClearedMissing = structuredClone(baseMeta);
      mClearedMissing.coordination!.legacyVerificationRechecks![0]!.state = 'cleared';
      delete mClearedMissing.coordination!.legacyVerificationRechecks![0]!.clearedByReviewId;
      expect(
        boundRecheckForTaskReview({
          metadata: mClearedMissing,
          task: { ...baseTask, state: 'completed' },
          mode: 'cleared',
        }),
      ).toBeUndefined();
      // 5. Outcome present at task.attempt (N+1).
      const mNewOutcome = structuredClone(baseMeta);
      mNewOutcome.coordination!.outcomes.push({
        ...structuredClone(mNewOutcome.coordination!.outcomes[0]!),
        attempt: h.taskAttempt,
      });
      expect(
        boundRecheckForTaskReview({ metadata: mNewOutcome, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      // 6. Prior producer not fenced.
      const mProducer = structuredClone(baseMeta);
      mProducer.coordination!.assignments.find(
        (a) =>
          a.assignmentId ===
          mProducer.coordination!.legacyVerificationRechecks![0]!.priorProducerAssignmentId,
      )!.state = 'completed';
      expect(
        boundRecheckForTaskReview({ metadata: mProducer, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      // 7. Quarantine on task assignment.
      const mQuar = structuredClone(baseMeta);
      mQuar.coordination!.quarantines.push({
        assignmentId: mQuar.coordination!.legacyVerificationRechecks![0]!.priorProducerAssignmentId,
        scopeId: 'scope',
        poolId: 'pool-worker',
        hostId: 'host-worker-1',
        workspaceId: 'ws-worker-1',
        reason: 'quarantined',
      });
      expect(
        boundRecheckForTaskReview({ metadata: mQuar, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      // 8a. Drifted SHA / tree / requiredChecksDigest pins on recheck record.
      for (const mutate of [
        (
          r: typeof baseMeta.coordination extends infer C
            ? C extends { legacyVerificationRechecks?: Array<infer R> }
              ? R
              : never
            : never,
        ) => {
          r.baseSha = h.commitSha;
        },
        (
          r: typeof baseMeta.coordination extends infer C
            ? C extends { legacyVerificationRechecks?: Array<infer R> }
              ? R
              : never
            : never,
        ) => {
          r.commitSha = h.baseSha;
        },
        (
          r: typeof baseMeta.coordination extends infer C
            ? C extends { legacyVerificationRechecks?: Array<infer R> }
              ? R
              : never
            : never,
        ) => {
          r.treeSha = 'a'.repeat(40);
        },
        (
          r: typeof baseMeta.coordination extends infer C
            ? C extends { legacyVerificationRechecks?: Array<infer R> }
              ? R
              : never
            : never,
        ) => {
          r.requiredChecksDigest = sha256('drifted-checks');
        },
      ]) {
        const mPin = structuredClone(baseMeta);
        mutate(mPin.coordination!.legacyVerificationRechecks![0]!);
        expect(
          boundRecheckForTaskReview({ metadata: mPin, task: baseTask, mode: 'review_ready' }),
        ).toBeUndefined();
      }
      // 8. Mismatched priorReviewId / policyDigest.
      const mRev = structuredClone(baseMeta);
      mRev.coordination!.legacyVerificationRechecks![0]!.priorReviewId = 'rev-other';
      expect(
        boundRecheckForTaskReview({ metadata: mRev, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();
      const mPol = structuredClone(baseMeta);
      mPol.effectiveVerificationPolicy = {
        ...mPol.effectiveVerificationPolicy!,
        policyDigest: sha256('drifted-policy'),
      };
      expect(
        boundRecheckForTaskReview({ metadata: mPol, task: baseTask, mode: 'review_ready' }),
      ).toBeUndefined();

      // Ordinary non-recheck isolation: review claim and pending publication strictly OMIT sourceAttempt.
      const hOrd = await openD3Harness(kind);
      const ordAttempt = hOrd.taskAttempt;
      const ordMeta = structuredClone(hOrd.store.getSharedRun(tenant, hOrd.runId)!);
      ordMeta.coordination!.legacyVerificationRechecks = [];
      ordMeta.effectiveVerificationPolicy = undefined;
      ordMeta.coordination!.reviewBindings = [];
      const ordProd = ordMeta.coordination!.assignments.find(
        (a) => a.kind === 'work' && a.taskId === hOrd.taskId,
      )!;
      ordProd.state = 'completed';
      ordProd.attempt = ordAttempt;
      const ordOutcome = ordMeta.coordination!.outcomes.find((o) => o.taskId === hOrd.taskId)!;
      ordOutcome.attempt = ordAttempt;
      const ordTask = hOrd.store.getTask(tenant, hOrd.taskId)!;
      hOrd.store.updateTask({ ...ordTask, state: 'completed', attempt: ordAttempt });
      const ordInv = ordMeta.coordination!.invitations.find((i) => i.kind === 'review');
      if (ordInv) ordInv.state = 'retired';
      ordMeta.coordination!.invitations.push({
        messageId: 'inv-ord-rev-1',
        mailboxActorId: 'actor-ord-rev',
        kind: 'review',
        state: 'active',
        eligibilityGeneration: ++ordMeta.coordination!.invitationGeneration,
        taskId: hOrd.taskId,
        attempt: ordAttempt,
        sourceDigest: hOrd.sourceDigest,
        checksDigest: hOrd.checksDigest,
      });
      hOrd.store.putSharedRun(ordMeta);

      const ordReg = await hOrd.post(
        '/v1/shared/hosts/register',
        {
          ...envelope('ord-reg-rev'),
          scopeId: 'scope',
          hostId: 'host-ord-rev',
          agentId: 'agent-ord-rev',
          bootId: 'boot-ord-rev-1',
          runnerType: 'cli',
          provider: 'codex',
          roles: ['reviewer'],
          capabilities: ['typescript', VERIF_CAP],
          workspaceIds: ['ws-rev'],
          maxConcurrent: 1,
        },
        hOrd.tokens.reviewer,
      );
      expect(ordReg.status, JSON.stringify(ordReg.body)).toBe(200);
      const ordClaim = await hOrd.post(
        '/v1/shared/claims',
        {
          ...envelope('ord-claim-rev'),
          runId: hOrd.runId,
          sessionId: ordReg.body.sessionId,
          generation: ordReg.body.generation,
          processInstanceId: 'proc-ord-rev-1',
          kind: 'review',
          taskId: hOrd.taskId,
          expectedAttempt: ordAttempt,
          expectedSourceDigest: hOrd.sourceDigest,
          invitationMessageId: 'inv-ord-rev-1',
        },
        hOrd.tokens.reviewer,
      );
      expect(ordClaim.status, JSON.stringify(ordClaim.body)).toBe(200);
      expect('sourceAttempt' in ordClaim.body).toBe(false);

      const ordIntent = await hOrd.post(
        '/v1/shared/pool-publication',
        {
          ...envelope('ord-pub-intent'),
          action: 'intent',
          scopeId: 'scope',
          runId: hOrd.runId,
          sessionId: ordReg.body.sessionId,
          generation: ordReg.body.generation,
          assignmentId: ordClaim.body.assignmentId,
          processInstanceId: 'proc-ord-rev-1',
          token: ordClaim.body.token,
          taskId: hOrd.taskId,
          attempt: ordAttempt,
          sourceDigest: hOrd.sourceDigest,
          baseSha: hOrd.baseSha,
          reviewedSha: hOrd.commitSha,
        },
        hOrd.tokens.reviewer,
      );
      expect(ordIntent.status, JSON.stringify(ordIntent.body)).toBe(200);
      const ordShip = await hOrd.post(
        '/v1/shared/reviews',
        {
          ...envelope('ord-rev-ship'),
          runId: hOrd.runId,
          sessionId: ordReg.body.sessionId,
          generation: ordReg.body.generation,
          assignmentId: ordClaim.body.assignmentId,
          processInstanceId: 'proc-ord-rev-1',
          token: ordClaim.body.token,
          taskId: hOrd.taskId,
          attempt: ordAttempt,
          sourceDigest: hOrd.sourceDigest,
          decision: 'SHIP',
          feedback: 'Ordinary non-recheck SHIP.',
          evidenceDigest: hOrd.evidenceDigest,
        },
        hOrd.tokens.reviewer,
      );
      expect(ordShip.status, JSON.stringify(ordShip.body)).toBe(200);
      const ordPending = await hOrd.post(
        '/v1/shared/pool-publication',
        {
          ...envelope('ord-pub-pending'),
          action: 'pending',
          scopeId: 'scope',
          sessionId: ordReg.body.sessionId,
          generation: ordReg.body.generation,
        },
        hOrd.tokens.reviewer,
      );
      expect(ordPending.status, JSON.stringify(ordPending.body)).toBe(200);
      const ordItems = ordPending.body.publications as Array<Record<string, unknown>>;
      expect(ordItems).toHaveLength(1);
      expect('sourceAttempt' in ordItems[0]!).toBe(false);
    });

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'denies pending, confirm, conflict, and delivery/dependency acceptance when any cleared recheck pin drifts (baseSha, commitSha, treeSha, requiredChecksDigest)',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);

        // Real D3 recheck -> real verifier execution -> review_ready -> claim -> intent -> SHIP.
        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        const claimed = await h.claimRecheckVerification('pin-drift-verif');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('pin-drift-verif-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);
        expect(reportRes.body.state).toBe('passed');

        const revReg = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('pin-drift-rev-reg'),
            scopeId: 'scope',
            hostId: 'host-pin-drift-rev',
            agentId: 'agent-pin-drift-rev',
            bootId: 'boot-pin-drift-rev-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(revReg.status, JSON.stringify(revReg.body)).toBe(200);
        const inbox = await h.post(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'pin-drift-rev-inbox',
            scopeId: 'scope',
            sessionId: revReg.body.sessionId,
            generation: revReg.body.generation,
            role: 'reviewer',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.reviewer,
        );
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>).find(
          (i) => i.kind === 'review_available' && i.taskId === h.taskId,
        )!;
        expect(inv).toBeDefined();

        const claimRes = await h.post(
          '/v1/shared/claims',
          {
            ...envelope('pin-drift-rev-claim'),
            runId: h.runId,
            sessionId: revReg.body.sessionId,
            generation: revReg.body.generation,
            processInstanceId: 'proc-pin-drift-rev-1',
            kind: 'review',
            taskId: h.taskId,
            expectedAttempt: h.taskAttempt,
            expectedSourceDigest: h.sourceDigest,
            invitationMessageId: inv.messageId,
          },
          h.tokens.reviewer,
        );
        expect(claimRes.status, JSON.stringify(claimRes.body)).toBe(200);

        const intentRes = await h.post(
          '/v1/shared/pool-publication',
          {
            ...envelope('pin-drift-pub-intent'),
            action: 'intent',
            scopeId: 'scope',
            runId: h.runId,
            sessionId: revReg.body.sessionId,
            generation: revReg.body.generation,
            assignmentId: claimRes.body.assignmentId,
            processInstanceId: 'proc-pin-drift-rev-1',
            token: claimRes.body.token,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            baseSha: h.baseSha,
            reviewedSha: h.commitSha,
          },
          h.tokens.reviewer,
        );
        expect(intentRes.status, JSON.stringify(intentRes.body)).toBe(200);

        const shipRes = await h.post(
          '/v1/shared/reviews',
          {
            ...envelope('pin-drift-rev-ship'),
            runId: h.runId,
            sessionId: revReg.body.sessionId,
            generation: revReg.body.generation,
            assignmentId: claimRes.body.assignmentId,
            processInstanceId: 'proc-pin-drift-rev-1',
            token: claimRes.body.token,
            taskId: h.taskId,
            attempt: h.taskAttempt,
            sourceDigest: h.sourceDigest,
            decision: 'SHIP',
            feedback: 'Cleared candidate for pin-drift denial checks.',
            evidenceDigest: h.evidenceDigest,
          },
          h.tokens.reviewer,
        );
        expect(shipRes.status, JSON.stringify(shipRes.body)).toBe(200);

        if (kind === 'sqlite') await h.reopenCoordinator();

        const freshReg = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('pin-drift-fresh-reg'),
            scopeId: 'scope',
            hostId: 'host-pin-drift-fresh',
            agentId: 'agent-pin-drift-fresh',
            bootId: 'boot-pin-drift-fresh-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(freshReg.status, JSON.stringify(freshReg.body)).toBe(200);

        // Push candidate commit to integration branch so confirm would succeed if authority were wrongly accepted.
        git(h.workDir, ['push', 'origin', `${h.commitSha}:refs/heads/postbox/run-${h.runId}`]);

        // Seed a dependent task blocked on h.taskId to verify dependency acceptance denies closed.
        const depTaskId = 'task-d3-dep-1';
        const metaBefore = h.store.getSharedRun(tenant, h.runId)!;
        metaBefore.taskLabels[depTaskId] = {
          key: depTaskId,
          title: 'Dependent Task',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
          integration: false,
        };
        h.store.putSharedRun(metaBefore);
        h.store.insertTask({
          id: depTaskId,
          tenantId: tenant,
          crewRunId: h.runId,
          description: 'Must not accept drifted recheck dependency.',
          dependsOn: [h.taskId],
          state: 'blocked',
          attempt: 0,
          claimedBy: null,
          createdAt: h.clock.now().toISOString(),
          updatedAt: h.clock.now().toISOString(),
        });

        // Pristine baseline returns 1 pending publication with sourceAttempt === N.
        const pristinePending = await h.post(
          '/v1/shared/pool-publication',
          {
            ...envelope('pin-drift-pending-pristine'),
            action: 'pending',
            scopeId: 'scope',
            sessionId: freshReg.body.sessionId,
            generation: freshReg.body.generation,
          },
          h.tokens.reviewer,
        );
        expect(pristinePending.status, JSON.stringify(pristinePending.body)).toBe(200);
        const pristineItems = pristinePending.body.publications as Array<Record<string, unknown>>;
        expect(pristineItems).toHaveLength(1);
        expect(pristineItems[0]!.sourceAttempt).toBe(h.sourceAttempt);

        const pristineMeta = structuredClone(h.store.getSharedRun(tenant, h.runId)!);
        const mutations: Array<{
          name: string;
          apply: (
            recheck: NonNullable<
              typeof pristineMeta.coordination
            >['legacyVerificationRechecks'] extends Array<infer T> | undefined
              ? T
              : never,
          ) => void;
        }> = [
          {
            name: 'commitSha',
            apply: (r) => {
              r.commitSha = h.baseSha;
            },
          },
          {
            name: 'baseSha',
            apply: (r) => {
              r.baseSha = h.commitSha;
            },
          },
          {
            name: 'treeSha',
            apply: (r) => {
              r.treeSha = 'a'.repeat(40);
            },
          },
          {
            name: 'requiredChecksDigest',
            apply: (r) => {
              r.requiredChecksDigest = sha256('drifted-required-checks');
            },
          },
        ];

        for (const mutation of mutations) {
          const drifted = structuredClone(pristineMeta);
          mutation.apply(drifted.coordination!.legacyVerificationRechecks![0]!);
          h.store.putSharedRun(drifted);

          const pendingRes = await h.post(
            '/v1/shared/pool-publication',
            {
              ...envelope(`pin-drift-pending-${mutation.name}`),
              action: 'pending',
              scopeId: 'scope',
              sessionId: freshReg.body.sessionId,
              generation: freshReg.body.generation,
            },
            h.tokens.reviewer,
          );
          expect(pendingRes.status, mutation.name).toBe(200);
          expect(
            pendingRes.body.publications,
            `pending must be 0 when ${mutation.name} drifts`,
          ).toEqual([]);

          const confirmRes = await h.post(
            '/v1/shared/pool-publication',
            {
              ...envelope(`pin-drift-confirm-${mutation.name}`),
              action: 'confirm',
              scopeId: 'scope',
              sessionId: freshReg.body.sessionId,
              generation: freshReg.body.generation,
              runId: h.runId,
              taskId: h.taskId,
              attempt: h.taskAttempt,
              sourceDigest: h.sourceDigest,
              reviewedSha: h.commitSha,
              integratedSha: h.commitSha,
            },
            h.tokens.reviewer,
          );
          expect(
            confirmRes.status,
            `confirm must deny when ${mutation.name} drifts`,
          ).toBeGreaterThanOrEqual(400);

          const conflictRes = await h.post(
            '/v1/shared/pool-publication',
            {
              ...envelope(`pin-drift-conflict-${mutation.name}`),
              action: 'conflict',
              scopeId: 'scope',
              sessionId: freshReg.body.sessionId,
              generation: freshReg.body.generation,
              runId: h.runId,
              taskId: h.taskId,
              attempt: h.taskAttempt,
              sourceDigest: h.sourceDigest,
              reviewedSha: h.commitSha,
              conflictingPaths: ['src/index.ts'],
            },
            h.tokens.reviewer,
          );
          expect(
            conflictRes.status,
            `conflict must deny when ${mutation.name} drifts`,
          ).toBeGreaterThanOrEqual(400);

          const reconRes = await h.post(
            '/v1/shared/reconcile',
            { ...envelope(`pin-drift-recon-${mutation.name}`), runId: h.runId },
            h.tokens.operator,
          );
          expect(reconRes.status, mutation.name).toBe(200);
          const tasksView = (reconRes.body.tasks ?? []) as Array<Record<string, unknown>>;
          const targetTaskView = tasksView.find((t) => t.taskId === h.taskId);
          expect(
            targetTaskView?.state,
            `task must not be accepted when ${mutation.name} drifts`,
          ).not.toBe('accepted');
          expect(h.pullRequests, mutation.name).toHaveLength(0);
          expect(
            h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.sourceAttempt)?.integratedSha,
            mutation.name,
          ).toBeNull();
          expect(
            h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt),
            mutation.name,
          ).toBeUndefined();
          expect(
            h.store.getTask(tenant, depTaskId)?.state,
            `dependent task must stay blocked when ${mutation.name} drifts`,
          ).toBe('blocked');
        }

        // Restore pristine recheck and verify async authority drift during confirmPublication denies closed.
        h.store.putSharedRun(structuredClone(pristineMeta));
        const originalVerifyRepo = h.sharedConfig.verifyRepository;
        let injectedDrift = false;
        h.sharedConfig.verifyRepository = async (id) => {
          if (!injectedDrift) {
            injectedDrift = true;
            const drifted = structuredClone(h.store.getSharedRun(tenant, h.runId)!);
            drifted.coordination!.legacyVerificationRechecks![0]!.treeSha = 'b'.repeat(40);
            h.store.putSharedRun(drifted);
          }
          return originalVerifyRepo!(id);
        };
        try {
          const driftedConfirm = await h.post(
            '/v1/shared/pool-publication',
            {
              ...envelope('pin-drift-async-confirm'),
              action: 'confirm',
              scopeId: 'scope',
              sessionId: freshReg.body.sessionId,
              generation: freshReg.body.generation,
              runId: h.runId,
              taskId: h.taskId,
              attempt: h.taskAttempt,
              sourceDigest: h.sourceDigest,
              reviewedSha: h.commitSha,
              integratedSha: h.commitSha,
            },
            h.tokens.reviewer,
          );
          expect(injectedDrift).toBe(true);
          expect(driftedConfirm.status, JSON.stringify(driftedConfirm.body)).toBeGreaterThanOrEqual(
            400,
          );
          expect(
            h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.sourceAttempt)?.integratedSha,
          ).toBeNull();
          expect(
            h.store.getTaskAttemptGit(tenant, h.runId, h.taskId, h.taskAttempt),
          ).toBeUndefined();
          expect(h.pullRequests).toHaveLength(0);
        } finally {
          h.sharedConfig.verifyRepository = originalVerifyRepo;
        }
      },
    );

    it.skipIf(!REAL_SANDBOX_AVAILABLE)(
      'denies non-independent reviewer matching the prior producer on the real D3 path',
      async () => {
        expect(REAL_SANDBOX_AVAILABLE).toBe(true);
        const h = await openD3Harness(kind);
        const meta = h.store.getSharedRun(tenant, h.runId)!;
        const producer = meta.coordination!.assignments.find(
          (a) => a.assignmentId === h.producerAssignmentId,
        )!;
        const sameUserToken = 'p'.repeat(43);
        h.sharedConfig.credentials.push({
          ...h.sharedConfig.credentials.find((c) => c.id === 'cred-rev')!,
          id: 'cred-rev-same-producer',
          tokenHash: sha256(sameUserToken),
          userId: producer.userId,
          poolId: 'pool-rev-same-producer',
          workspaces: [
            { id: 'ws-rev-same-producer', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
          ],
        });

        const execRes = await h.post(
          '/v1/factory/verification/recheck',
          h.recheckRequest(),
          h.tokens.operator,
        );
        expect(execRes.status, JSON.stringify(execRes.body)).toBe(200);
        const claimed = await h.claimRecheckVerification('indep-verif');
        const bundleRes = await h.post(
          '/v1/shared/verification-bundles/read',
          claimed.readArgs,
          h.tokens.verifierA,
        );
        expect(bundleRes.status, JSON.stringify(bundleRes.body)).toBe(200);
        const execOut = await h.executeOnRetrievedBundle({ claimed, bundle: bundleRes.body });
        expect(execOut.envelope.result.outcome).toBe('pass');
        const reportRes = await h.post(
          '/v1/shared/verification/report',
          {
            ...envelope('indep-verif-report'),
            runId: h.runId,
            sessionId: h.sessionA.sessionId,
            sessionGeneration: h.sessionA.generation,
            processInstanceId: claimed.gen.processInstanceId,
            ...execOut.envelope,
          },
          h.tokens.verifierA,
        );
        expect(reportRes.status, JSON.stringify(reportRes.body)).toBe(200);

        const curScope = h.store.getSharedScope(tenant, 'scope')!;
        h.store.putSharedScope({
          ...curScope,
          allowedPoolIds: [...curScope.allowedPoolIds, 'pool-rev-same-producer'],
        });

        const sameGrant = await h.post(
          '/v1/shared/grants/put',
          {
            ...envelope('indep-same-grant'),
            scopeId: 'scope',
            poolId: 'pool-rev-same-producer',
            expectedRevision: 0,
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaces: [
              { id: 'ws-rev-same-producer', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
            ],
            maxConcurrent: 2,
            enabled: true,
          },
          sameUserToken,
        );
        expect(sameGrant.status, JSON.stringify(sameGrant.body)).toBe(200);

        const sameReg = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('indep-same-reg'),
            scopeId: 'scope',
            hostId: 'host-indep-same',
            agentId: 'agent-indep-same',
            bootId: 'boot-indep-same-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev-same-producer'],
            maxConcurrent: 1,
          },
          sameUserToken,
        );
        expect(sameReg.status, JSON.stringify(sameReg.body)).toBe(200);

        const indepReg = await h.post(
          '/v1/shared/hosts/register',
          {
            ...envelope('indep-other-reg'),
            scopeId: 'scope',
            hostId: 'host-indep-other',
            agentId: 'agent-indep-other',
            bootId: 'boot-indep-other-1',
            runnerType: 'cli',
            provider: 'codex',
            roles: ['reviewer'],
            capabilities: ['typescript', VERIF_CAP],
            workspaceIds: ['ws-rev'],
            maxConcurrent: 1,
          },
          h.tokens.reviewer,
        );
        expect(indepReg.status, JSON.stringify(indepReg.body)).toBe(200);
        const inbox = await h.post(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'indep-other-inbox',
            scopeId: 'scope',
            sessionId: indepReg.body.sessionId,
            generation: indepReg.body.generation,
            role: 'reviewer',
            limit: 20,
            waitMs: 0,
          },
          h.tokens.reviewer,
        );
        const inv = (inbox.body.deliveries as Array<Record<string, unknown>>).find(
          (i) => i.kind === 'review_available' && i.taskId === h.taskId,
        )!;
        expect(inv).toBeDefined();

        const deniedClaim = await h.post(
          '/v1/shared/claims',
          {
            ...envelope('indep-same-claim'),
            runId: h.runId,
            sessionId: sameReg.body.sessionId,
            generation: sameReg.body.generation,
            processInstanceId: 'proc-indep-same-1',
            kind: 'review',
            taskId: h.taskId,
            expectedAttempt: h.taskAttempt,
            expectedSourceDigest: h.sourceDigest,
            invitationMessageId: inv.messageId,
          },
          sameUserToken,
        );
        expect(deniedClaim.status, JSON.stringify(deniedClaim.body)).toBeGreaterThanOrEqual(400);
      },
    );
  },
);
