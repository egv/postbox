import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeCommittedSourceManifest } from '../../src/adapters/candidate-preservation';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../../src/adapters/verification-profiles';
import {
  registryBacking,
  startPoolCoordinator,
  watchSharedConfiguration,
  type PoolCoordinatorHandle,
} from '../../src/cli/pool-coordinator';
import { runPostbox } from '../../src/cli/postbox';
import { runSharedRunner } from '../../src/cli/shared-runner';
import { loadSharedFile } from '../../src/config/shared-file';
import { loadVerificationInstallation } from '../../src/config/verification-installation';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedCredential,
  type SharedRunRecord,
  type SharedVerificationGrant,
  type SharedVerifierKeyRecord,
} from '../../src/domain/shared';
import { logger } from '../../src/obs/logger';
import { SHARED_REPO_PATHS_ENV } from '../../src/services/shared';
import { canonicalCrewPayload } from '../../src/store/store';

const SANDBOX_ID = 'linux-cgroup-bwrap-v1';
const CHECK_ID = 'synth.install.qa.check';
const CAPABILITY = 'synth-install-cap';
const COLLAB_ID = 'collab-accept-verify';
const TENANT_ID = `shared:${COLLAB_ID}`;
const SCOPE_ID = 'scope-accept';
const OWNER = 'acme';
const REPO = 'synthetic-accept';
const REPO_SCOPE = `${OWNER}/${REPO}`;
const INSTALLATION_ID = '10';
const REPOSITORY_ID = '20';

const OPERATOR_TOKEN = 'op-token-accept-synthetic-0001';
const PRODUCER_TOKEN = 'pr-token-accept-synthetic-0002';
const MATCHING_VERIFIER_TOKEN = 'mv-token-accept-synthetic-0003';
const NONMATCH_VERIFIER_TOKEN = 'nm-token-accept-synthetic-0004';

const PRODUCER_POOL = 'pool-producer';
const MATCHING_POOL = 'pool-verifier-match';
const NONMATCH_POOL = 'pool-verifier-nonmatch';
const PRODUCER_HOST = 'host-producer-1';
const MATCHING_HOST = 'host-verifier-match-1';
const NONMATCH_HOST = 'host-verifier-nonmatch-1';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function isExecutableFile(binPath: string): boolean {
  try {
    const st = statSync(realpathSync(binPath));
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function sandboxPrereqEvidence() {
  return {
    platform: process.platform,
    bwrap: isExecutableFile('/usr/bin/bwrap'),
    systemdRun: isExecutableFile('/usr/bin/systemd-run'),
    systemctl: isExecutableFile('/usr/bin/systemctl'),
    hasDbusSession: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
    hasXdgRuntimeDir: Boolean(process.env.XDG_RUNTIME_DIR),
  };
}

function hasRealLinuxSandboxPrereqs(): boolean {
  const prereqs = sandboxPrereqEvidence();
  return (
    prereqs.platform === 'linux' &&
    prereqs.bwrap &&
    prereqs.systemdRun &&
    prereqs.systemctl &&
    prereqs.hasDbusSession &&
    prereqs.hasXdgRuntimeDir
  );
}

const REAL_SANDBOX_AVAILABLE = hasRealLinuxSandboxPrereqs();

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function writePrivateFile(path: string, content: string | Buffer, mode = 0o600): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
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

function initGitWorkspace(dir: string, repositoryId: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', '--local', 'postbox.repositoryId', repositoryId]);
  writeFileSync(join(dir, 'README.md'), 'synthetic\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

const PROBE_SOURCE = `
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
if (process.cwd() !== '/work') process.exit(11);
if (existsSync('/home')) process.exit(12);
const routeLines = readFileSync('/proc/net/route', 'utf8').trim().split('\\n');
if (routeLines.length > 1) process.exit(13);
if (process.env.POSTBOX_ACCEPT_SECRET_LEAK !== undefined) process.exit(14);
const digest = createHash('sha256')
  .update(JSON.stringify({ probe: '${CHECK_ID}', inputs: stdin.inputs }))
  .digest('hex');
process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));
`;

const EXECUTOR_SOURCE = `
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const stdin = JSON.parse(readFileSync(0, 'utf8'));
if (process.cwd() !== '/work') process.exit(21);
if (existsSync('/home')) process.exit(22);
const routeLines = readFileSync('/proc/net/route', 'utf8').trim().split('\\n');
if (routeLines.length > 1) process.exit(23);
if (existsSync('/input/.git')) process.exit(24);
if (process.env.POSTBOX_ACCEPT_SECRET_LEAK !== undefined) process.exit(25);
const unchanged = readFileSync('/input/unchanged.txt', 'utf8');
const tracked = readFileSync('/input/tracked.txt', 'utf8');
const ok = unchanged === 'must-be-present\\n' && tracked === 'updated\\n';
const output = createHash('sha256')
  .update(JSON.stringify({ check: stdin.checkId, bundleDigest: stdin.bundleDigest, unchanged, tracked, ok }))
  .digest('hex');
process.stdout.write(
  JSON.stringify({
    outcome: ok ? 'pass' : 'assertion_failure',
    reason: ok ? 'verified_pass' : 'assertion_failed',
    evidence: [{ kind: 'synth_install_report', digests: { output } }],
  }),
);
`;

function makeManifest(): ApprovedProfileManifest {
  const inputs = { family: 'synth-install', checkId: CHECK_ID, version: 1 };
  const body = {
    checkId: CHECK_ID,
    profileVersion: '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: [CAPABILITY],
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
    expectedEvidence: [{ kind: 'synth_install_report', requiredDigests: ['output'] }],
    probeRef: `probe:${CHECK_ID}`,
    executorRef: `exec:${CHECK_ID}`,
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}

function makeVerifierKey(
  keyId: string,
  publicKeyPem: string,
  profileDigest: string,
  overrides: Partial<SharedVerifierKeyRecord> = {},
): SharedVerifierKeyRecord {
  return {
    keyId,
    publicKey: publicKeyPem,
    tenantId: TENANT_ID,
    scopeId: SCOPE_ID,
    poolId: MATCHING_POOL,
    hostId: MATCHING_HOST,
    allowedProfileDigests: [profileDigest],
    allowedSandboxBoundaryIds: [SANDBOX_ID],
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    ...overrides,
  };
}

function makeAcceptedDesign(receiptId = 'design-accept', revision = 1) {
  return {
    receiptId,
    registryRevision: revision,
    enabled: true,
    authorizedScopeIds: [SCOPE_ID],
    receipt: {
      id: receiptId,
      runId: 'design-run',
      taskId: 'design-task',
      attempt: 0,
      authorMemberId: 'author',
      reviewerMemberId: 'reviewer',
      reviewerUserId: 'review-user',
      manifestDigest: sha256(`design-${receiptId}`),
      decision: 'SHIP' as const,
      proofEvidenceDigest: sha256(`proof-${receiptId}`),
      validatedByOperatorId: 'accept-operator',
    },
  };
}

function makeScopePolicy(manifest: ApprovedProfileManifest) {
  return {
    policyVersion: 'synth-install-v1',
    checks: {
      [manifest.checkId]: {
        profileVersion: manifest.profileVersion,
        profileDigest: manifest.profileDigest,
        inputsDigest: manifest.inputsDigest,
        requiredCapabilities: [...manifest.requiredCapabilities],
      },
    },
    rules: [
      {
        id: 'synth-install-work-rule',
        match: { labels: ['synthetic'], roles: ['dev' as const] },
        requireChecks: [manifest.checkId],
      },
    ],
  };
}

async function startStubGitHub(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const send = (status: number, payload: unknown) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(payload));
    };
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/app') return send(200, { id: 1, slug: 'fixture-app' });
    if (path === `/app/installations/${INSTALLATION_ID}`) {
      return send(200, {
        id: Number(INSTALLATION_ID),
        app_id: 1,
        suspended_at: null,
        permissions: { issues: 'write', metadata: 'read', contents: 'read' },
      });
    }
    if (path === `/app/installations/${INSTALLATION_ID}/access_tokens` && req.method === 'POST') {
      return send(201, {
        token: 'fixture-installation-token',
        expires_at: '2099-01-01T00:00:00Z',
        permissions: { issues: 'write', metadata: 'read', contents: 'read' },
      });
    }
    if (path === '/installation/repositories') {
      return send(200, {
        total_count: 1,
        repositories: [
          {
            id: Number(REPOSITORY_ID),
            name: REPO,
            full_name: REPO_SCOPE,
            owner: { login: OWNER },
          },
        ],
      });
    }
    if (path === `/repos/${REPO_SCOPE}`) {
      return send(200, {
        id: Number(REPOSITORY_ID),
        name: REPO,
        full_name: REPO_SCOPE,
        owner: { login: OWNER },
        permissions: { pull: true },
      });
    }
    return send(404, { message: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function postJson(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  token: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: `corr-${requestId}`,
  requestId,
});

function makeIo() {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  return {
    io: {
      stdin: Readable.from([]) as unknown as NodeJS.ReadStream,
      stdout: new Writable({
        write(chunk, _enc, cb) {
          out.push(Buffer.from(chunk));
          cb();
        },
      }),
      stderr: new Writable({
        write(chunk, _enc, cb) {
          err.push(Buffer.from(chunk));
          cb();
        },
      }),
    },
    stdout: () => Buffer.concat(out).toString('utf8'),
    stderr: () => Buffer.concat(err).toString('utf8'),
  };
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function assertNoSecrets(text: string, secrets: string[]): void {
  expect(text).not.toContain('PRIVATE KEY');
  for (const secret of secrets) {
    if (secret) expect(text).not.toContain(secret);
  }
}

function makeAcceptanceFixture(root: string, githubBaseUrl: string) {
  const coordDir = join(root, 'coord');
  const opsDir = join(root, 'ops');
  const manifestDir = join(opsDir, 'manifests');
  const packDir = join(opsDir, 'pack');
  const scratchMatch = join(root, 'scratch-match');
  const scratchNonMatch = join(root, 'scratch-nonmatch');
  const repoWork = join(root, 'repo-work');
  const repoBare = join(root, 'repo.git');
  const wsMatch = join(root, 'ws-match');
  const wsNonMatch = join(root, 'ws-nonmatch');
  const postboxHome = join(root, 'postbox-home');
  const fakeBin = join(root, 'fake-bin');
  const bundleDir = join(root, 'bundles');
  const runnerCfgDir = join(root, 'runner-cfgs');

  for (const dir of [
    coordDir,
    opsDir,
    manifestDir,
    packDir,
    scratchMatch,
    scratchNonMatch,
    wsMatch,
    wsNonMatch,
    postboxHome,
    join(postboxHome, 'credentials'),
    fakeBin,
    bundleDir,
    runnerCfgDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  // Real synthetic git repo with base + candidate commit (unchanged.txt + modified tracked.txt).
  mkdirSync(repoWork, { recursive: true, mode: 0o700 });
  git(repoWork, ['init', '-b', 'main']);
  writeFileSync(join(repoWork, 'unchanged.txt'), 'must-be-present\n', 'utf8');
  writeFileSync(join(repoWork, 'tracked.txt'), 'base\n', 'utf8');
  git(repoWork, ['add', '.']);
  git(repoWork, ['commit', '-m', 'base']);
  const baseSha = git(repoWork, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoWork, 'tracked.txt'), 'updated\n', 'utf8');
  git(repoWork, ['add', 'tracked.txt']);
  git(repoWork, ['commit', '-m', 'candidate']);
  const commitSha = git(repoWork, ['rev-parse', 'HEAD']);
  const treeSha = git(repoWork, ['rev-parse', `${commitSha}^{tree}`]);
  const trackedBytes = readFileSync(join(repoWork, 'tracked.txt'));
  git(repoWork, ['clone', '--bare', repoWork, repoBare]);

  initGitWorkspace(wsMatch, REPOSITORY_ID);
  initGitWorkspace(wsNonMatch, REPOSITORY_ID);

  // Ephemeral test-only cryptographic keys.
  const replayKeyFile = join(coordDir, 'replay.key');
  const githubKeyFile = join(coordDir, 'github-app.pem');
  const { privateKey: ghPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writePrivateFile(replayKeyFile, Buffer.alloc(32, 0x42));
  writePrivateFile(githubKeyFile, ghPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString());

  const matchKeys = makeEd25519Pair();
  const nonMatchKeys = makeEd25519Pair();
  const matchSignerFile = join(opsDir, 'match-signer.pem');
  const nonMatchSignerFile = join(opsDir, 'nonmatch-signer.pem');
  writePrivateFile(matchSignerFile, matchKeys.privateKeyPem);
  writePrivateFile(nonMatchSignerFile, nonMatchKeys.privateKeyPem);

  // Pinned standalone probe & executor scripts outside all checkouts.
  const manifest = makeManifest();
  const probeFile = join(packDir, 'probe.mjs');
  const execFile = join(packDir, 'exec.mjs');
  writePrivateFile(probeFile, PROBE_SOURCE);
  writePrivateFile(execFile, EXECUTOR_SOURCE);
  const probeSha256 = sha256(PROBE_SOURCE);
  const execSha256 = sha256(EXECUTOR_SOURCE);
  writePrivateFile(join(manifestDir, 'synth-install.json'), JSON.stringify(manifest, null, 2));

  // Separate bearer credential files (distinct from signers).
  const matchCredFile = join(runnerCfgDir, 'match.bearer');
  const nonMatchCredFile = join(runnerCfgDir, 'nonmatch.bearer');
  writePrivateFile(matchCredFile, `${MATCHING_VERIFIER_TOKEN}\n`);
  writePrivateFile(nonMatchCredFile, `${NONMATCH_VERIFIER_TOKEN}\n`);

  // Turnkey postbox up home + fake local provider (`bb`).
  const fakeBb = join(fakeBin, 'bb');
  writeFileSync(fakeBb, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(fakeBb, 0o755);
  const pathEntries = (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(Boolean);
  const testPath = [fakeBin, ...pathEntries.filter((entry) => entry !== fakeBin)].join(delimiter);
  vi.stubEnv('PATH', testPath);
  writePrivateFile(
    join(postboxHome, 'credentials', encodeURIComponent(SCOPE_ID)),
    `${PRODUCER_TOKEN}\n`,
  );
  writePrivateFile(
    join(postboxHome, 'github-auth.json'),
    JSON.stringify({
      kind: 'device',
      clientId: 'synthetic-accept-client',
      accessToken: 'gho_synthetic_accept_token',
      refreshToken: 'ghr_synthetic_accept_refresh',
      tokenUrl: 'https://example.invalid/token',
      expiresAt: Date.now() + 3_600_000,
    }),
  );

  // Verification installation config files.
  const matchVerifyCfg = join(opsDir, 'verifier-match.json');
  writePrivateFile(
    matchVerifyCfg,
    JSON.stringify({
      version: 1,
      mode: 'verifier_executor',
      scopeId: SCOPE_ID,
      hostId: MATCHING_HOST,
      sandboxBoundaryId: SANDBOX_ID,
      manifestDir,
      approvedProfileDigests: [manifest.profileDigest],
      probes: { [manifest.probeRef]: { scriptFile: probeFile, sha256: probeSha256 } },
      executors: { [manifest.executorRef]: { scriptFile: execFile, sha256: execSha256 } },
      signer: { keyId: 'vk-accept-1', privateKeyFile: matchSignerFile },
      scratchBaseDir: scratchMatch,
    }),
  );
  const nonMatchVerifyCfg = join(opsDir, 'verifier-nonmatch.json');
  writePrivateFile(
    nonMatchVerifyCfg,
    JSON.stringify({
      version: 1,
      mode: 'verifier_executor',
      scopeId: SCOPE_ID,
      hostId: NONMATCH_HOST,
      sandboxBoundaryId: SANDBOX_ID,
      manifestDir,
      approvedProfileDigests: [manifest.profileDigest],
      probes: { [manifest.probeRef]: { scriptFile: probeFile, sha256: probeSha256 } },
      executors: { [manifest.executorRef]: { scriptFile: execFile, sha256: execSha256 } },
      signer: { keyId: 'vk-nonmatch-1', privateKeyFile: nonMatchSignerFile },
      scratchBaseDir: scratchNonMatch,
    }),
  );
  const producerDeferCfg = join(opsDir, 'producer-defer.json');
  writePrivateFile(
    producerDeferCfg,
    JSON.stringify({
      version: 1,
      mode: 'producer_defer',
      scopeId: SCOPE_ID,
      hostId: PRODUCER_HOST,
    }),
  );

  const matchGrant: SharedVerificationGrant = {
    enabled: true,
    stages: ['work', 'qa'],
    checkIds: [CHECK_ID],
    profileDigests: [manifest.profileDigest],
    allowBundleRead: true,
    allowBundleUpload: false,
  };
  const producerGrant: SharedVerificationGrant = {
    enabled: true,
    stages: ['work'],
    checkIds: [CHECK_ID],
    profileDigests: [manifest.profileDigest],
    allowBundleRead: false,
    allowBundleUpload: true,
  };

  const operatorCred: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    userId: 'operator-user',
    tokenHash: sha256(OPERATOR_TOKEN),
    scopeIds: [SCOPE_ID],
    repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
    permissions: ['operator', 'audit', 'watch'],
    roles: [],
    capabilities: [],
    workspaces: [],
    poolId: null,
    maxConcurrent: 4,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const producerCred: SharedCredential = {
    id: 'producer',
    audience: 'shared-v1',
    userId: 'producer-user',
    tokenHash: sha256(PRODUCER_TOKEN),
    scopeIds: [SCOPE_ID],
    repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
    permissions: ['contribute', 'plan'],
    roles: ['planner', 'worker'],
    capabilities: ['typescript'],
    workspaces: [{ id: 'ws-prod', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    poolId: PRODUCER_POOL,
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    verificationGrant: producerGrant,
  };
  const matchCred: SharedCredential = {
    id: 'verifier-match',
    audience: 'shared-v1',
    userId: 'verifier-match-user',
    tokenHash: sha256(MATCHING_VERIFIER_TOKEN),
    scopeIds: [SCOPE_ID],
    repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
    permissions: ['contribute'],
    roles: [],
    capabilities: ['qa', CAPABILITY],
    workspaces: [{ id: 'ws-match', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    poolId: MATCHING_POOL,
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    verificationGrant: matchGrant,
  };
  const nonMatchCred: SharedCredential = {
    id: 'verifier-nonmatch',
    audience: 'shared-v1',
    userId: 'verifier-nonmatch-user',
    tokenHash: sha256(NONMATCH_VERIFIER_TOKEN),
    scopeIds: [SCOPE_ID],
    repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
    permissions: ['contribute'],
    roles: [],
    capabilities: ['qa'],
    workspaces: [{ id: 'ws-nonmatch', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    poolId: NONMATCH_POOL,
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    verificationGrant: matchGrant,
  };

  const verifierKey = makeVerifierKey(
    'vk-accept-1',
    matchKeys.publicKeyPem,
    manifest.profileDigest,
  );
  const coordConfigPath = join(coordDir, 'coordinator.json');
  const dbPath = join(coordDir, 'coordinator.sqlite');

  const baseCoordConfig = {
    collaborationId: COLLAB_ID,
    keyId: 'coord-accept-key-1',
    replayKeyFile,
    credentials: [operatorCred, producerCred, matchCred, nonMatchCred],
    acceptedDesigns: [makeAcceptedDesign()],
    artifactOrigins: [],
    github: {
      baseUrl: githubBaseUrl,
      appId: '1',
      appSlug: 'fixture-app',
      privateKeyFile: githubKeyFile,
    },
  };

  const writeCoordConfig = (overrides: Record<string, unknown> = {}) => {
    writePrivateFile(
      coordConfigPath,
      JSON.stringify({ ...baseCoordConfig, ...overrides }, null, 2),
    );
  };

  const writePostboxConfig = (coordinatorUrl: string) => {
    writePrivateFile(
      join(postboxHome, 'config.json'),
      JSON.stringify(
        {
          scopeId: SCOPE_ID,
          workspaces: [{ id: 'ws-prod', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          hostLabel: 'Synthetic Producer Host',
          providers: ['bb'],
          ramAvailableMb: 4096,
          maxSlots: 1,
          coordinatorUrl,
          repoScope: REPO_SCOPE,
          hostId: PRODUCER_HOST,
          allowedRoles: ['pm', 'dev'],
        },
        null,
        2,
      ),
    );
  };

  const writeRunnerConfig = (
    coordinatorUrl: string,
    opts: {
      fileName: string;
      hostId: string;
      agentId: string;
      credentialFile: string;
      capabilities: string[];
      workspaceId: string;
      workspaceRoot: string;
      profiles?: Array<Record<string, unknown>>;
    },
  ) => {
    const path = join(runnerCfgDir, opts.fileName);
    writePrivateFile(
      path,
      JSON.stringify(
        {
          coordinatorUrl,
          credentialFile: opts.credentialFile,
          scopeId: SCOPE_ID,
          capabilities: opts.capabilities,
          hostId: opts.hostId,
          agentId: opts.agentId,
          maxConcurrent: 1,
          workspaces: [
            {
              id: opts.workspaceId,
              root: opts.workspaceRoot,
              repositoryId: REPOSITORY_ID,
              isolation: 'isolated',
            },
          ],
          profiles: opts.profiles ?? [],
          artifactOrigins: [coordinatorUrl],
        },
        null,
        2,
      ),
    );
    return path;
  };

  const coordEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    POSTBOX_LISTENER_PROFILE: 'shared',
    SHARED_CONFIG_FILE: coordConfigPath,
    POSTBOX_DB: dbPath,
    HOST: '127.0.0.1',
    PORT: '0',
    AUTH_MODE: 'multi',
    POSTBOX_POOL_COORDINATOR_URL: 'http://127.0.0.1:41999',
    POSTBOX_POOL_BINARY_BASE_URL: 'http://127.0.0.1:41999',
    POSTBOX_POOL_GITHUB_API_URL: 'http://127.0.0.1:41999',
    POSTBOX_POOL_VERIFICATION_BUNDLE_DIR: bundleDir,
    [SHARED_REPO_PATHS_ENV]: `${REPO_SCOPE}=${repoBare}`,
  };

  const secrets = [
    OPERATOR_TOKEN,
    PRODUCER_TOKEN,
    MATCHING_VERIFIER_TOKEN,
    NONMATCH_VERIFIER_TOKEN,
    matchKeys.privateKeyPem.split('\n')[1]!,
    nonMatchKeys.privateKeyPem.split('\n')[1]!,
  ];

  return {
    root,
    coordDir,
    opsDir,
    manifestDir,
    packDir,
    scratchMatch,
    scratchNonMatch,
    repoBare,
    wsMatch,
    wsNonMatch,
    postboxHome,
    fakeBin,
    testPath,
    bundleDir,
    baseSha,
    commitSha,
    treeSha,
    trackedBytes,
    manifest,
    probeFile,
    execFile,
    probeSha256,
    execSha256,
    matchKeys,
    nonMatchKeys,
    matchSignerFile,
    matchCredFile,
    nonMatchCredFile,
    matchVerifyCfg,
    nonMatchVerifyCfg,
    producerDeferCfg,
    matchGrant,
    producerGrant,
    operatorCred,
    producerCred,
    matchCred,
    nonMatchCred,
    verifierKey,
    coordConfigPath,
    dbPath,
    coordEnv,
    secrets,
    writeCoordConfig,
    writePostboxConfig,
    writeRunnerConfig,
  };
}

describe('verification installation combined real-config end-to-end acceptance', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];
  const handles: PoolCoordinatorHandle[] = [];
  let savedRepoPathsEnv: string | undefined;
  let savedLeakEnv: string | undefined;

  const mkTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-accept-vinst-'));
    chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (savedRepoPathsEnv === undefined) delete process.env[SHARED_REPO_PATHS_ENV];
    else process.env[SHARED_REPO_PATHS_ENV] = savedRepoPathsEnv;
    savedRepoPathsEnv = undefined;
    if (savedLeakEnv === undefined) delete process.env.POSTBOX_ACCEPT_SECRET_LEAK;
    else process.env.POSTBOX_ACCEPT_SECRET_LEAK = savedLeakEnv;
    savedLeakEnv = undefined;
    while (handles.length > 0) {
      await handles
        .pop()!
        .close()
        .catch(() => undefined);
    }
    while (servers.length > 0) {
      const server = servers.pop()!;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it.skipIf(!REAL_SANDBOX_AVAILABLE)(
    'executes real signed isolated Linux verification via real coordinator & CLIs with withdrawal/wait/restore and producer/preflight isolation',
    async () => {
      const prereqs = sandboxPrereqEvidence();
      expect(prereqs, `Linux sandbox prerequisites missing: ${JSON.stringify(prereqs)}`).toEqual({
        platform: 'linux',
        bwrap: true,
        systemdRun: true,
        systemctl: true,
        hasDbusSession: true,
        hasXdgRuntimeDir: true,
      });

      const root = mkTemp();
      const gh = await startStubGitHub();
      servers.push(gh.server);
      const fx = makeAcceptanceFixture(root, gh.baseUrl);
      fx.writeCoordConfig({
        approvedProfileManifests: [fx.manifest],
        verifierKeys: [fx.verifierKey],
      });

      // Set host env for SharedService + leak marker that sandbox must strip.
      savedRepoPathsEnv = process.env[SHARED_REPO_PATHS_ENV];
      process.env[SHARED_REPO_PATHS_ENV] = `${REPO_SCOPE}=${fx.repoBare}`;
      savedLeakEnv = process.env.POSTBOX_ACCEPT_SECRET_LEAK;
      process.env.POSTBOX_ACCEPT_SECRET_LEAK = 'MUST-NOT-LEAK-INTO-SANDBOX';

      // Capture runner stderr to verify MCP bridge lifecycle & zero secret leaks.
      const stderrChunks: string[] = [];
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
          stderrChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
          return origStderrWrite(chunk, ...(rest as [BufferEncoding?]));
        });

      // 1. Boot real startPoolCoordinator(env).
      const coord = await startPoolCoordinator(fx.coordEnv);
      handles.push(coord);
      fx.writePostboxConfig(coord.address);

      const scopePolicy = makeScopePolicy(fx.manifest);
      const effectivePolicy = deriveEffectiveVerificationPolicy(scopePolicy, {
        issueLabels: ['synthetic'],
      });

      const scopePut = await postJson(
        coord.address,
        '/v1/shared/scopes/put',
        {
          ...envelope('scope-accept-1'),
          scopeId: SCOPE_ID,
          expectedRevision: 0,
          integrationId: 'gh-accept',
          installationId: INSTALLATION_ID,
          repositoryId: REPOSITORY_ID,
          owner: OWNER,
          repository: REPO,
          allowedPoolIds: [PRODUCER_POOL, MATCHING_POOL, NONMATCH_POOL],
          plannerPoolIds: [PRODUCER_POOL],
          eligibleLabel: 'crew',
          requiredChecks: [CHECK_ID],
          qaStage: 'required',
          maxConcurrent: 2,
          enabled: true,
          acceptedDesignReceiptId: 'design-accept',
          verificationPolicy: scopePolicy,
        },
        OPERATOR_TOKEN,
      );
      expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

      for (const [label, token, poolId, roles, caps, wsId, grant] of [
        [
          'producer',
          PRODUCER_TOKEN,
          PRODUCER_POOL,
          ['planner', 'worker'],
          ['typescript'],
          'ws-prod',
          fx.producerGrant,
        ],
        [
          'match',
          MATCHING_VERIFIER_TOKEN,
          MATCHING_POOL,
          [],
          ['qa', CAPABILITY],
          'ws-match',
          fx.matchGrant,
        ],
        [
          'nonmatch',
          NONMATCH_VERIFIER_TOKEN,
          NONMATCH_POOL,
          [],
          ['qa'],
          'ws-nonmatch',
          fx.matchGrant,
        ],
      ] as const) {
        const grantPut = await postJson(
          coord.address,
          '/v1/shared/grants/put',
          {
            ...envelope(`grant-${label}`),
            scopeId: SCOPE_ID,
            poolId,
            expectedRevision: 0,
            roles: [...roles],
            capabilities: [...caps],
            workspaces: [{ id: wsId, repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
            maxConcurrent: 1,
            enabled: true,
            verificationGrant: grant,
          },
          token,
        );
        expect(grantPut.status, `${label}: ${JSON.stringify(grantPut.body)}`).toBe(200);
      }

      // 2. Verify postbox preflight skips verification config & signer completely.
      const preflightIo = makeIo();
      const postboxEnv: NodeJS.ProcessEnv = {
        POSTBOX_HOME: fx.postboxHome,
        PATH: fx.testPath,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
      };
      const preflightExecNoSigner = join(fx.opsDir, 'preflight-no-signer.json');
      writePrivateFile(
        preflightExecNoSigner,
        JSON.stringify({
          version: 1,
          mode: 'verifier_executor',
          scopeId: SCOPE_ID,
          hostId: PRODUCER_HOST,
          sandboxBoundaryId: SANDBOX_ID,
          manifestDir: fx.manifestDir,
          approvedProfileDigests: [fx.manifest.profileDigest],
          probes: { [fx.manifest.probeRef]: { scriptFile: fx.probeFile, sha256: fx.probeSha256 } },
          executors: {
            [fx.manifest.executorRef]: { scriptFile: fx.execFile, sha256: fx.execSha256 },
          },
          signer: {
            keyId: 'vk-missing',
            privateKeyFile: join(fx.opsDir, 'nonexistent-signer.pem'),
          },
          scratchBaseDir: fx.scratchMatch,
        }),
      );
      const preflightCode = await runPostbox(
        ['preflight'],
        { ...postboxEnv, POSTBOX_VERIFICATION_CONFIG_FILE: preflightExecNoSigner },
        preflightIo.io,
      );
      expect(preflightCode, preflightIo.stderr()).toBe(0);
      expect(preflightIo.stdout()).toContain('Git ready.');

      // 3. Seed real active crew run + work invitation, then claim/upload/defer via real HTTP.
      const runId = 'run-accept-verify-1';
      const taskId = 'task-accept-1';
      const nowIso = new Date().toISOString();
      const sourceManifest = await computeCommittedSourceManifest(
        fx.repoBare,
        REPOSITORY_ID,
        fx.baseSha,
        fx.commitSha,
      );
      const sourceDigest = sha256(canonicalCrewPayload(sourceManifest));

      coord.store.insertCrewRun({
        id: runId,
        tenantId: TENANT_ID,
        brief: 'Synthetic Combined Verification Acceptance Run',
        workingContext: {},
        config: {},
        state: 'executing',
        summary: null,
        territory: [],
        territoryUpdated: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      coord.store.insertCrewMember({
        id: 'member-coord-1',
        tenantId: TENANT_ID,
        crewRunId: runId,
        role: 'coordinator',
        bbThreadId: 'thr-accept-coord',
        state: 'active',
        lastHeartbeatAt: nowIso,
        currentActivity: null,
        createdAt: nowIso,
      } as never);
      coord.store.insertTask({
        id: taskId,
        tenantId: TENANT_ID,
        crewRunId: runId,
        description: 'Synthetic task requiring installed QA check',
        dependsOn: [],
        role: 'worker',
        state: 'ready',
        claimedBy: null,
        attempt: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      coord.store.upsertRunGitState({
        tenantId: TENANT_ID,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha: fx.baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: fx.baseSha,
        updatedAt: nowIso,
      });
      const runRecord: SharedRunRecord = {
        tenantId: TENANT_ID,
        runId,
        scopeId: SCOPE_ID,
        parentIssueId: 'issue-accept-1',
        planningAttempt: 1,
        planningState: 'complete',
        projectionState: 'confirmed',
        taskLabels: {
          [taskId]: {
            key: 'impl',
            title: 'Synthetic verification implementation',
            capabilities: ['typescript'],
            reviewCapabilities: [],
            workChecks: [CHECK_ID],
            reviewChecks: [],
            integration: false,
          },
        },
        memberIdentities: [],
        qaStage: 'required',
        requiredChecks: [CHECK_ID],
        effectiveVerificationPolicy: effectivePolicy,
        coordination: {
          coordinatorActorId: 'coord-actor',
          invitations: [
            {
              messageId: 'inv-accept-work-1',
              mailboxActorId: 'mailbox-producer-1',
              kind: 'work',
              taskId,
              attempt: 0,
              state: 'active',
              eligibilityGeneration: 1,
            },
          ],
          assignments: [],
          outcomes: [],
          reviewBindings: [],
          quarantines: [],
          recoveries: [],
          invitationGeneration: 1,
          verificationJobs: [],
        },
      };
      coord.store.putSharedRun(runRecord);

      // Register matching verifier runner first so split-eligibility allows producer work claim.
      const matchRunnerCfg = fx.writeRunnerConfig(coord.address, {
        fileName: 'match-runner.json',
        hostId: MATCHING_HOST,
        agentId: 'agent-match-1',
        credentialFile: fx.matchCredFile,
        capabilities: ['qa', CAPABILITY],
        workspaceId: 'ws-match',
        workspaceRoot: fx.wsMatch,
      });
      const initialMatchAbort = new AbortController();
      const initialMatchRun = runSharedRunner(
        [
          '--config',
          matchRunnerCfg,
          '--coordinator-transport',
          'mcp',
          '--verification-config',
          fx.matchVerifyCfg,
        ],
        initialMatchAbort.signal,
      );
      await waitFor(
        () => {
          const sessions = coord.store.listSharedSessions(TENANT_ID, SCOPE_ID);
          return sessions.find(
            (sess) =>
              sess.hostId === MATCHING_HOST &&
              sess.status === 'active' &&
              Array.isArray(sess.readiness) &&
              sess.readiness.some((offer) => offer.checkId === CHECK_ID),
          );
        },
        20_000,
        'matching verifier healthy isolated readiness offer registered',
      );

      // Register producer via HTTP, claim task (authorized by split-eligibility), upload delta bundle (tracked.txt only).
      const prodReg = await postJson(
        coord.address,
        '/v1/shared/hosts/register',
        {
          ...envelope('prod-reg-1'),
          scopeId: SCOPE_ID,
          hostId: PRODUCER_HOST,
          agentId: 'agent-prod-1',
          bootId: 'boot-prod-1',
          roles: ['planner', 'worker'],
          capabilities: ['typescript'],
          workspaceIds: ['ws-prod'],
          maxConcurrent: 1,
          runnerType: 'cli',
          provider: 'bb',
          protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
          readiness: [],
        },
        PRODUCER_TOKEN,
      );
      expect(prodReg.status, JSON.stringify(prodReg.body)).toBe(200);

      const claimed = await postJson(
        coord.address,
        '/v1/shared/claims',
        {
          ...envelope('prod-claim-1'),
          runId,
          sessionId: prodReg.body.sessionId,
          generation: prodReg.body.generation,
          kind: 'work',
          processInstanceId: 'proc-prod-1',
          invitationMessageId: 'inv-accept-work-1',
          taskId,
          expectedAttempt: 0,
        },
        PRODUCER_TOKEN,
      );
      expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);

      const uploaded = await postJson(
        coord.address,
        poolInviteContract.verificationBundleUpload.path,
        {
          scopeId: SCOPE_ID,
          runId,
          sessionId: claimed.body.sessionId,
          generation: claimed.body.generation,
          assignmentId: claimed.body.assignmentId,
          token: claimed.body.token,
          processInstanceId: claimed.body.processInstanceId,
          taskId: claimed.body.taskId,
          attempt: claimed.body.attempt,
          baseSha: fx.baseSha,
          commitSha: fx.commitSha,
          treeSha: fx.treeSha,
          sourceDigest,
          files: [{ path: 'tracked.txt', bytes: fx.trackedBytes.toString('base64'), mode: 'file' }],
          deletions: [],
        },
        PRODUCER_TOKEN,
      );
      expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200);

      // WITHDRAW matching verifier runner BEFORE deferring so we prove visible wait while withdrawn!
      initialMatchAbort.abort();
      await initialMatchRun;
      expect(readdirSync(fx.scratchMatch)).toEqual([]);

      const deferred = await postJson(
        coord.address,
        '/v1/shared/outcomes',
        {
          ...envelope('prod-defer-1'),
          runId,
          sessionId: claimed.body.sessionId,
          generation: claimed.body.generation,
          assignmentId: claimed.body.assignmentId,
          token: claimed.body.token,
          processInstanceId: claimed.body.processInstanceId,
          taskId: claimed.body.taskId,
          attempt: claimed.body.attempt,
          outcome: 'deferred_verification',
          note: 'Deferred installed synthetic QA check to isolated verifier',
          evidenceDigest: uploaded.body.bundleDigest,
          baseSha: fx.baseSha,
          commitSha: fx.commitSha,
          treeSha: fx.treeSha,
          sourceDigest,
          transferKey: uploaded.body.transferKey,
          unavailableCheckIds: [CHECK_ID],
          policyDigest: effectivePolicy.policyDigest,
        },
        PRODUCER_TOKEN,
      );
      expect(deferred.status, JSON.stringify(deferred.body)).toBe(200);

      const getJobs = () =>
        coord.store.getSharedRun(TENANT_ID, runId)?.coordination?.verificationJobs ?? [];
      expect(getJobs().length).toBe(1);
      const jobId = getJobs()[0]!.jobId;
      expect(getJobs()[0]!.state).toBe('pending');

      // 4. Turnkey `postbox up --verification-config` in producer_defer mode:
      //    registers verification-jobs-v1 + child-results-v1, readiness: [], no qa, no signer, cannot satisfy job.
      const upIo = makeIo();
      const upPromise = runPostbox(
        ['up', '--verification-config', fx.producerDeferCfg],
        postboxEnv,
        upIo.io,
      );
      await waitFor(
        () => upIo.stdout().includes('"online":true') || upIo.stdout().includes('online'),
        10_000,
        'postbox up online',
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      const producerSession = coord.store
        .listSharedSessions(TENANT_ID, SCOPE_ID)
        .find(
          (sess) => sess.hostId === PRODUCER_HOST && sess.agentId === `postbox-${PRODUCER_HOST}`,
        );
      expect(producerSession).toBeDefined();
      expect(producerSession!.protocolCapabilities).toContain(VERIFICATION_JOBS_PROTOCOL_V1);
      expect(producerSession!.protocolCapabilities).toContain('child-results-v1');
      expect(producerSession!.readiness ?? []).toEqual([]);
      expect(producerSession!.capabilities).toEqual(['typescript']);
      expect(getJobs()[0]!.state).toBe('pending');
      expect(getJobs()[0]!.latestGeneration).toBe(0);
      process.emit('SIGINT', 'SIGINT');
      expect(await upPromise, upIo.stderr()).toBe(0);

      // 5. Non-matching verifier runner (missing CAPABILITY & unapproved key) cannot satisfy job.
      const nonMatchRunnerCfg = fx.writeRunnerConfig(coord.address, {
        fileName: 'nonmatch-runner.json',
        hostId: NONMATCH_HOST,
        agentId: 'agent-nonmatch-1',
        credentialFile: fx.nonMatchCredFile,
        capabilities: ['qa'],
        workspaceId: 'ws-nonmatch',
        workspaceRoot: fx.wsNonMatch,
      });
      const nonMatchAbort = new AbortController();
      const nonMatchRun = runSharedRunner(
        ['--config', nonMatchRunnerCfg, '--verification-config', fx.nonMatchVerifyCfg],
        nonMatchAbort.signal,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(getJobs()[0]!.state).toBe('pending');
      expect(getJobs()[0]!.generations).toEqual([]);
      nonMatchAbort.abort();
      await nonMatchRun;
      expect(readdirSync(fx.scratchNonMatch)).toEqual([]);

      // 6. RESTORE matching verifier runner via real runSharedRunner + real stdio MCP bridge:
      //    automatically claims pending job, fetches coordinator-verified source-only bundle,
      //    runs real isolated reprobe + execution inside linux-cgroup-bwrap-v1, signs Ed25519 attestation,
      //    and coordinator accepts state === passed!
      const restoredMatchAbort = new AbortController();
      const restoredMatchRun = runSharedRunner(
        [
          '--config',
          matchRunnerCfg,
          '--coordinator-transport',
          'mcp',
          '--verification-config',
          fx.matchVerifyCfg,
        ],
        restoredMatchAbort.signal,
      );
      const passedJob = await waitFor(
        () => {
          const job = getJobs().find((j) => j.jobId === jobId);
          return job?.state === 'passed' ? job : undefined;
        },
        25_000,
        'verification job passed via real isolated Linux execution',
      );
      expect(passedJob.acceptedAttestation?.keyId).toBe('vk-accept-1');
      expect(passedJob.acceptedEvidenceRef).toBeTruthy();

      restoredMatchAbort.abort();
      await restoredMatchRun;

      // All disposable scratch and managed snapshot directories are cleaned up.
      expect(readdirSync(fx.scratchMatch)).toEqual([]);

      // Verify real MCP bridge started and closed cleanly, and zero secrets leaked.
      const combinedStderr = stderrChunks.join('');
      expect(combinedStderr).toContain('coordinator_bridge_started');
      expect(combinedStderr).toContain('coordinator_bridge_closed');
      stderrSpy.mockRestore();
      assertNoSecrets(combinedStderr, fx.secrets);
      assertNoSecrets(upIo.stdout() + upIo.stderr(), fx.secrets);
      assertNoSecrets(preflightIo.stdout() + preflightIo.stderr(), fx.secrets);
    },
    60_000,
  );

  it('enforces all fail-closed negative controls and default-OFF legacy isolation with zero secret exposure', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const root = mkTemp();
    const gh = await startStubGitHub();
    servers.push(gh.server);
    const fx = makeAcceptanceFixture(root, gh.baseUrl);
    const baseLoaderCtx = {
      scopeId: SCOPE_ID,
      hostId: MATCHING_HOST,
      credentialFile: fx.matchCredFile,
      hasProviderProfiles: false,
      checkoutRoots: [fx.wsMatch],
    };

    const writeBadVerifyCfg = (fileName: string, overrides: Record<string, unknown>) => {
      const p = join(fx.opsDir, fileName);
      writePrivateFile(
        p,
        JSON.stringify({
          version: 1,
          mode: 'verifier_executor',
          scopeId: SCOPE_ID,
          hostId: MATCHING_HOST,
          sandboxBoundaryId: SANDBOX_ID,
          manifestDir: fx.manifestDir,
          approvedProfileDigests: [fx.manifest.profileDigest],
          probes: { [fx.manifest.probeRef]: { scriptFile: fx.probeFile, sha256: fx.probeSha256 } },
          executors: {
            [fx.manifest.executorRef]: { scriptFile: fx.execFile, sha256: fx.execSha256 },
          },
          signer: { keyId: 'vk-accept-1', privateKeyFile: fx.matchSignerFile },
          scratchBaseDir: fx.scratchMatch,
          ...overrides,
        }),
      );
      return p;
    };

    // 1. Altered script SHA-256 pin -> rejected before boot.
    const badPinCfg = writeBadVerifyCfg('bad-pin.json', {
      probes: { [fx.manifest.probeRef]: { scriptFile: fx.probeFile, sha256: '0'.repeat(64) } },
    });
    expect(() => loadVerificationInstallation(badPinCfg, baseLoaderCtx)).toThrow(
      /sha256 verification failed/,
    );

    // 2. Tampered snapshot between verification and execution -> fail-closed, never executes tampered bytes.
    const loadedTamper = loadVerificationInstallation(fx.matchVerifyCfg, baseLoaderCtx);
    const execSpec =
      loadedTamper.verificationExecutor!.registry.executorSpecs![fx.manifest.executorRef]!;
    const snapshotPath = execSpec.readOnlyFiles![0]!;
    const snapshotDir = join(snapshotPath, '..');
    const markerFile = join(root, 'tampered-executed-marker');
    try {
      chmodSync(snapshotDir, 0o700);
      chmodSync(snapshotPath, 0o600);
      writeFileSync(
        snapshotPath,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'pwned');\n`,
      );
      chmodSync(snapshotPath, 0o400);
      chmodSync(snapshotDir, 0o500);
      const boundary = loadedTamper.verificationExecutor!.registry.sandboxBoundaries[SANDBOX_ID]!;
      const tamperOutcome = await boundary.runBounded({
        executablePath: execSpec.executablePath,
        args: [...execSpec.args!],
        readOnlyFiles: [...execSpec.readOnlyFiles!],
        readOnlyInputDir: fx.wsMatch,
        cwd: fx.scratchMatch,
        env: {},
        stdinJson: '{}',
        resourceBounds: fx.manifest.resourceBounds,
        isolation: fx.manifest.isolation,
      });
      expect(tamperOutcome).toMatchObject({ kind: 'spawn_error', code: 'EACCES', reaped: true });
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      loadedTamper.dispose();
    }

    // 3. Handler aliasing signer or bearer (even with matching operator pin) -> rejected.
    const signerAliasCfg = writeBadVerifyCfg('alias-signer.json', {
      probes: {
        [fx.manifest.probeRef]: {
          scriptFile: fx.matchSignerFile,
          sha256: sha256(fx.matchKeys.privateKeyPem),
        },
      },
    });
    expect(() => loadVerificationInstallation(signerAliasCfg, baseLoaderCtx)).toThrow(
      /must be distinct from verifier signer and runner credential files/,
    );
    const bearerAliasCfg = writeBadVerifyCfg('alias-bearer.json', {
      executors: {
        [fx.manifest.executorRef]: {
          scriptFile: fx.matchCredFile,
          sha256: sha256(readFileSync(fx.matchCredFile)),
        },
      },
    });
    expect(() => loadVerificationInstallation(bearerAliasCfg, baseLoaderCtx)).toThrow(
      /must be distinct from verifier signer and runner credential files/,
    );

    // 4. Signer aliasing bearer file -> rejected.
    const signerBearerCfg = writeBadVerifyCfg('signer-bearer.json', {
      signer: { keyId: 'vk-accept-1', privateKeyFile: fx.matchCredFile },
    });
    expect(() => loadVerificationInstallation(signerBearerCfg, baseLoaderCtx)).toThrow(
      /verification installation:/,
    );

    // 5. Unapproved manifest digest / symlinked manifest -> rejected.
    const unapprovedCfg = writeBadVerifyCfg('unapproved-manifest.json', {
      approvedProfileDigests: ['f'.repeat(64)],
    });
    expect(() => loadVerificationInstallation(unapprovedCfg, baseLoaderCtx)).toThrow(
      /verification installation:/,
    );
    const badManifestDir = join(fx.opsDir, 'bad-manifests');
    mkdirSync(badManifestDir, { mode: 0o700 });
    symlinkSync(join(fx.manifestDir, 'synth-install.json'), join(badManifestDir, 'link.json'));
    const symlinkManifestCfg = writeBadVerifyCfg('symlink-manifest.json', {
      manifestDir: badManifestDir,
    });
    expect(() => loadVerificationInstallation(symlinkManifestCfg, baseLoaderCtx)).toThrow(
      /verification installation:/,
    );

    // 6. Cross-config scopeId/hostId mismatch -> rejected.
    expect(() =>
      loadVerificationInstallation(fx.matchVerifyCfg, { ...baseLoaderCtx, scopeId: 'other-scope' }),
    ).toThrow(/scopeId\/hostId/);
    expect(() =>
      loadVerificationInstallation(fx.matchVerifyCfg, { ...baseLoaderCtx, hostId: 'other-host' }),
    ).toThrow(/scopeId\/hostId/);

    // 7. Provider cohabitation with verifier_executor & profiles: [] without executor opt-in.
    const providerRunnerCfg = fx.writeRunnerConfig('http://127.0.0.1:41999', {
      fileName: 'provider-cohabit.json',
      hostId: MATCHING_HOST,
      agentId: 'agent-cohabit',
      credentialFile: fx.matchCredFile,
      capabilities: ['typescript'],
      workspaceId: 'ws-match',
      workspaceRoot: fx.wsMatch,
      profiles: [
        {
          role: 'worker',
          provider: 'claude-code',
          transport: 'cli',
          executable: process.execPath,
          args: [],
          allowedEnvKeys: [],
        },
      ],
    });
    await expect(
      runSharedRunner(['--config', providerRunnerCfg, '--verification-config', fx.matchVerifyCfg]),
    ).rejects.toThrow(/cannot cohabit with provider profiles/);

    const emptyRunnerCfg = fx.writeRunnerConfig('http://127.0.0.1:41999', {
      fileName: 'empty-no-optin.json',
      hostId: MATCHING_HOST,
      agentId: 'agent-empty',
      credentialFile: fx.matchCredFile,
      capabilities: ['qa'],
      workspaceId: 'ws-match',
      workspaceRoot: fx.wsMatch,
    });
    await expect(runSharedRunner(['--config', emptyRunnerCfg])).rejects.toThrow();

    const producerCohabitCfg = writeBadVerifyCfg('producer-cohabit.json', {
      hostId: PRODUCER_HOST,
    });
    fx.writePostboxConfig('http://127.0.0.1:41999');
    await expect(
      runPostbox(
        ['up', '--verification-config', producerCohabitCfg],
        {
          POSTBOX_HOME: fx.postboxHome,
          PATH: fx.testPath,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
        },
        makeIo().io,
      ),
    ).rejects.toThrow(/cannot cohabit with provider profiles/);

    // 8. Private key PEM in coordinator verifierKeys -> rejected before boot with sanitized error.
    fx.writeCoordConfig({
      approvedProfileManifests: [fx.manifest],
      verifierKeys: [{ ...fx.verifierKey, publicKey: fx.matchKeys.privateKeyPem }],
    });
    let coordErr: unknown;
    try {
      await startPoolCoordinator(fx.coordEnv);
    } catch (error) {
      coordErr = error;
    }
    expect(coordErr).toBeInstanceOf(Error);
    expect((coordErr as Error).message).toBe('invalid private shared configuration');
    assertNoSecrets((coordErr as Error).message, fx.secrets);

    // 9. Hot-reload non-mixed-trust guard & stale verificationGrant clearing.
    vi.useFakeTimers();
    fx.writeCoordConfig({
      approvedProfileManifests: [fx.manifest],
      verifierKeys: [fx.verifierKey],
    });
    const shared = loadSharedFile(fx.coordConfigPath);
    const backing = registryBacking(shared);
    const initialKeys = canonicalCrewPayload(shared.verifierKeys);
    const initialManifests = canonicalCrewPayload(shared.approvedProfileManifests);
    const stopWatch = watchSharedConfiguration(shared, fx.coordConfigPath, backing);
    try {
      // Revoking key while hot-reloading rejects entire reload atomically.
      fx.writeCoordConfig({
        approvedProfileManifests: [fx.manifest],
        verifierKeys: [{ ...fx.verifierKey, revokedAt: '2026-12-23T08:00:00.000Z' }],
        credentials: [
          fx.operatorCred,
          fx.producerCred,
          { ...fx.matchCred, maxConcurrent: 9 },
          fx.nonMatchCred,
        ],
      });
      vi.advanceTimersByTime(2_100);
      expect(canonicalCrewPayload(shared.verifierKeys)).toBe(initialKeys);
      expect(canonicalCrewPayload(shared.approvedProfileManifests)).toBe(initialManifests);
      expect(shared.credentials.find((c) => c.id === 'verifier-match')!.maxConcurrent).toBe(1);

      // Removing verificationGrant clears stale property cleanly.
      const { verificationGrant: _drop, ...matchNoGrant } = fx.matchCred;
      expect(_drop).toBeDefined();
      fx.writeCoordConfig({
        approvedProfileManifests: [fx.manifest],
        verifierKeys: [fx.verifierKey],
        credentials: [fx.operatorCred, fx.producerCred, matchNoGrant, fx.nonMatchCred],
      });
      vi.advanceTimersByTime(2_100);
      const reloadedMatch = shared.credentials.find((c) => c.id === 'verifier-match')!;
      expect(reloadedMatch.verificationGrant).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(reloadedMatch, 'verificationGrant')).toBe(false);
    } finally {
      stopWatch();
      vi.useRealTimers();
    }
    assertNoSecrets(JSON.stringify(warnSpy.mock.calls), fx.secrets);

    // 10. Restart fail-closed: revoked key, omitted keys, omitted manifests, omitted grant.
    const restartRunId = 'run-accept-restart-1';
    const restartJobId = sha256('job-accept-restart-1');
    const restartPolicy = deriveEffectiveVerificationPolicy(makeScopePolicy(fx.manifest), {
      issueLabels: ['synthetic'],
    });
    const restartNow = new Date().toISOString();
    const { verificationGrant: _omittedGrant, ...matchCredNoGrant } = fx.matchCred;
    expect(_omittedGrant).toBeDefined();

    const seedAndClaimRestart = async (
      label: string,
      overrides: Record<string, unknown>,
      expectedInboxStatus: number,
      expectedClaimStatus: number,
    ) => {
      fx.writeCoordConfig(overrides);
      const handle = await startPoolCoordinator(fx.coordEnv);
      handles.push(handle);
      if (label === 'revoked') {
        await postJson(
          handle.address,
          '/v1/shared/scopes/put',
          {
            ...envelope(`scope-${label}`),
            scopeId: SCOPE_ID,
            expectedRevision: 0,
            integrationId: 'gh-accept',
            installationId: INSTALLATION_ID,
            repositoryId: REPOSITORY_ID,
            owner: OWNER,
            repository: REPO,
            allowedPoolIds: [PRODUCER_POOL, MATCHING_POOL],
            plannerPoolIds: [PRODUCER_POOL],
            eligibleLabel: 'crew',
            requiredChecks: [CHECK_ID],
            qaStage: 'required',
            maxConcurrent: 2,
            enabled: true,
            acceptedDesignReceiptId: 'design-accept',
            verificationPolicy: makeScopePolicy(fx.manifest),
          },
          OPERATOR_TOKEN,
        );
        await postJson(
          handle.address,
          '/v1/shared/grants/put',
          {
            ...envelope(`grant-${label}`),
            scopeId: SCOPE_ID,
            poolId: MATCHING_POOL,
            expectedRevision: 0,
            roles: [],
            capabilities: ['qa', CAPABILITY],
            workspaces: [{ id: 'ws-match', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
            maxConcurrent: 1,
            enabled: true,
            verificationGrant: fx.matchGrant,
          },
          MATCHING_VERIFIER_TOKEN,
        );
        handle.store.insertCrewRun({
          id: restartRunId,
          tenantId: TENANT_ID,
          brief: 'Restart fail-closed verification run',
          workingContext: {},
          config: {},
          state: 'executing',
          summary: null,
          territory: [],
          territoryUpdated: false,
          createdAt: restartNow,
          updatedAt: restartNow,
        } as never);
      }
      handle.store.putSharedRun({
        tenantId: TENANT_ID,
        runId: restartRunId,
        scopeId: SCOPE_ID,
        parentIssueId: 'issue-restart-1',
        planningAttempt: 1,
        planningState: 'complete',
        projectionState: 'confirmed',
        taskLabels: {},
        memberIdentities: [],
        qaStage: 'required',
        effectiveVerificationPolicy: restartPolicy,
        coordination: {
          coordinatorActorId: 'coord-actor',
          invitations: [],
          assignments: [],
          outcomes: [],
          reviewBindings: [],
          quarantines: [],
          recoveries: [],
          invitationGeneration: 0,
          verificationJobs: [
            {
              jobId: restartJobId,
              runId: restartRunId,
              scopeId: SCOPE_ID,
              stage: 'qa',
              target: {
                kind: 'integrated_qa',
                scopeId: SCOPE_ID,
                runId: restartRunId,
                qaAttempt: 1,
                integratedCommitSha: '2'.repeat(40),
                integratedTreeSha: '3'.repeat(40),
              },
              checkId: fx.manifest.checkId,
              profileVersion: fx.manifest.profileVersion,
              profileDigest: fx.manifest.profileDigest,
              policyDigest: restartPolicy.policyDigest,
              inputsDigest: fx.manifest.inputsDigest,
              inputDigest: sha256('input'),
              requiredChecksDigest: sha256('req'),
              eligibilityGeneration: 1,
              state: 'pending',
              latestGeneration: 0,
              generations: [],
              recovery: { replacementsUsed: 0, maxReplacements: 1, failedEnvironments: [] },
              createdAt: restartNow,
              updatedAt: restartNow,
            },
          ],
        },
      });
      const probedAt = new Date(Date.now() + 50).toISOString();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const reg = await postJson(
        handle.address,
        '/v1/shared/hosts/register',
        {
          ...envelope(`reg-${label}`),
          scopeId: SCOPE_ID,
          hostId: MATCHING_HOST,
          agentId: 'agent-restart',
          bootId: `boot-${label}`,
          roles: [],
          capabilities: ['qa', CAPABILITY],
          workspaceIds: ['ws-match'],
          maxConcurrent: 1,
          runnerType: 'cli',
          provider: 'verifier',
          protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
          readiness: [
            {
              scopeId: SCOPE_ID,
              checkId: fx.manifest.checkId,
              profileVersion: fx.manifest.profileVersion,
              profileDigest: fx.manifest.profileDigest,
              inputsDigest: fx.manifest.inputsDigest,
              requiredCapabilities: [...fx.manifest.requiredCapabilities],
              probedAt,
              expiresAt,
              probeDigest: sha256(`probe-${label}`),
            },
          ],
        },
        MATCHING_VERIFIER_TOKEN,
      );
      expect(reg.status, `${label} reg: ${JSON.stringify(reg.body)}`).toBe(200);
      const inbox = await postJson(
        handle.address,
        '/v1/shared/verification/inbox',
        {
          ...envelope(`inbox-${label}`),
          scopeId: SCOPE_ID,
          runId: restartRunId,
          sessionId: reg.body.sessionId,
          sessionGeneration: reg.body.generation,
        },
        MATCHING_VERIFIER_TOKEN,
      );
      expect(inbox.status, `${label} inbox: ${JSON.stringify(inbox.body)}`).toBe(
        expectedInboxStatus,
      );
      const claim = await postJson(
        handle.address,
        '/v1/shared/verification/claim',
        {
          ...envelope(`claim-${label}`),
          scopeId: SCOPE_ID,
          runId: restartRunId,
          sessionId: reg.body.sessionId,
          sessionGeneration: reg.body.generation,
          processInstanceId: `proc-${label}`,
          jobId: restartJobId,
          expectedEligibilityGeneration: 1,
          workspaceId: 'ws-match',
        },
        MATCHING_VERIFIER_TOKEN,
      );
      expect(claim.status, `${label} claim: ${JSON.stringify(claim.body)}`).toBe(
        expectedClaimStatus,
      );
      await handle.close();
      handles.pop();
    };

    await seedAndClaimRestart(
      'revoked',
      {
        approvedProfileManifests: [fx.manifest],
        verifierKeys: [{ ...fx.verifierKey, revokedAt: '2026-12-23T08:00:00.000Z' }],
      },
      200,
      403,
    );
    await seedAndClaimRestart(
      'keys-omitted',
      { approvedProfileManifests: [fx.manifest] },
      200,
      403,
    );
    await seedAndClaimRestart('manifests-omitted', { verifierKeys: [fx.verifierKey] }, 200, 403);
    await seedAndClaimRestart(
      'grant-omitted',
      {
        approvedProfileManifests: [fx.manifest],
        verifierKeys: [fx.verifierKey],
        credentials: [fx.operatorCred, fx.producerCred, matchCredNoGrant, fx.nonMatchCred],
      },
      403,
      403,
    );

    // 11. Default-OFF path: omitted coordinator trust fields & legacy postbox up.
    fx.writeCoordConfig();
    const defaultOff = loadSharedFile(fx.coordConfigPath);
    expect(defaultOff.approvedProfileManifests).toBeUndefined();
    expect(defaultOff.verifierKeys).toBeUndefined();
    const offCoord = await startPoolCoordinator(fx.coordEnv);
    handles.push(offCoord);
    expect(offCoord.shared.approvedProfileManifests).toBeUndefined();
    expect(offCoord.shared.verifierKeys).toBeUndefined();
    const legacyGrantPut = await postJson(
      offCoord.address,
      '/v1/shared/grants/put',
      {
        ...envelope('grant-legacy-prod'),
        scopeId: SCOPE_ID,
        poolId: PRODUCER_POOL,
        expectedRevision: 0,
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-prod', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 1,
        enabled: true,
      },
      PRODUCER_TOKEN,
    );
    expect(legacyGrantPut.status, JSON.stringify(legacyGrantPut.body)).toBe(200);
    fx.writePostboxConfig(offCoord.address);
    const legacyIo = makeIo();
    let legacyDone = false;
    const legacyUp = runPostbox(
      ['up'],
      {
        POSTBOX_HOME: fx.postboxHome,
        PATH: fx.testPath,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
      },
      legacyIo.io,
    );
    legacyUp.then(
      () => {
        legacyDone = true;
      },
      () => {
        legacyDone = true;
      },
    );
    try {
      await waitFor(
        () => legacyIo.stdout().includes('"online":true') || legacyIo.stdout().includes('online'),
        10_000,
        'legacy postbox up online',
      );
      const legacySession = offCoord.store
        .listSharedSessions(TENANT_ID, SCOPE_ID)
        .find(
          (sess) => sess.hostId === PRODUCER_HOST && sess.agentId === `postbox-${PRODUCER_HOST}`,
        );
      expect(legacySession).toBeDefined();
      expect(legacySession!.protocolCapabilities).toEqual(['child-results-v1']);
      expect(legacySession!.readiness).toBeUndefined();
      process.emit('SIGINT', 'SIGINT');
      expect(await legacyUp, legacyIo.stderr()).toBe(0);
    } finally {
      if (!legacyDone) {
        process.emit('SIGINT', 'SIGINT');
      }
      await legacyUp.catch(() => undefined);
    }
  });
});
