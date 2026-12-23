import type { SharedConfiguration } from '../../src/domain/shared';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign as ed25519Sign } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertCrossHostTransferableReceipt,
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  executeApprovedVerificationProfile,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedCredential,
  type SharedRunRecord,
  type SharedVerificationGrant,
  type SharedVerificationJobGeneration,
  type SharedVerificationJobRecord,
  type VerificationCandidateReceipt,
  type VerificationCheckResult,
} from '../../src/domain/shared';
import {
  VERIFICATION_WAIT_ESCALATION_MS,
  deriveVerificationEnvironmentId,
} from '../../src/domain/verification-recovery';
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
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload } from '../../src/store/store';
import { FakeWaker } from '../helpers';
import { envelope, scopeInput } from '../helpers/shared-026';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const REPOSITORY_ID = '40';
const INSTALLATION_ID = '14';
const TENANT_ID = 'shared:collaboration';
const ARTIFACT_ORIGIN = 'https://artifacts.prism.invalid';
const SANDBOX_ID = 'linux-cgroup-bwrap-v1';

// Novel technology-agnostic synthetic profile family (unknown to factory core).
const PRISM_CAP = 'prism-runtime';
const PRISM_WORK_CHECK = 'synth.prism.work';
const PRISM_REVIEW_CHECK = 'synth.prism.review';
const PRISM_QA_CHECK = 'synth.prism.qa';
const PRISM_PROBE_REF = 'probe.prism.v1';
const PRISM_EXEC_REF = 'exec.prism.v1';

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

function git(cwd: string, args: string[], allowFail = false): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Prism Synthetic',
        GIT_AUTHOR_EMAIL: 'prism@example.invalid',
        GIT_COMMITTER_NAME: 'Prism Synthetic',
        GIT_COMMITTER_EMAIL: 'prism@example.invalid',
      },
    }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw err;
  }
}

function writeFileRel(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

interface PrismGitFixture {
  root: string;
  bareDir: string;
  workDir: string;
  artifactDir: string;
  baseSha: string;
  candidateSha: string;
  candidateTreeSha: string;
  candidateSourceDigest: string;
  candidateFiles: Array<{ path: string; bytes: string; mode: 'file' }>;
  candidateDeletions: string[];
  integratedSha2: string;
  integratedTreeSha2: string;
  makeCandidateAt: (
    label: string,
    opts: {
      add?: Record<string, string>;
      del?: string[];
      rename?: [string, string];
    },
  ) => Promise<{
    commitSha: string;
    treeSha: string;
    sourceDigest: string;
    files: Array<{ path: string; bytes: string; mode: 'file' }>;
    deletions: string[];
  }>;
}

async function createPrismGitFixture(): Promise<PrismGitFixture> {
  const root = makeTempDir('postbox-c7-prism-');
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'work');
  const artifactDir = join(root, 'artifacts');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });

  git(bareDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  writeFileRel(workDir, 'README.md', '# prism synthetic repo\n');
  writeFileRel(workDir, 'src/old-name.txt', 'legacy prism module\n');
  writeFileRel(workDir, 'src/obsolete.txt', 'remove me\n');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'base prism commit']);
  git(workDir, ['push', '-u', 'origin', 'main']);
  const baseSha = git(workDir, ['rev-parse', 'HEAD']);

  async function makeCandidateAt(
    label: string,
    opts: {
      add?: Record<string, string>;
      del?: string[];
      rename?: [string, string];
    },
  ) {
    const branch = `cand-${label}-${randomBytes(3).toString('hex')}`;
    git(workDir, ['checkout', '-B', branch, baseSha]);
    for (const [rel, body] of Object.entries(opts.add ?? {})) {
      writeFileRel(workDir, rel, body);
    }
    if (opts.rename) {
      const [from, to] = opts.rename;
      mkdirSync(dirname(join(workDir, to)), { recursive: true });
      git(workDir, ['mv', from, to]);
    }
    for (const rel of opts.del ?? []) {
      git(workDir, ['rm', rel]);
    }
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
    const files: Array<{ path: string; bytes: string; mode: 'file' }> = [];
    for (const [rel, body] of Object.entries(opts.add ?? {})) {
      files.push({
        path: rel,
        bytes: Buffer.from(body, 'utf8').toString('base64'),
        mode: 'file',
      });
    }
    const deletions = [...(opts.del ?? [])];
    if (opts.rename) {
      const [from, to] = opts.rename;
      const movedBytes = readFileSync(join(workDir, to));
      files.push({ path: to, bytes: movedBytes.toString('base64'), mode: 'file' });
      deletions.push(from);
    }
    return { commitSha, treeSha, sourceDigest, files, deletions };
  }

  // Primary candidate contains add + modify + deletion + rename (exercises full C1a diff).
  const c1 = await makeCandidateAt('primary', {
    add: {
      'src/prism-core.txt': 'prism-engine-v1\n',
      'README.md': '# prism synthetic repo (updated)\n',
    },
    rename: ['src/old-name.txt', 'src/new-name.txt'],
    del: ['src/obsolete.txt'],
  });
  const c2 = await makeCandidateAt('integrated-v2', {
    add: {
      'src/prism-core.txt': 'prism-engine-v2\n',
      'README.md': '# prism synthetic repo (v2)\n',
    },
    rename: ['src/old-name.txt', 'src/new-name.txt'],
    del: ['src/obsolete.txt'],
  });
  // Push integrated-v2 ref into bare repo so coordinator can inspect it directly when needed.
  git(workDir, ['push', 'origin', `${c2.commitSha}:refs/heads/integration-v2`]);

  return {
    root,
    bareDir,
    workDir,
    artifactDir,
    baseSha,
    candidateSha: c1.commitSha,
    candidateTreeSha: c1.treeSha,
    candidateSourceDigest: c1.sourceDigest,
    candidateFiles: c1.files,
    candidateDeletions: c1.deletions,
    integratedSha2: c2.commitSha,
    integratedTreeSha2: c2.treeSha,
    makeCandidateAt,
  };
}

function makePrismKeyPair(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    privateKey,
  };
}

function makePrismManifest(checkId: string): ApprovedProfileManifest {
  const inputs = { family: 'prism-synthetic', checkId, mode: 'strict' };
  const inputsDigest = computeInputsDigest(inputs);
  const body = {
    checkId,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest,
    requiredCapabilities: [PRISM_CAP],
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
    expectedEvidence: [{ kind: 'prism_report', requiredDigests: ['log'] }],
    probeRef: PRISM_PROBE_REF,
    executorRef: PRISM_EXEC_REF,
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}

function makeRealPrismRegistry(dir: string): {
  registry: ApprovedProbeHandlerRegistry;
  probeScript: string;
  execScript: string;
} {
  const probeScript = join(dir, 'prism-probe.js');
  const execScript = join(dir, 'prism-exec.js');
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
  const coreFile = path.join(inputRoot, "src/prism-core.txt");
  const renamedFile = path.join(inputRoot, "src/new-name.txt");
  const deletedFile = path.join(inputRoot, "src/obsolete.txt");
  const coreText = fs.existsSync(coreFile) ? fs.readFileSync(coreFile, "utf8") : "";
  const renamedExists = fs.existsSync(renamedFile);
  const deletedGone = !fs.existsSync(deletedFile);
  let inputReadOnly = false;
  try {
    fs.writeFileSync(coreFile, "tampered");
  } catch {
    inputReadOnly = true;
  }
  const secretLeak = Boolean(
    process.env.POSTBOX_BEARER_TOKEN ||
    process.env.AWS_SECRET_ACCESS_KEY ||
    process.env.PRISM_PRIVATE_KEY
  );
  fs.writeFileSync(path.join(process.cwd(), "scratch-check.txt"), "disposable");
  const ok = !hasGit && inputReadOnly && !secretLeak && renamedExists && deletedGone && coreText.includes("prism-engine-");
  const digest = crypto.createHash("sha256").update(JSON.stringify({
    hasGit,
    inputReadOnly,
    secretLeak,
    renamedExists,
    deletedGone,
    coreText,
    envKeys: Object.keys(process.env).sort(),
  })).digest("hex");
  process.stdout.write(JSON.stringify({
    outcome: ok ? "pass" : "assertion_failure",
    reason: ok ? "verified_pass" : "assertion_failed",
    evidence: [{ kind: "prism_report", digests: { log: digest } }],
  }));
});
`,
    { mode: 0o600 },
  );
  const registry: ApprovedProbeHandlerRegistry = {
    probes: {
      [PRISM_PROBE_REF]: {
        executablePath: process.execPath,
        args: [probeScript],
        readOnlyFiles: [probeScript],
      },
    },
    executors: new Set([PRISM_EXEC_REF]),
    executorSpecs: {
      [PRISM_EXEC_REF]: {
        executablePath: process.execPath,
        args: [execScript],
        readOnlyFiles: [execScript],
      },
    },
    sandboxBoundaries: {
      [SANDBOX_ID]: createLinuxCgroupBwrapBoundary(SANDBOX_ID),
    },
  };
  return { registry, probeScript, execScript };
}

function makeSignedPrismReport(params: {
  keyPair: ReturnType<typeof makePrismKeyPair>;
  job: SharedVerificationJobRecord;
  generation: SharedVerificationJobGeneration;
  sessionId: string;
  sessionGeneration: number;
  leaseToken: string;
  claimNonce: string;
  nowMs: number;
  requestId: string;
  bundleDigest: string;
  outcome?: 'pass' | 'assertion_failure' | 'unavailable' | 'unknown';
  reason?: string;
  reprobeOverrides?: Record<string, unknown>;
  resultOverrides?: Record<string, unknown>;
  attestationOverrides?: Record<string, unknown>;
}) {
  const outcome = params.outcome ?? 'pass';
  const reason =
    params.reason ??
    (outcome === 'pass'
      ? 'verified_pass'
      : outcome === 'assertion_failure'
        ? 'assertion_failed'
        : outcome === 'unavailable'
          ? 'runtime_unavailable'
          : 'untrusted_observation');
  const evidence = [
    { kind: 'prism_report', digests: { log: sha256(`prism-log-${params.requestId}`) } },
  ];
  const evidenceBundleDigest = computeVerificationEvidenceDigest(evidence);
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
    outcome,
    reason,
    ...params.resultOverrides,
  } as VerificationCheckResult;
  const reprobeCore = {
    probeDigest: sha256(`prism-reprobe-${params.requestId}`),
    probedAt: new Date(params.nowMs).toISOString(),
    expiresAt: new Date(params.nowMs + 120_000).toISOString(),
    profileDigest: params.job.profileDigest,
    inputsDigest: params.job.inputsDigest,
    status:
      outcome === 'unavailable'
        ? ('unavailable' as const)
        : outcome === 'unknown'
          ? ('unknown' as const)
          : ('ready' as const),
    outcome:
      outcome === 'unavailable'
        ? ('unavailable' as const)
        : outcome === 'unknown'
          ? ('unknown' as const)
          : ('pass' as const),
    reason: outcome === 'unavailable' ? reason : outcome === 'unknown' ? reason : 'verified_pass',
    trusted: outcome !== 'unknown',
    ...params.reprobeOverrides,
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
    executorRef: PRISM_EXEC_REF,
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
      executorRef: PRISM_EXEC_REF,
      sandboxBoundaryId: SANDBOX_ID,
      environmentId: params.generation.environmentId,
      inputBundleDigest: params.bundleDigest,
      reprobeReceiptDigest: reprobe.receiptDigest,
      evidenceBundleDigest,
      attestationDigest,
      signature,
      ...params.attestationOverrides,
    },
    evidence,
  };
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
    probeDigest: sha256(`ready-${manifest.checkId}-${nowMs}`),
  };
}

interface PrismCoordinatorHarness {
  kind: 'memory' | 'sqlite';
  repo: PrismGitFixture;
  clock: FakeClock;
  store: MemoryStore | SqliteStore;
  services: ReturnType<typeof buildServices>;
  poolInvites: PoolInvitesService;
  app: FastifyInstance;
  baseUrl: string;
  dbPath?: string;
  scratchBase: string;
  registry: ApprovedProbeHandlerRegistry;
  manifests: {
    work: ApprovedProfileManifest;
    review: ApprovedProfileManifest;
    qa: ApprovedProfileManifest;
  };
  tokens: {
    operator: string;
    hostA: string;
    hostB: string;
    hostC: string;
    legacy: string;
    wrongAud: string;
  };
  keys: {
    hostB: ReturnType<typeof makePrismKeyPair>;
    hostC: ReturnType<typeof makePrismKeyPair>;
  };
  credentials: SharedCredential[];
  pullRequests: Array<Record<string, unknown>>;
  upsertPullRequest: ReturnType<typeof vi.fn>;
  integrationRef: { headSha: string; treeSha: string };
  request: (
    path: string,
    body: unknown,
    token: string,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  mcpClient: (
    token: string,
    hostId?: string,
  ) => Promise<{
    client: Client;
    call: (
      tool: string,
      args: unknown,
    ) => Promise<{ isError: boolean; body: Record<string, unknown> }>;
    close: () => Promise<void>;
  }>;
  reopen: () => Promise<void>;
  close: () => Promise<void>;
}

async function openPrismHarness(
  kind: 'memory' | 'sqlite',
  opts: { includeAllStageChecks?: boolean; includePathRule?: boolean } = {},
): Promise<PrismCoordinatorHarness> {
  const repo = await createPrismGitFixture();
  const scratchBase = makeTempDir('postbox-c7-scratch-');
  const scriptDir = makeTempDir('postbox-c7-scripts-');
  const { registry } = makeRealPrismRegistry(scriptDir);

  const workManifest = makePrismManifest(PRISM_WORK_CHECK);
  const reviewManifest = makePrismManifest(PRISM_REVIEW_CHECK);
  const qaManifest = makePrismManifest(PRISM_QA_CHECK);
  const allDigests = [
    workManifest.profileDigest,
    reviewManifest.profileDigest,
    qaManifest.profileDigest,
  ];
  const allCheckIds = [PRISM_WORK_CHECK, PRISM_REVIEW_CHECK, PRISM_QA_CHECK];

  const clock = new FakeClock(new Date('2026-12-22T12:00:00.000Z'));
  const tokens = {
    operator: 'prism-op-token',
    hostA: 'prism-host-a-token',
    hostB: 'prism-host-b-token',
    hostC: 'prism-host-c-token',
    legacy: 'prism-legacy-token',
    wrongAud: 'prism-wrong-aud-token',
  };
  const keys = {
    hostB: makePrismKeyPair('prism-key-host-b'),
    hostC: makePrismKeyPair('prism-key-host-c'),
  };
  const baseRepo = { installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID };
  const grantA: SharedVerificationGrant = {
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: allCheckIds,
    profileDigests: allDigests,
    allowBundleRead: false,
    allowBundleUpload: true,
  };
  const grantBC: SharedVerificationGrant = {
    enabled: true,
    stages: ['work', 'review', 'qa'],
    checkIds: allCheckIds,
    profileDigests: allDigests,
    allowBundleRead: true,
    allowBundleUpload: false,
  };

  const credentials: SharedCredential[] = [
    {
      id: 'cred-op',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.operator),
      userId: 'user-op',
      poolId: null,
      scopeIds: ['scope'],
      permissions: ['operator', 'audit', 'reconcile'],
      repositories: [baseRepo],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaces: [{ id: 'ws-op', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    },
    {
      id: 'cred-host-a',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.hostA),
      userId: 'user-a',
      poolId: 'pool-a',
      scopeIds: ['scope'],
      permissions: ['contribute', 'plan'],
      repositories: [baseRepo],
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaces: [
        { id: 'ws-a1', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
        { id: 'ws-a2', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
      ],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: grantA,
    },
    {
      id: 'cred-host-b',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.hostB),
      userId: 'user-b',
      poolId: 'pool-b',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaces: [
        { id: 'ws-b1', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
        { id: 'ws-b2', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
      ],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: grantBC,
    },
    {
      id: 'cred-host-c',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.hostC),
      userId: 'user-c',
      poolId: 'pool-c',
      scopeIds: ['scope'],
      permissions: ['contribute', 'reconcile'],
      repositories: [baseRepo],
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaces: [{ id: 'ws-c1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 4,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: grantBC,
    },
    {
      id: 'cred-legacy',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.legacy),
      userId: 'user-legacy',
      poolId: 'pool-legacy',
      scopeIds: ['scope'],
      permissions: ['contribute', 'reconcile'],
      repositories: [baseRepo],
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaces: [{ id: 'ws-legacy', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      // verificationGrant intentionally omitted (default-off).
    },
    {
      id: 'cred-wrong-aud',
      audience: 'shared-v1',
      tokenHash: sha256(tokens.wrongAud),
      userId: 'user-wrong',
      poolId: 'pool-b',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [baseRepo],
      roles: ['worker'],
      capabilities: [PRISM_CAP],
      workspaces: [{ id: 'ws-wrong', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      maxConcurrent: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
      verificationGrant: grantBC,
    },
  ];

  savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
  process.env[SHARED_REPO_PATHS_ENV] = `owner/repo=${repo.bareDir}`;

  const pullRequests: Array<Record<string, unknown>> = [];
  const upsertPullRequest = vi.fn(async (input: Record<string, unknown>) => {
    const existing = pullRequests.find((pr) => pr.headBranch === input.headBranch);
    if (existing) return existing;
    const pr = {
      number: pullRequests.length + 1,
      url: `https://github.com/owner/repo/pull/${pullRequests.length + 1}`,
      state: 'open',
      headSha: input.headSha ?? integrationRef.headSha,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch ?? 'main',
      title: input.title,
      body: input.body,
    };
    pullRequests.push(pr);
    return pr;
  });
  const integrationRef = { headSha: repo.candidateSha, treeSha: repo.candidateTreeSha };

  const parentIssue = {
    id: '7701',
    number: 77,
    title: 'Synthetic prism combined issue',
    body: 'Verify src/prism-core.txt',
    state: 'open' as const,
    labels: ['crew', 'prism'],
    url: 'https://github.com/owner/repo/issues/77',
    pullRequest: false,
  };
  const github = {
    async verifyRepository(id: {
      installationId: string;
      repositoryId: string;
      owner: string;
      repository: string;
    }) {
      return id;
    },
    async getIssue(_scope: unknown, num: number) {
      if (num === 77) return parentIssue;
      throw new Error('unexpected issue ' + num);
    },
    async findIssue(_scope: unknown, id: string) {
      if (id === '7701') return parentIssue;
      throw new Error('unexpected issue id ' + id);
    },
    async parent() {
      return null;
    },
    async listComments() {
      return [];
    },
    async upsertComment() {
      return { id: 'c-1', url: 'https://github.com/owner/repo/issues/77#issuecomment-1' };
    },
    async listSubIssues() {
      return [];
    },
    async createIssue() {
      return { ...parentIssue, id: '7801', number: 78 };
    },
    async addSubIssue() {
      return undefined;
    },
    async getIssueDetails(_scope: unknown, num: number) {
      return { ...parentIssue, number: num, authorLogin: 'author-prism', assigneeLogins: [] };
    },
    async listIssueCommentsDetailed() {
      return [];
    },
    async syncIssueLabels() {
      return undefined;
    },
    async getIntegrationRevision() {
      return { headSha: integrationRef.headSha, treeSha: integrationRef.treeSha };
    },
    async listPullRequests() {
      return pullRequests as never;
    },
    upsertPullRequest: upsertPullRequest as never,
  };

  const sharedConfig = {
    collaborationId: 'collaboration',
    keyId: 'c7-k1',
    replayKey: Buffer.alloc(32, 0x42),
    credentials,
    verifierKeys: [
      {
        keyId: keys.hostB.keyId,
        publicKey: keys.hostB.publicKeyPem,
        tenantId: TENANT_ID,
        scopeId: 'scope',
        poolId: 'pool-b',
        hostId: 'host-b',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        keyId: keys.hostC.keyId,
        publicKey: keys.hostC.publicKeyPem,
        tenantId: TENANT_ID,
        scopeId: 'scope',
        poolId: 'pool-c',
        hostId: 'host-c',
        allowedProfileDigests: allDigests,
        allowedSandboxBoundaryIds: [SANDBOX_ID],
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    approvedProfileManifests: [workManifest, reviewManifest, qaManifest],
    artifactOrigins: [ARTIFACT_ORIGIN],
    github: github as unknown as SharedConfiguration['github'],
    verifyRepository: async (id: {
      installationId: string;
      repositoryId: string;
      owner: string;
      repository: string;
    }) => id,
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
          manifestDigest: sha256('prism-design-manifest'),
          decision: 'SHIP' as const,
          proofEvidenceDigest: sha256('prism-design-proof'),
          validatedByOperatorId: 'user-op',
        },
      },
    ],
  };

  const dbPath = kind === 'sqlite' ? join(repo.root, 'c7-prism.sqlite') : undefined;
  const openBridges: Array<() => Promise<void>> = [];

  async function startInstance() {
    const store = dbPath ? new SqliteStore(dbPath) : new MemoryStore();
    const config = {
      ...loadConfig({ AUTH_MODE: 'local' }),
      listenerProfile: 'shared' as const,
      shared: sharedConfig,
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

  const harness: PrismCoordinatorHarness = {
    kind,
    repo,
    clock,
    get store() {
      return current.store;
    },
    get services() {
      return current.services;
    },
    get poolInvites() {
      return current.poolInvites;
    },
    get app() {
      return current.app;
    },
    get baseUrl() {
      return current.baseUrl;
    },
    dbPath,
    scratchBase,
    registry,
    manifests: { work: workManifest, review: reviewManifest, qa: qaManifest },
    tokens,
    keys,
    credentials,
    pullRequests,
    upsertPullRequest,
    integrationRef,
    async request(path, body, token) {
      const res = await fetch(`${current.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async mcpClient(token, hostId = 'host-b') {
      const credFile = join(repo.root, `cred-${randomBytes(4).toString('hex')}`);
      writeFileSync(credFile, token, { mode: 0o600 });
      const bridge = createSharedBridge({
        coordinatorUrl: current.baseUrl,
        credentialFile: credFile,
        scopeId: 'scope',
        hostId,
        agentId: `agent-${hostId}`,
        capabilities: ['typescript', PRISM_CAP],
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
      const client = new Client({ name: 'c7-prism-mcp', version: '1.0.0' }, { capabilities: {} });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
      const close = async () => {
        await Promise.all([client.close(), bridge.close()]);
      };
      openBridges.push(close);
      return {
        client,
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
      while (openBridges.length > 0) {
        const fn = openBridges.pop();
        if (fn) await fn();
      }
      await current.app.close();
      current.store.close();
      current = await startInstance();
    },
    async close() {
      while (openBridges.length > 0) {
        const fn = openBridges.pop();
        if (fn) await fn();
      }
      await current.app.close();
      current.store.close();
    },
  };

  // Suppress unused opt warning when caller uses defaults.
  void opts;
  return harness;
}

function makePrismPolicy(
  manifests: PrismCoordinatorHarness['manifests'],
  opts: { includePathRule?: boolean } = {},
) {
  return {
    policyVersion: 'prism-v1',
    checks: {
      [PRISM_WORK_CHECK]: {
        profileVersion: manifests.work.profileVersion,
        profileDigest: manifests.work.profileDigest,
        inputsDigest: manifests.work.inputsDigest,
      },
      [PRISM_REVIEW_CHECK]: {
        profileVersion: manifests.review.profileVersion,
        profileDigest: manifests.review.profileDigest,
        inputsDigest: manifests.review.inputsDigest,
      },
      [PRISM_QA_CHECK]: {
        profileVersion: manifests.qa.profileVersion,
        profileDigest: manifests.qa.profileDigest,
        inputsDigest: manifests.qa.inputsDigest,
      },
    },
    rules: [
      {
        id: 'prism-work-rule',
        match: { labels: ['prism'], roles: ['dev'] as const },
        requireChecks: [PRISM_WORK_CHECK],
      },
      {
        id: 'prism-review-rule',
        match: { labels: ['prism'], roles: ['reviewer'] as const },
        requireChecks: [PRISM_REVIEW_CHECK],
      },
      {
        id: 'prism-qa-rule',
        match: { labels: ['prism'], roles: ['qa'] as const },
        requireChecks: [PRISM_QA_CHECK],
      },
      ...(opts.includePathRule
        ? [
            {
              id: 'prism-rename-path-rule',
              match: { paths: ['src/new-name.txt'], roles: ['dev'] as const },
              requireChecks: [PRISM_WORK_CHECK],
            },
          ]
        : []),
    ],
  };
}

async function bootstrapScopeAndWork(
  h: PrismCoordinatorHarness,
  opts: {
    hostAHasPrism?: boolean;
    hostBReady?: boolean;
    hostCReady?: boolean;
    includePathRule?: boolean;
    legacyOptOut?: boolean;
  } = {},
) {
  const nowMs = h.clock.now().getTime();
  const scopePut = await h.request(
    '/v1/shared/scopes/put',
    {
      ...scopeInput('c7-scope-put'),
      installationId: INSTALLATION_ID,
      repositoryId: REPOSITORY_ID,
      allowedPoolIds: ['pool-a', 'pool-b', 'pool-c', 'pool-legacy'],
      plannerPoolIds: ['pool-a'],
      eligibleLabel: 'crew',
      qaStage: 'required',
      maxConcurrent: 6,
      ...(opts.legacyOptOut ? {} : { verificationPolicy: makePrismPolicy(h.manifests, opts) }),
    },
    h.tokens.operator,
  );
  expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

  for (const [reqId, poolId, token, workspaces, verificationGrant] of [
    [
      'grant-a',
      'pool-a',
      h.tokens.hostA,
      [
        { id: 'ws-a1', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
        { id: 'ws-a2', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
      ],
      h.credentials[1]!.verificationGrant,
    ],
    [
      'grant-b',
      'pool-b',
      h.tokens.hostB,
      [
        { id: 'ws-b1', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
        { id: 'ws-b2', repositoryId: REPOSITORY_ID, isolation: 'isolated' },
      ],
      h.credentials[2]!.verificationGrant,
    ],
    [
      'grant-c',
      'pool-c',
      h.tokens.hostC,
      [{ id: 'ws-c1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      h.credentials[3]!.verificationGrant,
    ],
    [
      'grant-legacy',
      'pool-legacy',
      h.tokens.legacy,
      [{ id: 'ws-legacy', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      undefined,
    ],
  ] as const) {
    const g = await h.request(
      '/v1/shared/grants/put',
      {
        ...envelope(reqId),
        scopeId: 'scope',
        poolId,
        expectedRevision: 0,
        roles:
          poolId === 'pool-a'
            ? ['planner', 'worker', 'reviewer', 'qa']
            : ['worker', 'reviewer', 'qa'],
        capabilities: ['typescript', PRISM_CAP],
        workspaces,
        maxConcurrent: poolId === 'pool-legacy' ? 2 : 4,
        enabled: true,
        ...(verificationGrant ? { verificationGrant } : {}),
      },
      token,
    );
    expect(g.status, JSON.stringify(g.body)).toBe(200);
  }

  const hostAReg = await h.request(
    '/v1/shared/hosts/register',
    {
      ...envelope('reg-host-a'),
      scopeId: 'scope',
      hostId: 'host-a',
      agentId: 'agent-a',
      bootId: 'prism-boot',
      runnerType: 'cli',
      provider: 'fake',
      roles: ['planner', 'worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaceIds: ['ws-a1', 'ws-a2'],
      maxConcurrent: 4,
      protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
      readiness: opts.hostAHasPrism ? [makeReadinessOffer(h.manifests.work, nowMs)] : [],
    },
    h.tokens.hostA,
  );
  expect(hostAReg.status, JSON.stringify(hostAReg.body)).toBe(200);

  const hostBReg = await h.request(
    '/v1/shared/hosts/register',
    {
      ...envelope('reg-host-b'),
      scopeId: 'scope',
      hostId: 'host-b',
      agentId: 'agent-b',
      bootId: 'prism-boot',
      runnerType: 'cli',
      provider: 'fake',
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaceIds: ['ws-b1', 'ws-b2'],
      maxConcurrent: 4,
      protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
      readiness:
        opts.hostBReady === false
          ? []
          : [
              makeReadinessOffer(h.manifests.work, nowMs),
              makeReadinessOffer(h.manifests.review, nowMs),
              makeReadinessOffer(h.manifests.qa, nowMs),
            ],
    },
    h.tokens.hostB,
  );
  expect(hostBReg.status, JSON.stringify(hostBReg.body)).toBe(200);

  const hostCReg = await h.request(
    '/v1/shared/hosts/register',
    {
      ...envelope('reg-host-c'),
      scopeId: 'scope',
      hostId: 'host-c',
      agentId: 'agent-c',
      bootId: 'prism-boot',
      runnerType: 'cli',
      provider: 'fake',
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaceIds: ['ws-c1'],
      maxConcurrent: 4,
      protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
      readiness:
        opts.hostCReady === false
          ? []
          : [
              makeReadinessOffer(h.manifests.work, nowMs),
              makeReadinessOffer(h.manifests.review, nowMs),
              makeReadinessOffer(h.manifests.qa, nowMs),
            ],
    },
    h.tokens.hostC,
  );
  expect(hostCReg.status, JSON.stringify(hostCReg.body)).toBe(200);

  const legacyReg = await h.request(
    '/v1/shared/hosts/register',
    {
      ...envelope('reg-legacy'),
      scopeId: 'scope',
      hostId: 'host-legacy',
      agentId: 'agent-legacy',
      bootId: 'prism-boot',
      runnerType: 'cli',
      provider: 'fake',
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['typescript', PRISM_CAP],
      workspaceIds: ['ws-legacy'],
      maxConcurrent: 2,
      // Intentionally omit protocolCapabilities!
    },
    h.tokens.legacy,
  );
  expect(legacyReg.status, JSON.stringify(legacyReg.body)).toBe(200);

  const admitRes = await h.request(
    '/v1/shared/admissions',
    {
      ...envelope('admit-prism'),
      scopeId: 'scope',
      parentIssueId: '7701',
      parentIssueNumber: 77,
    },
    h.tokens.operator,
  );
  expect(admitRes.status, JSON.stringify(admitRes.body)).toBe(200);
  const runId = String(admitRes.body.runId);

  h.store.upsertRunGitState({
    tenantId: TENANT_ID,
    crewRunId: runId,
    baseBranch: 'main',
    baseSha: h.repo.baseSha,
    integrationBranch: `postbox/run-${runId}`,
    integrationSha: h.repo.baseSha,
    updatedAt: h.clock.now().toISOString(),
  });

  const hostASession = hostAReg.body as { sessionId: string; generation: number };
  const hostBSession = hostBReg.body as { sessionId: string; generation: number };
  const hostCSession = hostCReg.body as { sessionId: string; generation: number };
  const legacySession = legacyReg.body as { sessionId: string; generation: number };

  const planInbox = await h.request(
    '/v1/shared/inbox',
    {
      contractVersion: '1.0',
      correlationId: 'plan-inbox',
      scopeId: 'scope',
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      role: 'planner',
      limit: 50,
      waitMs: 0,
    },
    h.tokens.hostA,
  );
  const planInvite = (planInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
  const planClaim = await h.request(
    '/v1/shared/claims',
    {
      ...envelope('plan-claim'),
      runId,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      kind: 'planning',
      processInstanceId: 'planner-proc',
      invitationMessageId: planInvite.messageId,
      expectedPlanningAttempt: planInvite.planningAttempt,
      designReviewReceiptId: 'design',
    },
    h.tokens.hostA,
  );
  expect(planClaim.status, JSON.stringify(planClaim.body)).toBe(200);
  const statusNow = await h.request(
    '/v1/shared/status',
    { contractVersion: '1.0', correlationId: 'status-pre-plan', runId },
    h.tokens.operator,
  );
  const design = planClaim.body.designAuthorization as {
    manifestDigest: string;
    receiptId: string;
    registryRevision: number;
  };
  const planRes = await h.request(
    '/v1/shared/plans',
    {
      ...envelope('plan-submit'),
      runId,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      assignmentId: planClaim.body.assignmentId,
      token: planClaim.body.token,
      processInstanceId: planClaim.body.processInstanceId,
      planningAttempt: planClaim.body.planningAttempt,
      expectedRevision: statusNow.body.revision,
      designManifestDigest: design.manifestDigest,
      designReviewReceiptId: design.receiptId,
      expectedDesignRegistryRevision: design.registryRevision,
      tasks: [
        {
          key: 'prism-impl',
          title: 'Implement prism feature',
          description: 'Synthetic prism implementation',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
        },
      ],
    },
    h.tokens.hostA,
  );
  expect(planRes.status, JSON.stringify(planRes.body)).toBe(200);
  const taskId = String((planRes.body.tasks as Array<Record<string, unknown>>)[0]!.taskId);

  const workInbox = await h.request(
    '/v1/shared/inbox',
    {
      contractVersion: '1.0',
      correlationId: 'work-inbox',
      scopeId: 'scope',
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      role: 'worker',
      limit: 50,
      waitMs: 0,
    },
    h.tokens.hostA,
  );
  const workInvite = (workInbox.body.deliveries as Array<Record<string, unknown>>)[0];
  if (!workInvite) {
    throw new Error(
      'empty workInbox: ' +
        JSON.stringify({
          status: workInbox.status,
          body: workInbox.body,
          invs: h.store.getSharedRun(TENANT_ID, runId)?.coordination?.invitations,
          waitReason: h.store.getSharedRun(TENANT_ID, runId)?.waitReason,
        }),
    );
  }
  const workClaim = await h.request(
    '/v1/shared/claims',
    {
      ...envelope('work-claim'),
      runId,
      sessionId: hostASession.sessionId,
      generation: hostASession.generation,
      kind: 'work',
      taskId,
      expectedAttempt: 0,
      processInstanceId: 'worker-proc-a',
      invitationMessageId: workInvite.messageId,
      expectedEligibilityGeneration: workInvite.eligibilityGeneration,
    },
    h.tokens.hostA,
  );
  expect(workClaim.status, JSON.stringify(workClaim.body)).toBe(200);

  return {
    runId,
    taskId,
    hostASession,
    hostBSession,
    hostCSession,
    legacySession,
    workAssignment: workClaim.body as Record<string, unknown>,
  };
}

describe.each(['memory', 'sqlite'] as const)('C7 combined C1–C6 acceptance (%s)', (kind) => {
  it.skipIf(!REAL_SANDBOX_AVAILABLE)(
    'executes full two-host C1–C6 workflow with novel profile, real Linux isolation, MCP/HTTP parity, restart, C6 recovery & repair proof, repeated review/QA blocks, and single PR',
    async () => {
      expect(REAL_SANDBOX_AVAILABLE).toBe(true);
      const h = await openPrismHarness(kind);
      try {
        const ctx = await bootstrapScopeAndWork(h, {
          hostAHasPrism: false,
          hostBReady: true,
          hostCReady: true,
          includePathRule: true,
        });
        const mcpA = await h.mcpClient(h.tokens.hostA, 'host-a');
        let mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');
        let mcpC = await h.mcpClient(h.tokens.hostC, 'host-c');

        // --- C1a + C2b: Upload source-only bundle (add + modify + delete + rename) via MCP bridge ---
        const uploadRes = await mcpA.call('postbox_pool_verification_bundle_upload', {
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          processInstanceId: ctx.workAssignment.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          files: h.repo.candidateFiles,
          deletions: h.repo.candidateDeletions,
        });
        expect(uploadRes.isError, JSON.stringify(uploadRes.body)).toBe(false);
        const transferKey = String(uploadRes.body.transferKey);
        const bundleDigest = String(uploadRes.body.bundleDigest);

        // --- C3 Phase 1: Defer work on Host A (missing prism-runtime) ---
        const deferRes = await h.request(
          '/v1/shared/outcomes',
          {
            ...envelope('c3-defer-1'),
            runId: ctx.runId,
            sessionId: ctx.hostASession.sessionId,
            generation: ctx.hostASession.generation,
            processInstanceId: ctx.workAssignment.processInstanceId,
            assignmentId: ctx.workAssignment.assignmentId,
            token: ctx.workAssignment.token,
            taskId: ctx.taskId,
            attempt: 0,
            outcome: 'deferred_verification',
            evidenceDigest: bundleDigest,
            baseSha: h.repo.baseSha,
            commitSha: h.repo.candidateSha,
            treeSha: h.repo.candidateTreeSha,
            sourceDigest: h.repo.candidateSourceDigest,
            transferKey,
            unavailableCheckIds: [PRISM_WORK_CHECK],
          },
          h.tokens.hostA,
        );
        expect(deferRes.status, JSON.stringify(deferRes.body)).toBe(200);

        const afterDefer = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const origWorkAsgn = afterDefer.coordination!.assignments.find(
          (a) => a.assignmentId === ctx.workAssignment.assignmentId,
        )!;
        expect(origWorkAsgn.state).toBe('waiting_verification');
        expect(afterDefer.coordination!.waitingCandidates).toHaveLength(1);
        expect(h.store.getTask(TENANT_ID, ctx.taskId)!.attempt).toBe(0);
        expect(afterDefer.coordination!.outcomes).toHaveLength(0);
        expect(afterDefer.coordination!.verificationJobs).toHaveLength(1);
        const workJobBeforeRestart = afterDefer.coordination!.verificationJobs![0]!;
        expect(workJobBeforeRestart.stage).toBe('work');
        expect(workJobBeforeRestart.state).toBe('pending');
        expect(workJobBeforeRestart.transferKey).toBe(transferKey);

        // --- Genuine SQLite close + reopen durability ---
        if (kind === 'sqlite') {
          await h.reopen();
          mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');
          mcpC = await h.mcpClient(h.tokens.hostC, 'host-c');
          const afterReopen = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
          expect(afterReopen.coordination!.waitingCandidates).toHaveLength(1);
          expect(afterReopen.coordination!.verificationJobs![0]!.jobId).toBe(
            workJobBeforeRestart.jobId,
          );
          expect(afterReopen.coordination!.verificationJobs![0]!.transferKey).toBe(transferKey);
        }

        // --- HTTP and MCP parity for verification_inbox ---
        const vinboxArgs = {
          ...envelope('c7-vinbox-c'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostCSession.sessionId,
          sessionGeneration: ctx.hostCSession.generation,
        };
        const vinboxHttp = await h.request(
          '/v1/shared/verification/inbox',
          vinboxArgs,
          h.tokens.hostC,
        );
        const vinboxMcp = await mcpC.call('postbox_shared_verification_inbox', vinboxArgs);
        expect(vinboxHttp.status).toBe(200);
        expect(vinboxMcp.isError).toBe(false);
        expect(vinboxMcp.body).toEqual(vinboxHttp.body);
        const inboxItemsC = vinboxMcp.body.items as Array<Record<string, unknown>>;
        expect(inboxItemsC).toHaveLength(1);

        // --- C6: Host C claims, reports confirmed infra unavailable -> wait escalation -> operator repair proof -> requeue ---
        const claimC = await mcpC.call('postbox_shared_verification_claim', {
          ...envelope('c7-vclaim-c'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostCSession.sessionId,
          sessionGeneration: ctx.hostCSession.generation,
          processInstanceId: 'checker-proc-c',
          jobId: inboxItemsC[0]!.jobId,
          expectedEligibilityGeneration: inboxItemsC[0]!.eligibilityGeneration,
        });
        expect(claimC.isError, JSON.stringify(claimC.body)).toBe(false);
        const runAfterClaimC = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const jobAfterClaimC = runAfterClaimC.coordination!.verificationJobs![0]!;
        const genC = jobAfterClaimC.generations[0]!;

        const unavailReport = makeSignedPrismReport({
          keyPair: h.keys.hostC,
          job: jobAfterClaimC,
          generation: genC,
          sessionId: ctx.hostCSession.sessionId,
          sessionGeneration: ctx.hostCSession.generation,
          leaseToken: String(claimC.body.token),
          claimNonce: String(claimC.body.claimNonce),
          nowMs: h.clock.now().getTime(),
          requestId: 'c7-unavail-c',
          bundleDigest,
          outcome: 'unavailable',
          reason: 'runtime_unavailable',
        });
        const unavailRes = await mcpC.call('postbox_shared_verification_report', unavailReport);
        expect(unavailRes.isError, JSON.stringify(unavailRes.body)).toBe(false);

        const afterUnavail = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const waitingJob = afterUnavail.coordination!.verificationJobs![0]!;
        expect(waitingJob.state).toBe('waiting_unavailable');
        expect(waitingJob.recovery.replacementsUsed).toBe(0);
        expect(waitingJob.recovery.failedEnvironments).toHaveLength(1);
        expect(waitingJob.recovery.failedEnvironments[0]!.environmentId).toBe(genC.environmentId);

        // Make Host B temporarily unready so budget remains with NO eligible alternate -> wait escalation at 1,800,000 ms!
        const hbBEmpty = await h.request(
          '/v1/shared/hosts/heartbeat',
          {
            ...envelope('hb-b-empty'),
            scopeId: 'scope',
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            activity: 'busy',
            readiness: [],
          },
          h.tokens.hostB,
        );
        expect(hbBEmpty.status, JSON.stringify(hbBEmpty.body)).toBe(200);
        // Host C heartbeat with churned probeDigest/timestamp does NOT unblock same environmentId!
        const hbCChurn = await h.request(
          '/v1/shared/hosts/heartbeat',
          {
            ...envelope('hb-c-churn'),
            scopeId: 'scope',
            sessionId: ctx.hostCSession.sessionId,
            generation: ctx.hostCSession.generation,
            activity: 'ready',
            readiness: [makeReadinessOffer(h.manifests.work, h.clock.now().getTime() + 1_000)],
          },
          h.tokens.hostC,
        );
        expect(hbCChurn.status, JSON.stringify(hbCChurn.body)).toBe(200);
        h.services.shared!.sweepVerificationRecovery();
        expect(
          h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!.state,
        ).toBe('waiting_unavailable');

        // Advance clock by 1,800,000 ms -> single durable wait escalation, zero budget burn.
        h.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS);
        h.services.shared!.sweepVerificationRecovery();
        const afterWaitEsc = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const escJob = afterWaitEsc.coordination!.verificationJobs![0]!;
        expect(escJob.state).toBe('waiting_unavailable');
        expect(escJob.recovery.replacementsUsed).toBe(0);
        expect(escJob.recovery.waitEscalatedAt).toBeDefined();
        expect(escJob.recovery.exhaustedEscalatedAt).toBeUndefined();

        // Operator-authenticated monotonic repairEpoch proof on Host C's stable environmentId
        const repairedAt = h.clock.now().toISOString();
        expect(() =>
          h.services.shared!.recordEnvironmentRepairProof(h.tokens.hostC, {
            scopeId: 'scope',
            environmentId: genC.environmentId,
            repairEpoch: 1,
            repairedAt,
            reason: 'non-operator attempt',
            evidenceDigest: sha256('non-op'),
          }),
        ).toThrow();
        const repairProof = h.services.shared!.recordEnvironmentRepairProof(h.tokens.operator, {
          scopeId: 'scope',
          environmentId: genC.environmentId,
          repairEpoch: 1,
          repairedAt,
          reason: 'Synthetic prism runtime repaired',
          evidenceDigest: sha256('repair-proof-1'),
        });
        expect(repairProof.repairEpoch).toBe(1);
        expect(() =>
          h.services.shared!.recordEnvironmentRepairProof(h.tokens.operator, {
            scopeId: 'scope',
            environmentId: genC.environmentId,
            repairEpoch: 1,
            repairedAt,
            reason: 'Non-monotonic replay of epoch 1',
            evidenceDigest: sha256('repair-proof-dup'),
          }),
        ).toThrow();

        // Fresh healthy host sessions strictly after repairedAt (prior 60s sessions expired during 30m wait).
        h.clock.advanceMs(5_000);
        const reRegA = await h.request(
          '/v1/shared/hosts/register',
          {
            ...envelope('re-reg-host-a'),
            scopeId: 'scope',
            hostId: 'host-a',
            agentId: 'agent-a',
            bootId: 'prism-boot-a-resumed',
            runnerType: 'cli',
            provider: 'fake',
            roles: ['planner', 'worker', 'reviewer', 'qa'],
            capabilities: ['typescript', PRISM_CAP],
            workspaceIds: ['ws-a1', 'ws-a2'],
            maxConcurrent: 4,
            protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
            readiness: [],
          },
          h.tokens.hostA,
        );
        expect(reRegA.status, JSON.stringify(reRegA.body)).toBe(200);
        ctx.hostASession = reRegA.body as typeof ctx.hostASession;
        const reRegB = await h.request(
          '/v1/shared/hosts/register',
          {
            ...envelope('re-reg-host-b'),
            scopeId: 'scope',
            hostId: 'host-b',
            agentId: 'agent-b',
            bootId: 'prism-boot-b-ready',
            runnerType: 'cli',
            provider: 'fake',
            roles: ['worker', 'reviewer', 'qa'],
            capabilities: ['typescript', PRISM_CAP],
            workspaceIds: ['ws-b1', 'ws-b2'],
            maxConcurrent: 4,
            protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
            readiness: [
              makeReadinessOffer(h.manifests.work, h.clock.now().getTime()),
              makeReadinessOffer(h.manifests.review, h.clock.now().getTime()),
              makeReadinessOffer(h.manifests.qa, h.clock.now().getTime()),
            ],
          },
          h.tokens.hostB,
        );
        expect(reRegB.status, JSON.stringify(reRegB.body)).toBe(200);
        ctx.hostBSession = reRegB.body as typeof ctx.hostBSession;
        h.services.shared!.sweepVerificationRecovery();
        const afterRequeue = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const requeuedJob = afterRequeue.coordination!.verificationJobs![0]!;
        expect(requeuedJob.state).toBe('pending');
        expect(requeuedJob.recovery.replacementsUsed).toBe(1);
        expect(requeuedJob.recovery.waitEscalatedAt).toBeUndefined();
        expect(requeuedJob.recovery.waitingSince).toBeUndefined();
        expect(requeuedJob.eligibilityGeneration).toBeGreaterThan(
          jobAfterClaimC.eligibilityGeneration,
        );

        // --- C2b: Host B claims, reads source-only bundle via MCP bridge, executes in REAL Linux sandbox, reports via MCP ---
        const claimB = await mcpB.call('postbox_shared_verification_claim', {
          ...envelope('c7-vclaim-b'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'checker-proc-b',
          jobId: requeuedJob.jobId,
          expectedEligibilityGeneration: requeuedJob.eligibilityGeneration,
        });
        expect(claimB.isError, JSON.stringify(claimB.body)).toBe(false);
        const runAfterClaimB = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const jobAfterClaimB = runAfterClaimB.coordination!.verificationJobs![0]!;
        const genB = jobAfterClaimB.generations[jobAfterClaimB.generations.length - 1]!;

        const readBundleMcp = await mcpB.call('postbox_pool_verification_bundle_read', {
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'checker-proc-b',
          jobId: jobAfterClaimB.jobId,
          generation: genB.generation,
          leaseId: genB.leaseId,
          token: String(claimB.body.token),
          transferKey,
        });
        expect(readBundleMcp.isError, JSON.stringify(readBundleMcp.body)).toBe(false);
        const beforeScratchEntries = new Set(readdirSync(h.scratchBase));

        const execOut = await executeApprovedVerificationProfile({
          manifest: h.manifests.work,
          registry: h.registry,
          scratchBaseDir: h.scratchBase,
          checkoutRoots: [h.repo.workDir],
          now: () => h.clock.now(),
          ttlMs: 120_000,
          attestationSigner: {
            keyId: h.keys.hostB.keyId,
            privateKeyPem: h.keys.hostB.privateKeyPem,
          },
          job: {
            jobId: jobAfterClaimB.jobId,
            generation: genB.generation,
            leaseId: genB.leaseId,
            token: String(claimB.body.token),
            claimNonce: String(claimB.body.claimNonce),
            stage: jobAfterClaimB.stage,
            target: jobAfterClaimB.target,
            policyDigest: jobAfterClaimB.policyDigest,
            inputDigest: jobAfterClaimB.inputDigest,
            requiredChecksDigest: jobAfterClaimB.requiredChecksDigest,
            profileDigest: jobAfterClaimB.profileDigest,
            inputsDigest: jobAfterClaimB.inputsDigest,
            environmentId: genB.environmentId,
            transferKey,
          },
          bundle: readBundleMcp.body as never,
        });
        expect(execOut.cleanedUp).toBe(true);
        expect(execOut.envelope.result.outcome).toBe('pass');
        expect(new Set(readdirSync(h.scratchBase))).toEqual(beforeScratchEntries);

        const passReportArgs = {
          ...envelope('c7-pass-report-b'),
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'checker-proc-b',
          ...execOut.envelope,
        };
        const passRes = await mcpB.call('postbox_shared_verification_report', passReportArgs);
        expect(passRes.isError, JSON.stringify(passRes.body)).toBe(false);

        // Exact idempotent replay returns identical receipt; conflicting replay is rejected.
        const replayPass = await mcpB.call('postbox_shared_verification_report', passReportArgs);
        expect(replayPass.isError).toBe(false);
        expect(passRes.body.replayed).toBe(false);
        expect(replayPass.body).toEqual({ ...passRes.body, replayed: true });
        const conflictReplay = await mcpB.call('postbox_shared_verification_report', {
          ...passReportArgs,
          requestId: 'c7-pass-conflict',
          result: {
            ...passReportArgs.result,
            outcome: 'assertion_failure',
            reason: 'assertion_failed',
          },
        });
        expect(conflictReplay.isError).toBe(true);

        // Passing work check MUST NOT auto-complete work or publish review or PR.
        expect(h.store.getTask(TENANT_ID, ctx.taskId)!.state).not.toBe('completed');
        expect(h.pullRequests).toHaveLength(0);

        // --- C3 Phase 2: Original producer resumes same assignment, pushes, records attempt, completes ---
        const resumeInbox = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'resume-inbox',
            scopeId: 'scope',
            sessionId: ctx.hostASession.sessionId,
            generation: ctx.hostASession.generation,
            role: 'worker',
            limit: 50,
            waitMs: 0,
          },
          h.tokens.hostA,
        );
        const resumeInvite = (resumeInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const resumedClaim = await h.request(
          '/v1/shared/claims',
          {
            ...envelope('c3-resume-claim'),
            runId: ctx.runId,
            sessionId: ctx.hostASession.sessionId,
            generation: ctx.hostASession.generation,
            kind: 'work',
            taskId: ctx.taskId,
            expectedAttempt: 0,
            processInstanceId: 'worker-proc-a-resumed',
            invitationMessageId: resumeInvite.messageId,
            expectedEligibilityGeneration: resumeInvite.eligibilityGeneration,
          },
          h.tokens.hostA,
        );
        expect(resumedClaim.status, JSON.stringify(resumedClaim.body)).toBe(200);
        expect(resumedClaim.body.assignmentId).toBe(ctx.workAssignment.assignmentId);
        expect(resumedClaim.body.token).not.toBe(ctx.workAssignment.token);

        // Publish artifacts & push original commit & record_attempt under active resumed lease
        const sourceJson = JSON.stringify({ files: h.repo.candidateFiles });
        const evidenceJson = JSON.stringify({ check: PRISM_WORK_CHECK, passed: true });
        const evidenceDigest = sha256(evidenceJson);
        const pubArt = await h.poolInvites.uploadArtifacts(h.tokens.hostA, {
          ...envelope('c3-upload-artifacts'),
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: String(resumedClaim.body.assignmentId),
          token: String(resumedClaim.body.token),
          processInstanceId: String(resumedClaim.body.processInstanceId),
          manifest: sourceJson,
          evidence: evidenceJson,
          files: [],
        });
        expect(pubArt.sourceUri).toContain('/source-');
        expect(pubArt.evidenceUri).toContain('/evidence-');
        git(h.repo.workDir, ['push', 'origin', `${h.repo.candidateSha}:refs/heads/postbox/task-0`]);
        const recorded = await h.poolInvites.gitState(h.tokens.hostA, {
          ...envelope('c3-record-attempt'),
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: String(resumedClaim.body.assignmentId),
          token: String(resumedClaim.body.token),
          processInstanceId: String(resumedClaim.body.processInstanceId),
          action: 'record_attempt',
          baseSha: h.repo.baseSha,
          reviewedSha: h.repo.candidateSha,
          sourceDigest: h.repo.candidateSourceDigest,
        });
        expect(recorded.run?.baseSha).toBe(h.repo.baseSha);
        const completeRes = await h.request(
          '/v1/shared/outcomes',
          {
            ...envelope('c3-complete-1'),
            runId: ctx.runId,
            sessionId: ctx.hostASession.sessionId,
            generation: ctx.hostASession.generation,
            processInstanceId: resumedClaim.body.processInstanceId,
            assignmentId: resumedClaim.body.assignmentId,
            token: resumedClaim.body.token,
            taskId: ctx.taskId,
            attempt: 0,
            outcome: 'completed',
            sourceDigest: h.repo.candidateSourceDigest,
            evidenceDigest,
            checks: [{ name: 'test', status: 'pass', evidenceDigest }],
            artifacts: [
              {
                kind: 'source',
                uri: `${ARTIFACT_ORIGIN}/source/${h.repo.candidateSourceDigest}`,
                digest: h.repo.candidateSourceDigest,
                shareWithTaskIds: [ctx.taskId],
              },
              {
                kind: 'evidence',
                uri: `${ARTIFACT_ORIGIN}/evidence/${evidenceDigest}`,
                digest: evidenceDigest,
                shareWithTaskIds: [ctx.taskId],
              },
            ],
            verificationResults: [passRes.body.acceptedResult],
          },
          h.tokens.hostA,
        );
        expect(completeRes.status, JSON.stringify(completeRes.body)).toBe(200);
        expect(h.store.getTask(TENANT_ID, ctx.taskId)!.state).toBe('completed');

        // --- C4: Independent review recovery + repeated BLOCKED_VERIFICATION after check passed ---
        const claimReview = async (reqId: string) => {
          const revInbox = await h.request(
            '/v1/shared/inbox',
            {
              contractVersion: '1.0',
              correlationId: `${reqId}-inbox`,
              scopeId: 'scope',
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              role: 'reviewer',
              limit: 50,
              waitMs: 0,
            },
            h.tokens.hostB,
          );
          const inv = (revInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
          const c = await h.request(
            '/v1/shared/claims',
            {
              ...envelope(reqId),
              runId: ctx.runId,
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              kind: 'review',
              taskId: ctx.taskId,
              expectedAttempt: 0,
              expectedSourceDigest: h.repo.candidateSourceDigest,
              processInstanceId: `${reqId}-proc`,
              invitationMessageId: inv.messageId,
            },
            h.tokens.hostB,
          );
          expect(c.status, JSON.stringify(c.body)).toBe(200);
          return c.body as Record<string, unknown>;
        };

        const rev1 = await claimReview('c4-rev-1');
        // Premature SHIP blocked while review check missing
        const premShip = await h.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-prem-ship'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: rev1.processInstanceId,
            assignmentId: rev1.assignmentId,
            token: rev1.token,
            taskId: ctx.taskId,
            attempt: 0,
            sourceDigest: h.repo.candidateSourceDigest,
            evidenceDigest: sha256('rev-prem'),
            decision: 'SHIP',
            feedback: 'Premature ship',
          },
          h.tokens.hostB,
        );
        expect(premShip.status).toBe(409);
        expect(premShip.body.code).toBe('DEPENDENCY_BLOCKED');

        const revBlock1 = await h.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-block-1'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: rev1.processInstanceId,
            assignmentId: rev1.assignmentId,
            token: rev1.token,
            taskId: ctx.taskId,
            attempt: 0,
            sourceDigest: h.repo.candidateSourceDigest,
            evidenceDigest: sha256('rev-block-1'),
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Need prism review check',
            unavailableCheckIds: [PRISM_REVIEW_CHECK],
            findings: [],
          },
          h.tokens.hostB,
        );
        expect(revBlock1.status, JSON.stringify(revBlock1.body)).toBe(200);
        expect(h.store.getTask(TENANT_ID, ctx.taskId)!.attempt).toBe(0);
        expect(
          h.store
            .getSharedRun(TENANT_ID, ctx.runId)!
            .coordination!.quarantines.filter((q) => q.assignmentId === rev1.assignmentId),
        ).toHaveLength(0);

        // Execute and pass review verification job on Host B
        const revVinbox = await mcpB.call('postbox_shared_verification_inbox', {
          ...envelope('c4-vinbox'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
        });
        const revJobItem = (revVinbox.body.items as Array<Record<string, unknown>>)[0]!;
        const revJobClaim = await mcpB.call('postbox_shared_verification_claim', {
          ...envelope('c4-vclaim'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'c4-checker',
          jobId: revJobItem.jobId,
          expectedEligibilityGeneration: revJobItem.eligibilityGeneration,
        });
        const revRun = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const revJob = revRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === revJobItem.jobId,
        )!;
        const revGen = revJob.generations[revJob.generations.length - 1]!;
        const revTransferKey = revJob.transferKey ?? `transfer-c4-${revJob.jobId}`;
        revJob.transferKey = revTransferKey;
        revRun.coordination!.verificationBundles ??= [];
        let revBundle = revRun.coordination!.verificationBundles.find(
          (b) => b.transferKey === revTransferKey,
        );
        if (!revBundle) {
          revBundle = {
            transferKey: revTransferKey,
            bundleDigest: sha256(`prism-review-bundle-${revTransferKey}`),
            scopeId: 'scope',
            runId: ctx.runId,
            stage: 'review',
            target: revJob.target,
            createdAt: h.clock.now().toISOString(),
          };
          revRun.coordination!.verificationBundles.push(revBundle);
          h.store.putSharedRun(revRun);
        }
        const revPassRes = await mcpB.call(
          'postbox_shared_verification_report',
          makeSignedPrismReport({
            keyPair: h.keys.hostB,
            job: revJob,
            generation: revGen,
            sessionId: ctx.hostBSession.sessionId,
            sessionGeneration: ctx.hostBSession.generation,
            leaseToken: String(revJobClaim.body.token),
            claimNonce: String(revJobClaim.body.claimNonce),
            nowMs: h.clock.now().getTime(),
            requestId: 'c4-pass',
            bundleDigest: revBundle.bundleDigest,
            outcome: 'pass',
          }),
        );
        expect(revPassRes.isError, JSON.stringify(revPassRes.body)).toBe(false);

        // Repeated BLOCKED_VERIFICATION AFTER check already passed -> handled cleanly without cap burn!
        const rev2 = await claimReview('c4-rev-2');
        const revBlockAfterPass = await h.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-block-after-pass'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: rev2.processInstanceId,
            assignmentId: rev2.assignmentId,
            token: rev2.token,
            taskId: ctx.taskId,
            attempt: 0,
            sourceDigest: h.repo.candidateSourceDigest,
            evidenceDigest: sha256('rev-block-2'),
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Repeated review block after pass',
            unavailableCheckIds: [PRISM_REVIEW_CHECK],
            findings: [],
          },
          h.tokens.hostB,
        );
        expect(revBlockAfterPass.status, JSON.stringify(revBlockAfterPass.body)).toBe(200);
        expect(h.store.getTask(TENANT_ID, ctx.taskId)!.attempt).toBe(0);

        // Fresh independent review emits genuine SHIP
        const rev3 = await claimReview('c4-rev-3');
        const shipRes = await h.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-ship'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: rev3.processInstanceId,
            assignmentId: rev3.assignmentId,
            token: rev3.token,
            taskId: ctx.taskId,
            attempt: 0,
            sourceDigest: h.repo.candidateSourceDigest,
            evidenceDigest: sha256('rev-ship'),
            decision: 'SHIP',
            feedback: 'Independent SHIP after verified prism checks',
          },
          h.tokens.hostB,
        );
        expect(shipRes.status, JSON.stringify(shipRes.body)).toBe(200);

        // --- C5: Integrated QA recovery + repeated QA_BLOCKED_VERIFICATION after pass -> single PR ---
        h.store.upsertTaskAttemptGit({
          tenantId: TENANT_ID,
          crewRunId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          baseSha: h.repo.baseSha,
          reviewedSha: h.repo.candidateSha,
          integratedSha: h.repo.candidateSha,
          rescueRef: null,
          updatedAt: h.clock.now().toISOString(),
        });
        h.store.upsertRunGitState({
          tenantId: TENANT_ID,
          crewRunId: ctx.runId,
          baseBranch: 'main',
          baseSha: h.repo.baseSha,
          integrationBranch: `postbox/run-${ctx.runId}`,
          integrationSha: h.repo.candidateSha,
          updatedAt: h.clock.now().toISOString(),
        });
        const runForDelivery = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const recRes = await h.request(
          '/v1/shared/reconcile',
          {
            ...envelope('reconcile-to-qa'),
            runId: runForDelivery.runId,
          },
          h.tokens.operator,
        );
        expect(recRes.status, JSON.stringify(recRes.body)).toBe(200);
        const claimQa = async (reqId: string) => {
          const qaInbox = await h.request(
            '/v1/shared/inbox',
            {
              contractVersion: '1.0',
              correlationId: `${reqId}-inbox`,
              scopeId: 'scope',
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              role: 'qa',
              limit: 50,
              waitMs: 0,
            },
            h.tokens.hostB,
          );
          const inv = (qaInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
          const c = await h.request(
            '/v1/shared/claims',
            {
              ...envelope(reqId),
              runId: ctx.runId,
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              kind: 'qa',
              expectedAttempt: 0,
              expectedIntegrationSha: h.repo.candidateSha,
              processInstanceId: `${reqId}-proc`,
              invitationMessageId: inv.messageId,
            },
            h.tokens.hostB,
          );
          expect(c.status, JSON.stringify(c.body)).toBe(200);
          return c.body as Record<string, unknown>;
        };

        const qa1 = await claimQa('c5-qa-1');
        const qaBlock1 = await h.request(
          '/v1/shared/qa/verdicts',
          {
            ...envelope('c5-block-1'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: qa1.processInstanceId,
            assignmentId: qa1.assignmentId,
            token: qa1.token,
            attempt: 0,
            reviewedIntegrationSha: h.repo.candidateSha,
            headSha: h.repo.candidateSha,
            observedTreeSha: h.repo.candidateTreeSha,
            worktreeDirty: false,
            verdict: 'QA_BLOCKED_VERIFICATION',
            criteriaChecks: [],
            commandEvidence: [],
            findings: [],
            unavailableCheckIds: [PRISM_QA_CHECK],
          },
          h.tokens.hostB,
        );
        expect(qaBlock1.status, JSON.stringify(qaBlock1.body)).toBe(200);
        expect(h.store.getSharedRun(TENANT_ID, ctx.runId)!.qaAttempt).toBe(0);
        expect(h.pullRequests).toHaveLength(0);

        const qaVinbox = await mcpB.call('postbox_shared_verification_inbox', {
          ...envelope('c5-vinbox'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
        });
        const qaJobItem = (qaVinbox.body.items as Array<Record<string, unknown>>)[0]!;
        const qaJobClaim = await mcpB.call('postbox_shared_verification_claim', {
          ...envelope('c5-vclaim'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'c5-checker',
          jobId: qaJobItem.jobId,
          expectedEligibilityGeneration: qaJobItem.eligibilityGeneration,
        });
        const qaRun = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
        const qaJob = qaRun.coordination!.verificationJobs!.find(
          (j) => j.jobId === qaJobItem.jobId,
        )!;
        const qaGen = qaJob.generations[qaJob.generations.length - 1]!;
        const qaTransferKey = qaJob.transferKey ?? `transfer-c5-${qaJob.jobId}`;
        qaJob.transferKey = qaTransferKey;
        qaRun.coordination!.verificationBundles ??= [];
        let qaBundle = qaRun.coordination!.verificationBundles.find(
          (b) => b.transferKey === qaTransferKey,
        );
        if (!qaBundle) {
          qaBundle = {
            transferKey: qaTransferKey,
            bundleDigest: sha256(`prism-qa-bundle-${qaTransferKey}`),
            scopeId: 'scope',
            runId: ctx.runId,
            stage: 'qa',
            target: qaJob.target,
            createdAt: h.clock.now().toISOString(),
          };
          qaRun.coordination!.verificationBundles.push(qaBundle);
          h.store.putSharedRun(qaRun);
        }
        const qaPassCheck = await mcpB.call(
          'postbox_shared_verification_report',
          makeSignedPrismReport({
            keyPair: h.keys.hostB,
            job: qaJob,
            generation: qaGen,
            sessionId: ctx.hostBSession.sessionId,
            sessionGeneration: ctx.hostBSession.generation,
            leaseToken: String(qaJobClaim.body.token),
            claimNonce: String(qaJobClaim.body.claimNonce),
            nowMs: h.clock.now().getTime(),
            requestId: 'c5-check-pass',
            bundleDigest: qaBundle.bundleDigest,
            outcome: 'pass',
          }),
        );
        expect(qaPassCheck.isError, JSON.stringify(qaPassCheck.body)).toBe(false);
        expect(h.pullRequests).toHaveLength(0);

        // Repeated QA_BLOCKED_VERIFICATION AFTER check passed -> handled cleanly without rework/PR
        const qa2 = await claimQa('c5-qa-2');
        const qaBlockAfterPass = await h.request(
          '/v1/shared/qa/verdicts',
          {
            ...envelope('c5-block-after-pass'),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            processInstanceId: qa2.processInstanceId,
            assignmentId: qa2.assignmentId,
            token: qa2.token,
            attempt: 0,
            reviewedIntegrationSha: h.repo.candidateSha,
            headSha: h.repo.candidateSha,
            observedTreeSha: h.repo.candidateTreeSha,
            worktreeDirty: false,
            verdict: 'QA_BLOCKED_VERIFICATION',
            criteriaChecks: [],
            commandEvidence: [],
            findings: [],
            unavailableCheckIds: [PRISM_QA_CHECK],
          },
          h.tokens.hostB,
        );
        expect(qaBlockAfterPass.status, JSON.stringify(qaBlockAfterPass.body)).toBe(200);
        expect(h.store.getSharedRun(TENANT_ID, ctx.runId)!.qaAttempt).toBe(0);
        expect(h.pullRequests).toHaveLength(0);

        // Fresh independent QA emits QA_PASS -> exactly ONE PR; replay stays ONE PR
        const qa3 = await claimQa('c5-qa-3');
        const qaPassPayload = {
          ...envelope('c5-qa-pass'),
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          generation: ctx.hostBSession.generation,
          processInstanceId: qa3.processInstanceId,
          assignmentId: qa3.assignmentId,
          token: qa3.token,
          attempt: 0,
          reviewedIntegrationSha: h.repo.candidateSha,
          headSha: h.repo.candidateSha,
          observedTreeSha: h.repo.candidateTreeSha,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [
            { criterion: 'Prism checks verified', passed: true, evidence: 'real linux sandbox' },
          ],
          commandEvidence: [{ command: PRISM_QA_CHECK, exitCode: 0, evidence: 'ok' }],
          findings: [],
        };
        const qaPassRes = await h.request('/v1/shared/qa/verdicts', qaPassPayload, h.tokens.hostB);
        expect(qaPassRes.status, JSON.stringify(qaPassRes.body)).toBe(200);
        expect(h.pullRequests).toHaveLength(1);
        expect(h.upsertPullRequest).toHaveBeenCalledTimes(1);

        const qaPassReplay = await h.request(
          '/v1/shared/qa/verdicts',
          qaPassPayload,
          h.tokens.hostB,
        );
        expect(qaPassReplay.status).toBe(200);
        expect(qaPassReplay.body).toEqual(qaPassRes.body);
        expect(h.upsertPullRequest).toHaveBeenCalledTimes(1);

        void mcpA;
      } finally {
        await h.close();
      }
    },
    60_000,
  );

  it('enforces auth/revocation, default-off grants, protocol isolation, source-only ingress, local_only rejection, negative/stale evidence, suspect fence, and A5 disabled', async () => {
    const h = await openPrismHarness(kind);
    try {
      const ctx = await bootstrapScopeAndWork(h, {
        hostAHasPrism: false,
        hostBReady: true,
        hostCReady: true,
      });

      // 1. Default-off verificationGrant & legacy protocol isolation & wrong audience
      const legacyVinbox = await h.request(
        '/v1/shared/verification/inbox',
        {
          ...envelope('neg-legacy-vinbox'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.legacySession.sessionId,
          sessionGeneration: ctx.legacySession.generation,
        },
        h.tokens.legacy,
      );
      expect(legacyVinbox.status).toBe(403);

      h.credentials[5]!.audience = 'legacy';
      const wrongAudVinbox = await h.request(
        '/v1/shared/verification/inbox',
        {
          ...envelope('neg-wrong-aud'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
        },
        h.tokens.wrongAud,
      );
      expect(wrongAudVinbox.status).toBe(401);

      // 2. local_only receipt is strictly non-transferable cross-host
      const localOnlyReceipt: VerificationCandidateReceipt = {
        candidate: {
          kind: 'candidate',
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          workAttempt: 0,
          originalProducerMemberId: String(ctx.workAssignment.memberId),
          originalProducerUserId: 'user-a',
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
        },
        durability: 'local_only',
        ref: `refs/postbox/candidates/scope/${ctx.runId}/${ctx.taskId}/a0/${h.repo.candidateSha}`,
        preservedAt: h.clock.now().toISOString(),
        receiptDigest: sha256(`local-only-${ctx.runId}-${ctx.taskId}`),
      };
      expect(() => assertCrossHostTransferableReceipt(localOnlyReceipt)).toThrow();

      // 3. Source-only ingress rejects .git, secrets, traversal, and symlinks
      for (const [label, badFiles] of [
        [
          '.git/config',
          [{ path: '.git/config', bytes: Buffer.from('x').toString('base64'), mode: 'file' }],
        ],
        [
          '.env',
          [{ path: '.env', bytes: Buffer.from('SECRET=1').toString('base64'), mode: 'file' }],
        ],
        [
          'traversal',
          [{ path: '../escape.txt', bytes: Buffer.from('x').toString('base64'), mode: 'file' }],
        ],
        [
          'symlink',
          [{ path: 'src/link', bytes: Buffer.from('target').toString('base64'), mode: 'symlink' }],
        ],
      ] as const) {
        const badUp = await h.request(
          '/v1/shared/verification-bundles',
          {
            scopeId: 'scope',
            runId: ctx.runId,
            taskId: ctx.taskId,
            attempt: 0,
            sessionId: ctx.hostASession.sessionId,
            generation: ctx.hostASession.generation,
            assignmentId: ctx.workAssignment.assignmentId,
            token: ctx.workAssignment.token,
            processInstanceId: ctx.workAssignment.processInstanceId,
            baseSha: h.repo.baseSha,
            commitSha: h.repo.candidateSha,
            treeSha: h.repo.candidateTreeSha,
            sourceDigest: h.repo.candidateSourceDigest,
            files: [...h.repo.candidateFiles, ...badFiles],
            deletions: h.repo.candidateDeletions,
          },
          h.tokens.hostA,
        );
        expect(badUp.status, `${label} should fail closed`).toBeGreaterThanOrEqual(400);
      }

      // 4. Valid upload + defer -> test negative/stale evidence, unknown reprobe, proof timing, suspect quarantine
      const goodUp = await h.request(
        '/v1/shared/verification-bundles',
        {
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          processInstanceId: ctx.workAssignment.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          files: h.repo.candidateFiles,
          deletions: h.repo.candidateDeletions,
        },
        h.tokens.hostA,
      );
      expect(goodUp.status, JSON.stringify(goodUp.body)).toBe(200);
      const transferKey = String(goodUp.body.transferKey);
      const bundleDigest = String(goodUp.body.bundleDigest);

      const deferRes = await h.request(
        '/v1/shared/outcomes',
        {
          ...envelope('neg-defer'),
          runId: ctx.runId,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          processInstanceId: ctx.workAssignment.processInstanceId,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          taskId: ctx.taskId,
          attempt: 0,
          outcome: 'deferred_verification',
          evidenceDigest: bundleDigest,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          transferKey,
          unavailableCheckIds: [PRISM_WORK_CHECK],
        },
        h.tokens.hostA,
      );
      expect(deferRes.status).toBe(200);

      const vjob = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!;
      const vclaim = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('neg-vclaim-b'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'neg-proc-b',
          jobId: vjob.jobId,
          expectedEligibilityGeneration: vjob.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(vclaim.status).toBe(200);
      const genB = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!
        .generations[0]!;

      // 4a. Tampered signature rejected
      const tampered = makeSignedPrismReport({
        keyPair: h.keys.hostB,
        job: vjob,
        generation: genB,
        sessionId: ctx.hostBSession.sessionId,
        sessionGeneration: ctx.hostBSession.generation,
        leaseToken: String(vclaim.body.token),
        claimNonce: String(vclaim.body.claimNonce),
        nowMs: h.clock.now().getTime(),
        requestId: 'neg-tampered',
        bundleDigest,
        attestationOverrides: { signature: Buffer.alloc(64, 1).toString('base64') },
      });
      expect(
        (await h.request('/v1/shared/verification/report', tampered, h.tokens.hostB)).status,
      ).toBe(403);

      // 4b. Proof timing: probedAt before gen.createdAt rejected
      const staleProbeTime = makeSignedPrismReport({
        keyPair: h.keys.hostB,
        job: vjob,
        generation: genB,
        sessionId: ctx.hostBSession.sessionId,
        sessionGeneration: ctx.hostBSession.generation,
        leaseToken: String(vclaim.body.token),
        claimNonce: String(vclaim.body.claimNonce),
        nowMs: h.clock.now().getTime(),
        requestId: 'neg-stale-probe-time',
        bundleDigest,
        reprobeOverrides: {
          probedAt: new Date(Date.parse(genB.createdAt) - 10_000).toISOString(),
        },
      });
      expect(
        (await h.request('/v1/shared/verification/report', staleProbeTime, h.tokens.hostB)).status,
      ).toBeGreaterThanOrEqual(400);

      // 4c. Signed negative unknown reprobe stays escalated (no C6 retry, single owner escalation)
      const unknownRep = makeSignedPrismReport({
        keyPair: h.keys.hostB,
        job: vjob,
        generation: genB,
        sessionId: ctx.hostBSession.sessionId,
        sessionGeneration: ctx.hostBSession.generation,
        leaseToken: String(vclaim.body.token),
        claimNonce: String(vclaim.body.claimNonce),
        nowMs: h.clock.now().getTime(),
        requestId: 'neg-unknown-reprobe',
        bundleDigest,
        outcome: 'unknown',
        reason: 'untrusted_observation',
      });
      const unknownRes = await h.request(
        '/v1/shared/verification/report',
        unknownRep,
        h.tokens.hostB,
      );
      expect(unknownRes.status, JSON.stringify(unknownRes.body)).toBe(200);
      const afterUnknown = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!
        .verificationJobs![0]!;
      expect(afterUnknown.state).toBe('escalated');
      expect(afterUnknown.recovery.replacementsUsed).toBe(0);
      expect(afterUnknown.recovery.exhaustedEscalatedAt).toBeDefined();

      // 4d. EnvironmentId stability across session/probe churn
      const env1 = deriveVerificationEnvironmentId({
        hostId: 'host-b',
        poolId: 'pool-b',
        sandboxBoundaryId: SANDBOX_ID,
        executorRef: PRISM_EXEC_REF,
        profileDigest: h.manifests.work.profileDigest,
        inputsDigest: h.manifests.work.inputsDigest,
      });
      expect(env1).toBe(genB.environmentId);

      // 5. A5 evidence_only remains disabled
      const a5Outcome = await h.request(
        '/v1/shared/outcomes',
        {
          ...envelope('neg-a5'),
          runId: ctx.runId,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          processInstanceId: 'any',
          assignmentId: 'any',
          token: 't'.repeat(43),
          taskId: ctx.taskId,
          attempt: 0,
          outcome: 'completed',
          deliveryMode: 'evidence_only',
          summary: 'Must fail closed',
          sourceDigest: h.repo.candidateSourceDigest,
          evidenceDigest: sha256('a5'),
          checks: [],
          artifacts: [],
        },
        h.tokens.hostA,
      );
      expect(a5Outcome.status).toBeGreaterThanOrEqual(400);

      // 6. Revoked credential fails immediately
      h.credentials[2]!.revokedAt = h.clock.now().toISOString();
      const revokedRes = await h.request(
        '/v1/shared/verification/inbox',
        {
          ...envelope('neg-revoked'),
          scopeId: 'scope',
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
        },
        h.tokens.hostB,
      );
      expect(revokedRes.status).toBe(401);

      // Unused helper references kept explicitly documented via policy sanity check.
      const effective = deriveEffectiveVerificationPolicy(makePrismPolicy(h.manifests) as never, {
        issueLabels: ['prism'],
        paths: ['src/prism-core.txt'],
      });
      expect(effective.stageChecks.work).toContain(PRISM_WORK_CHECK);
      expect(effective.stageChecks.review).toContain(PRISM_REVIEW_CHECK);
      expect(effective.stageChecks.qa).toContain(PRISM_QA_CHECK);
      const validated = validateApprovedProfileManifest(h.manifests.work, h.registry);
      expect(validated.profileDigest).toBe(h.manifests.work.profileDigest);
      void (null as unknown as SharedRunRecord);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('covers grant_put widening ceiling, verification_renew parity, C6 concurrent sweep race, budget exhaustion, and pin divergence', async () => {
    const h = await openPrismHarness(kind);
    try {
      const ctx = await bootstrapScopeAndWork(h, {
        hostAHasPrism: false,
        hostBReady: true,
        hostCReady: true,
      });
      const mcpB = await h.mcpClient(h.tokens.hostB, 'host-b');

      // A. grant_put cannot widen beyond credential ceiling (legacy has no verificationGrant).
      const widenRes = await h.request(
        '/v1/shared/grants/put',
        {
          ...envelope('neg-widen-grant'),
          scopeId: 'scope',
          poolId: 'pool-legacy',
          expectedRevision: 1,
          roles: ['worker', 'reviewer', 'qa'],
          capabilities: ['typescript', PRISM_CAP],
          workspaces: [{ id: 'ws-legacy', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          maxConcurrent: 2,
          enabled: true,
          verificationGrant: h.credentials[2]!.verificationGrant,
        },
        h.tokens.legacy,
      );
      expect(widenRes.status).toBe(403);

      // B. Upload valid bundle & defer work to create work verification job.
      const up = await h.request(
        '/v1/shared/verification-bundles',
        {
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          processInstanceId: ctx.workAssignment.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          files: h.repo.candidateFiles,
          deletions: h.repo.candidateDeletions,
        },
        h.tokens.hostA,
      );
      expect(up.status).toBe(200);
      const bundleDigest = String(up.body.bundleDigest);
      const deferRes = await h.request(
        '/v1/shared/outcomes',
        {
          ...envelope('c6e-defer'),
          runId: ctx.runId,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          processInstanceId: ctx.workAssignment.processInstanceId,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          taskId: ctx.taskId,
          attempt: 0,
          outcome: 'deferred_verification',
          evidenceDigest: bundleDigest,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          transferKey: String(up.body.transferKey),
          unavailableCheckIds: [PRISM_WORK_CHECK],
        },
        h.tokens.hostA,
      );
      expect(deferRes.status).toBe(200);
      const job0 = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!;

      // C. Wrong scopeId / wrong runId / stale eligibility generation rejected.
      const wrongScopeClaim = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c6e-wrong-scope'),
          runId: ctx.runId,
          scopeId: 'other-scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'proc-ws',
          jobId: job0.jobId,
          expectedEligibilityGeneration: job0.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(wrongScopeClaim.status).toBeGreaterThanOrEqual(400);

      const staleGenClaim = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c6e-stale-gen'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'proc-sg',
          jobId: job0.jobId,
          expectedEligibilityGeneration: job0.eligibilityGeneration + 5,
        },
        h.tokens.hostB,
      );
      expect(staleGenClaim.status).toBe(409);

      // D. Claim on Host B + HTTP/MCP verification_renew parity + stale renew rejection.
      const claimB1 = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c6e-claim-b1'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'proc-b1',
          jobId: job0.jobId,
          expectedEligibilityGeneration: job0.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(claimB1.status).toBe(200);
      const runB1 = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
      const jobB1 = runB1.coordination!.verificationJobs![0]!;
      const genB1 = jobB1.generations[0]!;
      h.clock.advanceMs(5_000);
      const renewArgs = {
        ...envelope('c6e-renew-1'),
        runId: ctx.runId,
        sessionId: ctx.hostBSession.sessionId,
        sessionGeneration: ctx.hostBSession.generation,
        processInstanceId: 'proc-b1',
        jobId: jobB1.jobId,
        generation: genB1.generation,
        leaseId: genB1.leaseId,
        token: String(claimB1.body.token),
        expectedLeaseRevision: 0,
        renewSequence: 1,
      };
      const httpRenew = await h.request('/v1/shared/verification/renew', renewArgs, h.tokens.hostB);
      expect(httpRenew.status, JSON.stringify(httpRenew.body)).toBe(200);
      expect(httpRenew.body.leaseRevision).toBe(1);
      const staleMcpRenew = await mcpB.call('postbox_shared_verification_renew', {
        ...renewArgs,
        requestId: 'c6e-renew-stale',
      });
      expect(staleMcpRenew.isError).toBe(true);
      expect(staleMcpRenew.body.code).toBe('STALE_REVISION');

      // E. Pin divergence on reprobe is exercised below on a separate job (it classifies as 'unknown' -> escalated, never 'unavailable').

      // F. Confirmed infra failure on Host B + concurrent sweep race -> at most 1 replacement.
      const unavailB = makeSignedPrismReport({
        keyPair: h.keys.hostB,
        job: jobB1,
        generation: genB1,
        sessionId: ctx.hostBSession.sessionId,
        sessionGeneration: ctx.hostBSession.generation,
        leaseToken: String(claimB1.body.token),
        claimNonce: String(claimB1.body.claimNonce),
        nowMs: h.clock.now().getTime(),
        requestId: 'c6e-unavail-b',
        bundleDigest,
        outcome: 'unavailable',
        reason: 'runtime_unavailable',
      });
      expect(
        (await h.request('/v1/shared/verification/report', unavailB, h.tokens.hostB)).status,
      ).toBe(200);
      const [s1, s2] = await Promise.all([
        Promise.resolve().then(() => h.services.shared!.sweepVerificationRecovery()),
        Promise.resolve().then(() => h.services.shared!.sweepVerificationRecovery()),
      ]);
      void s1;
      void s2;
      const afterRace = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!
        .verificationJobs![0]!;
      expect(afterRace.state).toBe('pending');
      expect(afterRace.recovery.replacementsUsed).toBe(1);

      // G. 2nd confirmed infra failure on Host C exhausts budget -> single sanitized escalation, no resurrection.
      const claimC2 = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c6e-claim-c2'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostCSession.sessionId,
          sessionGeneration: ctx.hostCSession.generation,
          processInstanceId: 'proc-c2',
          jobId: afterRace.jobId,
          expectedEligibilityGeneration: afterRace.eligibilityGeneration,
        },
        h.tokens.hostC,
      );
      expect(claimC2.status).toBe(200);
      const runC2 = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
      const jobC2 = runC2.coordination!.verificationJobs![0]!;
      const genC2 = jobC2.generations[jobC2.generations.length - 1]!;
      const unavailC = makeSignedPrismReport({
        keyPair: h.keys.hostC,
        job: jobC2,
        generation: genC2,
        sessionId: ctx.hostCSession.sessionId,
        sessionGeneration: ctx.hostCSession.generation,
        leaseToken: String(claimC2.body.token),
        claimNonce: String(claimC2.body.claimNonce),
        nowMs: h.clock.now().getTime(),
        requestId: 'c6e-unavail-c',
        bundleDigest,
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
      });
      expect(
        (await h.request('/v1/shared/verification/report', unavailC, h.tokens.hostC)).status,
      ).toBe(200);
      h.services.shared!.sweepVerificationRecovery();
      const exhausted = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!
        .verificationJobs![0]!;
      expect(exhausted.state).toBe('escalated');
      expect(exhausted.recovery.replacementsUsed).toBe(1);
      expect(exhausted.recovery.exhaustedEscalatedAt).toBeDefined();
      const serializedEsc = JSON.stringify(exhausted.recovery);
      expect(serializedEsc).not.toContain(h.repo.workDir);
      expect(serializedEsc).not.toContain(h.tokens.hostC);
      expect(serializedEsc).not.toContain(h.tokens.operator);

      // Post-exhaustion repair proof does NOT resurrect escalated job.
      const firstEscAt = exhausted.recovery.exhaustedEscalatedAt;
      h.clock.advanceMs(2_000);
      h.services.shared!.recordEnvironmentRepairProof(h.tokens.operator, {
        scopeId: 'scope',
        environmentId: genC2.environmentId,
        repairEpoch: 1,
        repairedAt: h.clock.now().toISOString(),
        reason: 'Post-exhaustion repair',
        evidenceDigest: sha256('post-exhaust-repair'),
      });
      h.services.shared!.sweepVerificationRecovery();
      const stillEscalated = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!
        .verificationJobs![0]!;
      expect(stillEscalated.state).toBe('escalated');
      expect(stillEscalated.recovery.exhaustedEscalatedAt).toBe(firstEscAt);

      // H. Pin divergence (profileDigest mismatch on reprobe) classifies as 'unknown' (never 'unavailable'), zero C6 retry.
      const hp = await openPrismHarness(kind);
      try {
        const ctxp = await bootstrapScopeAndWork(hp, {
          hostAHasPrism: false,
          hostBReady: true,
          hostCReady: true,
        });
        const upp = await hp.request(
          '/v1/shared/verification-bundles',
          {
            scopeId: 'scope',
            runId: ctxp.runId,
            taskId: ctxp.taskId,
            attempt: 0,
            sessionId: ctxp.hostASession.sessionId,
            generation: ctxp.hostASession.generation,
            assignmentId: ctxp.workAssignment.assignmentId,
            token: ctxp.workAssignment.token,
            processInstanceId: ctxp.workAssignment.processInstanceId,
            baseSha: hp.repo.baseSha,
            commitSha: hp.repo.candidateSha,
            treeSha: hp.repo.candidateTreeSha,
            sourceDigest: hp.repo.candidateSourceDigest,
            files: hp.repo.candidateFiles,
            deletions: hp.repo.candidateDeletions,
          },
          hp.tokens.hostA,
        );
        expect(upp.status).toBe(200);
        const bdp = String(upp.body.bundleDigest);
        expect(
          (
            await hp.request(
              '/v1/shared/outcomes',
              {
                ...envelope('pin-defer'),
                runId: ctxp.runId,
                sessionId: ctxp.hostASession.sessionId,
                generation: ctxp.hostASession.generation,
                processInstanceId: ctxp.workAssignment.processInstanceId,
                assignmentId: ctxp.workAssignment.assignmentId,
                token: ctxp.workAssignment.token,
                taskId: ctxp.taskId,
                attempt: 0,
                outcome: 'deferred_verification',
                evidenceDigest: bdp,
                baseSha: hp.repo.baseSha,
                commitSha: hp.repo.candidateSha,
                treeSha: hp.repo.candidateTreeSha,
                sourceDigest: hp.repo.candidateSourceDigest,
                transferKey: String(upp.body.transferKey),
                unavailableCheckIds: [PRISM_WORK_CHECK],
              },
              hp.tokens.hostA,
            )
          ).status,
        ).toBe(200);
        const jobP = hp.store.getSharedRun(TENANT_ID, ctxp.runId)!.coordination!
          .verificationJobs![0]!;
        const claimP = await hp.request(
          '/v1/shared/verification/claim',
          {
            ...envelope('pin-claim'),
            runId: ctxp.runId,
            scopeId: 'scope',
            sessionId: ctxp.hostBSession.sessionId,
            sessionGeneration: ctxp.hostBSession.generation,
            processInstanceId: 'proc-pin',
            jobId: jobP.jobId,
            expectedEligibilityGeneration: jobP.eligibilityGeneration,
          },
          hp.tokens.hostB,
        );
        expect(claimP.status).toBe(200);
        const genP = hp.store.getSharedRun(TENANT_ID, ctxp.runId)!.coordination!
          .verificationJobs![0]!.generations[0]!;
        const pinDivRes = await hp.request(
          '/v1/shared/verification/report',
          makeSignedPrismReport({
            keyPair: hp.keys.hostB,
            job: jobP,
            generation: genP,
            sessionId: ctxp.hostBSession.sessionId,
            sessionGeneration: ctxp.hostBSession.generation,
            leaseToken: String(claimP.body.token),
            claimNonce: String(claimP.body.claimNonce),
            nowMs: hp.clock.now().getTime(),
            requestId: 'c6e-pin-diverge',
            bundleDigest: bdp,
            outcome: 'unavailable',
            reason: 'runtime_unavailable',
            reprobeOverrides: { profileDigest: sha256('diverged-profile') },
          }),
          hp.tokens.hostB,
        );
        expect(pinDivRes.status, JSON.stringify(pinDivRes.body)).toBe(200);
        const afterPin = hp.store.getSharedRun(TENANT_ID, ctxp.runId)!.coordination!
          .verificationJobs![0]!;
        expect(afterPin.state).toBe('escalated');
        expect(afterPin.recovery.replacementsUsed).toBe(0);
        expect(afterPin.recovery.exhaustedEscalatedAt).toBeDefined();
        expect(pinDivRes.body.outcome).toBe('unknown');
      } finally {
        await hp.close();
      }
    } finally {
      await h.close();
    }
  }, 60_000);

  it('covers C6 suspect lease quarantine + operator recover and C4 mixed findings & assertion_failure NEEDS_WORK', async () => {
    const h = await openPrismHarness(kind);
    try {
      // Part 1: C6 suspect quarantine with zero auto-takeover, cleared only by operator recover.
      const ctx = await bootstrapScopeAndWork(h, {
        hostAHasPrism: false,
        hostBReady: true,
        hostCReady: true,
      });
      const up = await h.request(
        '/v1/shared/verification-bundles',
        {
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          processInstanceId: ctx.workAssignment.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          files: h.repo.candidateFiles,
          deletions: h.repo.candidateDeletions,
        },
        h.tokens.hostA,
      );
      expect(up.status).toBe(200);
      expect(
        (
          await h.request(
            '/v1/shared/outcomes',
            {
              ...envelope('susp-defer'),
              runId: ctx.runId,
              sessionId: ctx.hostASession.sessionId,
              generation: ctx.hostASession.generation,
              processInstanceId: ctx.workAssignment.processInstanceId,
              assignmentId: ctx.workAssignment.assignmentId,
              token: ctx.workAssignment.token,
              taskId: ctx.taskId,
              attempt: 0,
              outcome: 'deferred_verification',
              evidenceDigest: String(up.body.bundleDigest),
              baseSha: h.repo.baseSha,
              commitSha: h.repo.candidateSha,
              treeSha: h.repo.candidateTreeSha,
              sourceDigest: h.repo.candidateSourceDigest,
              transferKey: String(up.body.transferKey),
              unavailableCheckIds: [PRISM_WORK_CHECK],
            },
            h.tokens.hostA,
          )
        ).status,
      ).toBe(200);

      const job = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!;
      const cB = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('susp-claim-b'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'proc-susp-b',
          jobId: job.jobId,
          expectedEligibilityGeneration: job.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(cB.status).toBe(200);

      // Expire lease & session; repeated webhook sweeps fence to suspect + quarantine without auto-requeue or budget burn.
      h.clock.advanceMs(VERIFICATION_WAIT_ESCALATION_MS + 60_000);
      await h.services.shared!.webhooks.runOnce();
      await h.services.shared!.webhooks.runOnce();
      const suspectJob = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!
        .verificationJobs![0]!;
      expect(suspectJob.state).toBe('suspect');
      expect(suspectJob.recovery.replacementsUsed).toBe(0);
      expect(suspectJob.recovery.waitEscalatedAt).toBeUndefined();
      const qId = `vjob:${job.jobId}:g1`;
      expect(
        h.store
          .getSharedRun(TENANT_ID, ctx.runId)!
          .coordination!.quarantines.some((q) => q.assignmentId === qId),
      ).toBe(true);

      // Operator recover clears the suspect quarantine with verified_stop proof.
      const rec = await h.request(
        '/v1/shared/recoveries',
        {
          ...envelope('susp-op-recover'),
          runId: ctx.runId,
          expectedRevision: h.store.getCrewRevision(TENANT_ID, ctx.runId)!,
          assignmentId: qId,
          proofKind: 'verified_stop',
          proofEvidenceDigest: sha256('stop-proof-c7'),
          note: 'verified host-b stopped',
          expectedLeaseRevision: 0,
        },
        h.tokens.operator,
      );
      expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      expect(
        h.store
          .getSharedRun(TENANT_ID, ctx.runId)!
          .coordination!.quarantines.some((q) => q.assignmentId === qId),
      ).toBe(false);

      // Part 2: Complete work (with hostA having prism readiness) to exercise C4 mixed findings + assertion_failure + C5 assertion_failure + SHA invalidation.
      const h2 = await openPrismHarness(kind);
      try {
        const ctx2 = await bootstrapScopeAndWork(h2, {
          hostAHasPrism: true,
          hostBReady: true,
          hostCReady: true,
        });
        // Upload bundle, defer, pass work on hostB, resume hostA, record_attempt, complete.
        const up2 = await h2.request(
          '/v1/shared/verification-bundles',
          {
            scopeId: 'scope',
            runId: ctx2.runId,
            taskId: ctx2.taskId,
            attempt: 0,
            sessionId: ctx2.hostASession.sessionId,
            generation: ctx2.hostASession.generation,
            assignmentId: ctx2.workAssignment.assignmentId,
            token: ctx2.workAssignment.token,
            processInstanceId: ctx2.workAssignment.processInstanceId,
            baseSha: h2.repo.baseSha,
            commitSha: h2.repo.candidateSha,
            treeSha: h2.repo.candidateTreeSha,
            sourceDigest: h2.repo.candidateSourceDigest,
            files: h2.repo.candidateFiles,
            deletions: h2.repo.candidateDeletions,
          },
          h2.tokens.hostA,
        );
        expect(up2.status).toBe(200);
        const bd2 = String(up2.body.bundleDigest);
        expect(
          (
            await h2.request(
              '/v1/shared/outcomes',
              {
                ...envelope('c45-defer'),
                runId: ctx2.runId,
                sessionId: ctx2.hostASession.sessionId,
                generation: ctx2.hostASession.generation,
                processInstanceId: ctx2.workAssignment.processInstanceId,
                assignmentId: ctx2.workAssignment.assignmentId,
                token: ctx2.workAssignment.token,
                taskId: ctx2.taskId,
                attempt: 0,
                outcome: 'deferred_verification',
                evidenceDigest: bd2,
                baseSha: h2.repo.baseSha,
                commitSha: h2.repo.candidateSha,
                treeSha: h2.repo.candidateTreeSha,
                sourceDigest: h2.repo.candidateSourceDigest,
                transferKey: String(up2.body.transferKey),
                unavailableCheckIds: [PRISM_WORK_CHECK],
              },
              h2.tokens.hostA,
            )
          ).status,
        ).toBe(200);
        const wJob = h2.store.getSharedRun(TENANT_ID, ctx2.runId)!.coordination!
          .verificationJobs![0]!;
        const wClaim = await h2.request(
          '/v1/shared/verification/claim',
          {
            ...envelope('c45-wclaim'),
            runId: ctx2.runId,
            scopeId: 'scope',
            sessionId: ctx2.hostBSession.sessionId,
            sessionGeneration: ctx2.hostBSession.generation,
            processInstanceId: 'c45-wchecker',
            jobId: wJob.jobId,
            expectedEligibilityGeneration: wJob.eligibilityGeneration,
          },
          h2.tokens.hostB,
        );
        expect(wClaim.status).toBe(200);
        const wGen = h2.store.getSharedRun(TENANT_ID, ctx2.runId)!.coordination!
          .verificationJobs![0]!.generations[0]!;
        const wRep = await h2.request(
          '/v1/shared/verification/report',
          makeSignedPrismReport({
            keyPair: h2.keys.hostB,
            job: wJob,
            generation: wGen,
            sessionId: ctx2.hostBSession.sessionId,
            sessionGeneration: ctx2.hostBSession.generation,
            leaseToken: String(wClaim.body.token),
            claimNonce: String(wClaim.body.claimNonce),
            nowMs: h2.clock.now().getTime(),
            requestId: 'c45-wpass',
            bundleDigest: bd2,
            outcome: 'pass',
          }),
          h2.tokens.hostB,
        );
        expect(wRep.status).toBe(200);

        const resInbox = await h2.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: 'c45-rinbox',
            scopeId: 'scope',
            sessionId: ctx2.hostASession.sessionId,
            generation: ctx2.hostASession.generation,
            role: 'worker',
            limit: 50,
            waitMs: 0,
          },
          h2.tokens.hostA,
        );
        const resInv = (resInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const resClaim = await h2.request(
          '/v1/shared/claims',
          {
            ...envelope('c45-rclaim'),
            runId: ctx2.runId,
            sessionId: ctx2.hostASession.sessionId,
            generation: ctx2.hostASession.generation,
            kind: 'work',
            taskId: ctx2.taskId,
            expectedAttempt: 0,
            processInstanceId: 'c45-wresumed',
            invitationMessageId: resInv.messageId,
            expectedEligibilityGeneration: resInv.eligibilityGeneration,
          },
          h2.tokens.hostA,
        );
        expect(resClaim.status).toBe(200);
        git(h2.repo.workDir, [
          'push',
          'origin',
          `${h2.repo.candidateSha}:refs/heads/postbox/task-0`,
        ]);
        await h2.poolInvites.gitState(h2.tokens.hostA, {
          ...envelope('c45-record'),
          scopeId: 'scope',
          runId: ctx2.runId,
          taskId: ctx2.taskId,
          attempt: 0,
          sessionId: ctx2.hostASession.sessionId,
          generation: ctx2.hostASession.generation,
          assignmentId: String(resClaim.body.assignmentId),
          token: String(resClaim.body.token),
          processInstanceId: String(resClaim.body.processInstanceId),
          action: 'record_attempt',
          baseSha: h2.repo.baseSha,
          reviewedSha: h2.repo.candidateSha,
          sourceDigest: h2.repo.candidateSourceDigest,
        });
        const evD = sha256('c45-ev');
        expect(
          (
            await h2.request(
              '/v1/shared/outcomes',
              {
                ...envelope('c45-complete'),
                runId: ctx2.runId,
                sessionId: ctx2.hostASession.sessionId,
                generation: ctx2.hostASession.generation,
                processInstanceId: resClaim.body.processInstanceId,
                assignmentId: resClaim.body.assignmentId,
                token: resClaim.body.token,
                taskId: ctx2.taskId,
                attempt: 0,
                outcome: 'completed',
                sourceDigest: h2.repo.candidateSourceDigest,
                evidenceDigest: evD,
                checks: [{ name: 'test', status: 'pass', evidenceDigest: evD }],
                artifacts: [
                  {
                    kind: 'source',
                    uri: `${ARTIFACT_ORIGIN}/source/${h2.repo.candidateSourceDigest}`,
                    digest: h2.repo.candidateSourceDigest,
                    shareWithTaskIds: [ctx2.taskId],
                  },
                  {
                    kind: 'evidence',
                    uri: `${ARTIFACT_ORIGIN}/evidence/${evD}`,
                    digest: evD,
                    shareWithTaskIds: [ctx2.taskId],
                  },
                ],
                verificationResults: [wRep.body.acceptedResult],
              },
              h2.tokens.hostA,
            )
          ).status,
        ).toBe(200);

        // C4 mixed findings: BLOCKED_VERIFICATION with non-empty findings MUST fail closed.
        const claimRev2 = async (reqId: string) => {
          const ri = await h2.request(
            '/v1/shared/inbox',
            {
              contractVersion: '1.0',
              correlationId: `${reqId}-i`,
              scopeId: 'scope',
              sessionId: ctx2.hostBSession.sessionId,
              generation: ctx2.hostBSession.generation,
              role: 'reviewer',
              limit: 50,
              waitMs: 0,
            },
            h2.tokens.hostB,
          );
          const inv = (ri.body.deliveries as Array<Record<string, unknown>>)[0]!;
          const rc = await h2.request(
            '/v1/shared/claims',
            {
              ...envelope(reqId),
              runId: ctx2.runId,
              sessionId: ctx2.hostBSession.sessionId,
              generation: ctx2.hostBSession.generation,
              kind: 'review',
              taskId: ctx2.taskId,
              expectedAttempt: 0,
              expectedSourceDigest: h2.repo.candidateSourceDigest,
              processInstanceId: `${reqId}-p`,
              invitationMessageId: inv.messageId,
            },
            h2.tokens.hostB,
          );
          expect(rc.status).toBe(200);
          return rc.body as Record<string, unknown>;
        };
        const rv1 = await claimRev2('c4-mixed-1');
        const mixedBlock = await h2.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-mixed-block'),
            runId: ctx2.runId,
            sessionId: ctx2.hostBSession.sessionId,
            generation: ctx2.hostBSession.generation,
            processInstanceId: rv1.processInstanceId,
            assignmentId: rv1.assignmentId,
            token: rv1.token,
            taskId: ctx2.taskId,
            attempt: 0,
            sourceDigest: h2.repo.candidateSourceDigest,
            evidenceDigest: sha256('mixed-ev'),
            decision: 'BLOCKED_VERIFICATION',
            feedback: 'Mixed observation',
            unavailableCheckIds: [PRISM_REVIEW_CHECK],
            findings: [
              {
                id: 'f1',
                severity: 'P1',
                filePath: 'src/prism-core.txt',
                line: 1,
                inDiff: true,
                title: 'Substantive defect',
                detail: 'Mixed observation defect',
                class: 'standard',
                disposition: 'blocking',
                deleteOrSimplifyTarget: null,
              },
            ],
          },
          h2.tokens.hostB,
        );
        expect(mixedBlock.status, JSON.stringify(mixedBlock.body)).toBe(400);
        expect(JSON.stringify(mixedBlock.body)).toMatch(/finding|BLOCKED_VERIFICATION|invalid/i);

        // Valid BLOCKED_VERIFICATION -> trusted assertion_failure -> SHIP blocked, NEEDS_WORK accepted & increments attempt.
        expect(
          (
            await h2.request(
              '/v1/shared/reviews',
              {
                ...envelope('c4-clean-block'),
                runId: ctx2.runId,
                sessionId: ctx2.hostBSession.sessionId,
                generation: ctx2.hostBSession.generation,
                processInstanceId: rv1.processInstanceId,
                assignmentId: rv1.assignmentId,
                token: rv1.token,
                taskId: ctx2.taskId,
                attempt: 0,
                sourceDigest: h2.repo.candidateSourceDigest,
                evidenceDigest: sha256('clean-block'),
                decision: 'BLOCKED_VERIFICATION',
                feedback: 'Need prism review check',
                unavailableCheckIds: [PRISM_REVIEW_CHECK],
                findings: [],
              },
              h2.tokens.hostB,
            )
          ).status,
        ).toBe(200);
        const rrRun = h2.store.getSharedRun(TENANT_ID, ctx2.runId)!;
        const rrJob = rrRun.coordination!.verificationJobs!.find((j) => j.stage === 'review')!;
        const rrTk = rrJob.transferKey ?? `transfer-c4-af-${rrJob.jobId}`;
        rrJob.transferKey = rrTk;
        rrRun.coordination!.verificationBundles ??= [];
        const rrBd = sha256(`prism-review-af-${rrTk}`);
        rrRun.coordination!.verificationBundles.push({
          transferKey: rrTk,
          bundleDigest: rrBd,
          scopeId: 'scope',
          runId: ctx2.runId,
          stage: 'review',
          target: rrJob.target,
          createdAt: h2.clock.now().toISOString(),
        });
        h2.store.putSharedRun(rrRun);
        const rrClaim = await h2.request(
          '/v1/shared/verification/claim',
          {
            ...envelope('c4-af-claim'),
            runId: ctx2.runId,
            scopeId: 'scope',
            sessionId: ctx2.hostBSession.sessionId,
            sessionGeneration: ctx2.hostBSession.generation,
            processInstanceId: 'c4-af-checker',
            jobId: rrJob.jobId,
            expectedEligibilityGeneration: rrJob.eligibilityGeneration,
          },
          h2.tokens.hostB,
        );
        expect(rrClaim.status).toBe(200);
        const rrGen = h2.store
          .getSharedRun(TENANT_ID, ctx2.runId)!
          .coordination!.verificationJobs!.find((j) => j.jobId === rrJob.jobId)!.generations[0]!;
        expect(
          (
            await h2.request(
              '/v1/shared/verification/report',
              makeSignedPrismReport({
                keyPair: h2.keys.hostB,
                job: rrJob,
                generation: rrGen,
                sessionId: ctx2.hostBSession.sessionId,
                sessionGeneration: ctx2.hostBSession.generation,
                leaseToken: String(rrClaim.body.token),
                claimNonce: String(rrClaim.body.claimNonce),
                nowMs: h2.clock.now().getTime(),
                requestId: 'c4-af-rep',
                bundleDigest: rrBd,
                outcome: 'assertion_failure',
                reason: 'assertion_failed',
              }),
              h2.tokens.hostB,
            )
          ).status,
        ).toBe(200);
        const rv2 = await claimRev2('c4-after-af');
        const blockedShip = await h2.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-af-ship'),
            runId: ctx2.runId,
            sessionId: ctx2.hostBSession.sessionId,
            generation: ctx2.hostBSession.generation,
            processInstanceId: rv2.processInstanceId,
            assignmentId: rv2.assignmentId,
            token: rv2.token,
            taskId: ctx2.taskId,
            attempt: 0,
            sourceDigest: h2.repo.candidateSourceDigest,
            evidenceDigest: sha256('af-ship'),
            decision: 'SHIP',
            feedback: 'Must stay blocked on assertion_failure',
          },
          h2.tokens.hostB,
        );
        expect(blockedShip.status).toBe(409);
        expect(blockedShip.body.code).toBe('DEPENDENCY_BLOCKED');

        const needsWork = await h2.request(
          '/v1/shared/reviews',
          {
            ...envelope('c4-af-nw'),
            runId: ctx2.runId,
            sessionId: ctx2.hostBSession.sessionId,
            generation: ctx2.hostBSession.generation,
            processInstanceId: rv2.processInstanceId,
            assignmentId: rv2.assignmentId,
            token: rv2.token,
            taskId: ctx2.taskId,
            attempt: 0,
            sourceDigest: h2.repo.candidateSourceDigest,
            evidenceDigest: sha256('af-nw'),
            decision: 'NEEDS_WORK',
            feedback: 'Confirmed assertion failure in prism review check',
            findings: [
              {
                id: 'f-af',
                severity: 'P1',
                filePath: 'src/prism-core.txt',
                line: 1,
                inDiff: true,
                title: 'Prism check failed',
                detail: 'Confirmed assertion failure in prism review check',
                class: 'standard',
                disposition: 'blocking',
                deleteOrSimplifyTarget: null,
              },
            ],
          },
          h2.tokens.hostB,
        );
        expect(needsWork.status, JSON.stringify(needsWork.body)).toBe(200);
        expect(h2.store.getTask(TENANT_ID, ctx2.taskId)!.attempt).toBe(1);
        expect(h2.pullRequests).toHaveLength(0);
      } finally {
        await h2.close();
      }
    } finally {
      await h.close();
    }
  }, 60_000);

  it('covers C5 assertion_failure QA_PASS block, genuine QA_FAIL acceptance, and integration SHA/tree invalidation', async () => {
    const h = await openPrismHarness(kind);
    try {
      const ctx = await bootstrapScopeAndWork(h, {
        hostAHasPrism: false,
        hostBReady: true,
        hostCReady: true,
      });
      // Complete work & independent SHIP review cleanly to reach integrated QA stage.
      const up = await h.request(
        '/v1/shared/verification-bundles',
        {
          scopeId: 'scope',
          runId: ctx.runId,
          taskId: ctx.taskId,
          attempt: 0,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          assignmentId: ctx.workAssignment.assignmentId,
          token: ctx.workAssignment.token,
          processInstanceId: ctx.workAssignment.processInstanceId,
          baseSha: h.repo.baseSha,
          commitSha: h.repo.candidateSha,
          treeSha: h.repo.candidateTreeSha,
          sourceDigest: h.repo.candidateSourceDigest,
          files: h.repo.candidateFiles,
          deletions: h.repo.candidateDeletions,
        },
        h.tokens.hostA,
      );
      expect(up.status).toBe(200);
      const bd = String(up.body.bundleDigest);
      expect(
        (
          await h.request(
            '/v1/shared/outcomes',
            {
              ...envelope('c5neg-defer'),
              runId: ctx.runId,
              sessionId: ctx.hostASession.sessionId,
              generation: ctx.hostASession.generation,
              processInstanceId: ctx.workAssignment.processInstanceId,
              assignmentId: ctx.workAssignment.assignmentId,
              token: ctx.workAssignment.token,
              taskId: ctx.taskId,
              attempt: 0,
              outcome: 'deferred_verification',
              evidenceDigest: bd,
              baseSha: h.repo.baseSha,
              commitSha: h.repo.candidateSha,
              treeSha: h.repo.candidateTreeSha,
              sourceDigest: h.repo.candidateSourceDigest,
              transferKey: String(up.body.transferKey),
              unavailableCheckIds: [PRISM_WORK_CHECK],
            },
            h.tokens.hostA,
          )
        ).status,
      ).toBe(200);
      const wJob = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!;
      const wClaim = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c5neg-wclaim'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'c5neg-wchecker',
          jobId: wJob.jobId,
          expectedEligibilityGeneration: wJob.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(wClaim.status).toBe(200);
      const wGen = h.store.getSharedRun(TENANT_ID, ctx.runId)!.coordination!.verificationJobs![0]!
        .generations[0]!;
      const wPass = await h.request(
        '/v1/shared/verification/report',
        makeSignedPrismReport({
          keyPair: h.keys.hostB,
          job: wJob,
          generation: wGen,
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          leaseToken: String(wClaim.body.token),
          claimNonce: String(wClaim.body.claimNonce),
          nowMs: h.clock.now().getTime(),
          requestId: 'c5neg-wpass',
          bundleDigest: bd,
          outcome: 'pass',
        }),
        h.tokens.hostB,
      );
      expect(wPass.status).toBe(200);

      const rInbox = await h.request(
        '/v1/shared/inbox',
        {
          contractVersion: '1.0',
          correlationId: 'c5neg-rinbox',
          scopeId: 'scope',
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          role: 'worker',
          limit: 50,
          waitMs: 0,
        },
        h.tokens.hostA,
      );
      const rInv = (rInbox.body.deliveries as Array<Record<string, unknown>>)[0]!;
      const rClaim = await h.request(
        '/v1/shared/claims',
        {
          ...envelope('c5neg-rclaim'),
          runId: ctx.runId,
          sessionId: ctx.hostASession.sessionId,
          generation: ctx.hostASession.generation,
          kind: 'work',
          taskId: ctx.taskId,
          expectedAttempt: 0,
          processInstanceId: 'c5neg-wresumed',
          invitationMessageId: rInv.messageId,
          expectedEligibilityGeneration: rInv.eligibilityGeneration,
        },
        h.tokens.hostA,
      );
      expect(rClaim.status).toBe(200);
      git(h.repo.workDir, ['push', 'origin', `${h.repo.candidateSha}:refs/heads/postbox/task-0`]);
      await h.poolInvites.gitState(h.tokens.hostA, {
        ...envelope('c5neg-rec'),
        scopeId: 'scope',
        runId: ctx.runId,
        taskId: ctx.taskId,
        attempt: 0,
        sessionId: ctx.hostASession.sessionId,
        generation: ctx.hostASession.generation,
        assignmentId: String(rClaim.body.assignmentId),
        token: String(rClaim.body.token),
        processInstanceId: String(rClaim.body.processInstanceId),
        action: 'record_attempt',
        baseSha: h.repo.baseSha,
        reviewedSha: h.repo.candidateSha,
        sourceDigest: h.repo.candidateSourceDigest,
      });
      const evD = sha256('c5neg-ev');
      expect(
        (
          await h.request(
            '/v1/shared/outcomes',
            {
              ...envelope('c5neg-done'),
              runId: ctx.runId,
              sessionId: ctx.hostASession.sessionId,
              generation: ctx.hostASession.generation,
              processInstanceId: rClaim.body.processInstanceId,
              assignmentId: rClaim.body.assignmentId,
              token: rClaim.body.token,
              taskId: ctx.taskId,
              attempt: 0,
              outcome: 'completed',
              sourceDigest: h.repo.candidateSourceDigest,
              evidenceDigest: evD,
              checks: [{ name: 'test', status: 'pass', evidenceDigest: evD }],
              artifacts: [
                {
                  kind: 'source',
                  uri: `${ARTIFACT_ORIGIN}/source/${h.repo.candidateSourceDigest}`,
                  digest: h.repo.candidateSourceDigest,
                  shareWithTaskIds: [ctx.taskId],
                },
                {
                  kind: 'evidence',
                  uri: `${ARTIFACT_ORIGIN}/evidence/${evD}`,
                  digest: evD,
                  shareWithTaskIds: [ctx.taskId],
                },
              ],
              verificationResults: [wPass.body.acceptedResult],
            },
            h.tokens.hostA,
          )
        ).status,
      ).toBe(200);

      // Pass review check & SHIP.
      const claimR = async (id: string) => {
        const ri = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: `${id}-i`,
            scopeId: 'scope',
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            role: 'reviewer',
            limit: 50,
            waitMs: 0,
          },
          h.tokens.hostB,
        );
        const inv = (ri.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const c = await h.request(
          '/v1/shared/claims',
          {
            ...envelope(id),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            kind: 'review',
            taskId: ctx.taskId,
            expectedAttempt: 0,
            expectedSourceDigest: h.repo.candidateSourceDigest,
            processInstanceId: `${id}-p`,
            invitationMessageId: inv.messageId,
          },
          h.tokens.hostB,
        );
        expect(c.status).toBe(200);
        return c.body as Record<string, unknown>;
      };
      const r1 = await claimR('c5neg-r1');
      expect(
        (
          await h.request(
            '/v1/shared/reviews',
            {
              ...envelope('c5neg-rblock'),
              runId: ctx.runId,
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              processInstanceId: r1.processInstanceId,
              assignmentId: r1.assignmentId,
              token: r1.token,
              taskId: ctx.taskId,
              attempt: 0,
              sourceDigest: h.repo.candidateSourceDigest,
              evidenceDigest: sha256('c5neg-rb'),
              decision: 'BLOCKED_VERIFICATION',
              feedback: 'Need prism review check',
              unavailableCheckIds: [PRISM_REVIEW_CHECK],
              findings: [],
            },
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      const rRun = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
      const rJob = rRun.coordination!.verificationJobs!.find((j) => j.stage === 'review')!;
      const rTk = rJob.transferKey ?? `transfer-c5neg-r-${rJob.jobId}`;
      rJob.transferKey = rTk;
      rRun.coordination!.verificationBundles ??= [];
      const rBd = sha256(`r-bd-${rTk}`);
      rRun.coordination!.verificationBundles.push({
        transferKey: rTk,
        bundleDigest: rBd,
        scopeId: 'scope',
        runId: ctx.runId,
        stage: 'review',
        target: rJob.target,
        createdAt: h.clock.now().toISOString(),
      });
      h.store.putSharedRun(rRun);
      const rjc = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c5neg-rjc'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'c5neg-rchk',
          jobId: rJob.jobId,
          expectedEligibilityGeneration: rJob.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(rjc.status).toBe(200);
      const rGen = h.store
        .getSharedRun(TENANT_ID, ctx.runId)!
        .coordination!.verificationJobs!.find((j) => j.jobId === rJob.jobId)!.generations[0]!;
      expect(
        (
          await h.request(
            '/v1/shared/verification/report',
            makeSignedPrismReport({
              keyPair: h.keys.hostB,
              job: rJob,
              generation: rGen,
              sessionId: ctx.hostBSession.sessionId,
              sessionGeneration: ctx.hostBSession.generation,
              leaseToken: String(rjc.body.token),
              claimNonce: String(rjc.body.claimNonce),
              nowMs: h.clock.now().getTime(),
              requestId: 'c5neg-rpass',
              bundleDigest: rBd,
              outcome: 'pass',
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      const r2 = await claimR('c5neg-r2');
      expect(
        (
          await h.request(
            '/v1/shared/reviews',
            {
              ...envelope('c5neg-ship'),
              runId: ctx.runId,
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              processInstanceId: r2.processInstanceId,
              assignmentId: r2.assignmentId,
              token: r2.token,
              taskId: ctx.taskId,
              attempt: 0,
              sourceDigest: h.repo.candidateSourceDigest,
              evidenceDigest: sha256('c5neg-ship-ev'),
              decision: 'SHIP',
              feedback: 'Approved',
            },
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);

      // Move run to integrated QA stage on candidateSha.
      h.store.upsertTaskAttemptGit({
        tenantId: TENANT_ID,
        crewRunId: ctx.runId,
        taskId: ctx.taskId,
        attempt: 0,
        baseSha: h.repo.baseSha,
        reviewedSha: h.repo.candidateSha,
        integratedSha: h.repo.candidateSha,
        rescueRef: null,
        updatedAt: h.clock.now().toISOString(),
      });
      h.store.upsertRunGitState({
        tenantId: TENANT_ID,
        crewRunId: ctx.runId,
        baseBranch: 'main',
        baseSha: h.repo.baseSha,
        integrationBranch: `postbox/run-${ctx.runId}`,
        integrationSha: h.repo.candidateSha,
        updatedAt: h.clock.now().toISOString(),
      });
      expect(
        (
          await h.request(
            '/v1/shared/reconcile',
            { ...envelope('c5neg-reconcile'), runId: ctx.runId },
            h.tokens.operator,
          )
        ).status,
      ).toBe(200);

      const claimQ = async (id: string, expectedSha: string, expectedAttempt = 0) => {
        const qi = await h.request(
          '/v1/shared/inbox',
          {
            contractVersion: '1.0',
            correlationId: `${id}-i`,
            scopeId: 'scope',
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            role: 'qa',
            limit: 50,
            waitMs: 0,
          },
          h.tokens.hostB,
        );
        const inv = (qi.body.deliveries as Array<Record<string, unknown>>)[0]!;
        const c = await h.request(
          '/v1/shared/claims',
          {
            ...envelope(id),
            runId: ctx.runId,
            sessionId: ctx.hostBSession.sessionId,
            generation: ctx.hostBSession.generation,
            kind: 'qa',
            expectedAttempt,
            expectedIntegrationSha: expectedSha,
            processInstanceId: `${id}-p`,
            invitationMessageId: inv.messageId,
          },
          h.tokens.hostB,
        );
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        return c.body as Record<string, unknown>;
      };

      // QA_BLOCKED_VERIFICATION -> trusted assertion_failure -> QA_PASS blocked, SHA mismatch blocked, QA_FAIL accepted!
      const q1 = await claimQ('c5neg-q1', h.repo.candidateSha);
      expect(
        (
          await h.request(
            '/v1/shared/qa/verdicts',
            {
              ...envelope('c5neg-qblock'),
              runId: ctx.runId,
              sessionId: ctx.hostBSession.sessionId,
              generation: ctx.hostBSession.generation,
              processInstanceId: q1.processInstanceId,
              assignmentId: q1.assignmentId,
              token: q1.token,
              attempt: 0,
              reviewedIntegrationSha: h.repo.candidateSha,
              headSha: h.repo.candidateSha,
              observedTreeSha: h.repo.candidateTreeSha,
              worktreeDirty: false,
              verdict: 'QA_BLOCKED_VERIFICATION',
              criteriaChecks: [],
              commandEvidence: [],
              findings: [],
              unavailableCheckIds: [PRISM_QA_CHECK],
            },
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);
      const qRun = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
      const qJob = qRun.coordination!.verificationJobs!.find((j) => j.stage === 'qa')!;
      const qTk = qJob.transferKey ?? `transfer-c5neg-q-${qJob.jobId}`;
      qJob.transferKey = qTk;
      qRun.coordination!.verificationBundles ??= [];
      const qBd = sha256(`q-bd-${qTk}`);
      qRun.coordination!.verificationBundles.push({
        transferKey: qTk,
        bundleDigest: qBd,
        scopeId: 'scope',
        runId: ctx.runId,
        stage: 'qa',
        target: qJob.target,
        createdAt: h.clock.now().toISOString(),
      });
      h.store.putSharedRun(qRun);
      const qjc = await h.request(
        '/v1/shared/verification/claim',
        {
          ...envelope('c5neg-qjc'),
          runId: ctx.runId,
          scopeId: 'scope',
          sessionId: ctx.hostBSession.sessionId,
          sessionGeneration: ctx.hostBSession.generation,
          processInstanceId: 'c5neg-qchk',
          jobId: qJob.jobId,
          expectedEligibilityGeneration: qJob.eligibilityGeneration,
        },
        h.tokens.hostB,
      );
      expect(qjc.status).toBe(200);
      const qGen = h.store
        .getSharedRun(TENANT_ID, ctx.runId)!
        .coordination!.verificationJobs!.find((j) => j.jobId === qJob.jobId)!.generations[0]!;
      expect(
        (
          await h.request(
            '/v1/shared/verification/report',
            makeSignedPrismReport({
              keyPair: h.keys.hostB,
              job: qJob,
              generation: qGen,
              sessionId: ctx.hostBSession.sessionId,
              sessionGeneration: ctx.hostBSession.generation,
              leaseToken: String(qjc.body.token),
              claimNonce: String(qjc.body.claimNonce),
              nowMs: h.clock.now().getTime(),
              requestId: 'c5neg-qaf',
              bundleDigest: qBd,
              outcome: 'assertion_failure',
              reason: 'assertion_failed',
            }),
            h.tokens.hostB,
          )
        ).status,
      ).toBe(200);

      const q2 = await claimQ('c5neg-q2', h.repo.candidateSha);
      // QA_PASS MUST be blocked with DEPENDENCY_BLOCKED after assertion_failure.
      const blockedQaPass = await h.request(
        '/v1/shared/qa/verdicts',
        {
          ...envelope('c5neg-qpass-blocked'),
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          generation: ctx.hostBSession.generation,
          processInstanceId: q2.processInstanceId,
          assignmentId: q2.assignmentId,
          token: q2.token,
          attempt: 0,
          reviewedIntegrationSha: h.repo.candidateSha,
          headSha: h.repo.candidateSha,
          observedTreeSha: h.repo.candidateTreeSha,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Prism checks verified', passed: true, evidence: 'nope' }],
          commandEvidence: [{ command: PRISM_QA_CHECK, exitCode: 0, evidence: 'nope' }],
          findings: [],
        },
        h.tokens.hostB,
      );
      expect(blockedQaPass.status).toBe(409);
      expect(blockedQaPass.body.code).toBe('DEPENDENCY_BLOCKED');

      // Integration SHA/tree drift MUST reject stale QA verdict (never publish PR).
      const staleShaQa = await h.request(
        '/v1/shared/qa/verdicts',
        {
          ...envelope('c5neg-stale-sha'),
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          generation: ctx.hostBSession.generation,
          processInstanceId: q2.processInstanceId,
          assignmentId: q2.assignmentId,
          token: q2.token,
          attempt: 0,
          reviewedIntegrationSha: h.repo.candidateSha,
          headSha: h.repo.baseSha,
          observedTreeSha: h.repo.candidateTreeSha,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Prism checks verified', passed: true, evidence: 'stale' }],
          commandEvidence: [{ command: PRISM_QA_CHECK, exitCode: 0, evidence: 'stale' }],
          findings: [],
        },
        h.tokens.hostB,
      );
      expect(staleShaQa.status).toBe(409);
      expect(h.pullRequests).toHaveLength(0);
      const afterDrift = h.store.getSharedRun(TENANT_ID, ctx.runId)!;
      expect(
        afterDrift.coordination!.verificationJobs!.find((j) => j.jobId === qJob.jobId)!.state,
      ).toBe('superseded');

      // Genuine QA_FAIL against exact integration SHA on a fresh QA lease is accepted with zero PR publication.
      expect(
        (
          await h.request(
            '/v1/shared/reconcile',
            { ...envelope('c5neg-reconcile-q3'), runId: ctx.runId },
            h.tokens.operator,
          )
        ).status,
      ).toBe(200);
      const nextQaAttempt = h.store.getSharedRun(TENANT_ID, ctx.runId)!.qaAttempt ?? 0;
      const q3 = await claimQ('c5neg-q3', h.repo.candidateSha, nextQaAttempt);
      const qaFail = await h.request(
        '/v1/shared/qa/verdicts',
        {
          ...envelope('c5neg-qfail'),
          runId: ctx.runId,
          sessionId: ctx.hostBSession.sessionId,
          generation: ctx.hostBSession.generation,
          processInstanceId: q3.processInstanceId,
          assignmentId: q3.assignmentId,
          token: q3.token,
          attempt: nextQaAttempt,
          reviewedIntegrationSha: h.repo.candidateSha,
          headSha: h.repo.candidateSha,
          observedTreeSha: h.repo.candidateTreeSha,
          worktreeDirty: false,
          verdict: 'QA_FAIL',
          criteriaChecks: [
            { criterion: 'Prism checks verified', passed: false, evidence: 'assertion_failed' },
          ],
          commandEvidence: [{ command: PRISM_QA_CHECK, exitCode: 1, evidence: 'failed' }],
          findings: [
            {
              id: 'qf-1',
              severity: 'P1',
              filePath: 'src/prism-core.txt',
              line: 1,
              inDiff: true,
              title: 'QA check failed',
              detail: 'Trusted assertion_failure in QA prism check',
              class: 'standard',
              disposition: 'blocking',
              deleteOrSimplifyTarget: null,
            },
          ],
        },
        h.tokens.hostB,
      );
      expect(qaFail.status, JSON.stringify(qaFail.body)).toBe(200);
      expect(h.pullRequests).toHaveLength(0);
      expect(h.upsertPullRequest).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  }, 60_000);
});
