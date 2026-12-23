import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { loadSharedFile } from '../../src/config/shared-file';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type EffectiveVerificationPolicy,
  type SharedCredential,
  type SharedRunRecord,
  type SharedVerificationGrant,
  type SharedVerifierKeyRecord,
} from '../../src/domain/shared';
import { logger } from '../../src/obs/logger';
import { canonicalCrewPayload } from '../../src/store/store';

const SANDBOX_ID = 'linux-cgroup-bwrap-v1';
const CHECK_ID = 'synthetic-coord-qa';
const CAPABILITY = 'synthetic-coord-cap';
const COLLAB_ID = 'collab-coord-verify';
const TENANT_ID = `shared:${COLLAB_ID}`;
const SCOPE_ID = 'scope';
const POOL_ID = 'pool-v1';
const HOST_ID = 'host-v1';
const INSTALLATION_ID = '10';
const REPOSITORY_ID = '20';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function makeManifest(checkId = CHECK_ID, version = '1.0.0'): ApprovedProfileManifest {
  const inputs = { family: 'synthetic-coord', checkId, mode: 'strict' };
  const body = {
    checkId,
    profileVersion: version,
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
    expectedEvidence: [{ kind: 'synthetic_report', requiredDigests: ['log'] }],
    probeRef: `probe:${checkId}`,
    executorRef: `exec:${checkId}`,
  };
  return { ...body, profileDigest: computeProfileDigest(body) };
}

function makeVerifierKey(
  keyId: string,
  publicKeyPem: string,
  profileDigests: string[],
  overrides: Partial<SharedVerifierKeyRecord> = {},
): SharedVerifierKeyRecord {
  return {
    keyId,
    publicKey: publicKeyPem,
    tenantId: TENANT_ID,
    scopeId: SCOPE_ID,
    poolId: POOL_ID,
    hostId: HOST_ID,
    allowedProfileDigests: profileDigests,
    allowedSandboxBoundaryIds: [SANDBOX_ID],
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    ...overrides,
  };
}

function makeGrant(profileDigest: string, checkId = CHECK_ID): SharedVerificationGrant {
  return {
    enabled: true,
    stages: ['qa', 'work'],
    checkIds: [checkId],
    profileDigests: [profileDigest],
    allowBundleRead: true,
    allowBundleUpload: true,
  };
}

function makeAcceptedDesign(receiptId = 'design', revision = 1) {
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
      manifestDigest: sha256(`synthetic-design-${receiptId}`),
      decision: 'SHIP' as const,
      proofEvidenceDigest: sha256(`synthetic-proof-${receiptId}`),
      validatedByOperatorId: 'fixture-operator',
    },
  };
}

function writePrivateFile(path: string, contents: string | Buffer): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function createFixtureLayout(dir: string, githubBaseUrl: string) {
  const replayKeyFile = join(dir, 'replay.key');
  const githubKeyFile = join(dir, 'github-app.pem');
  const configPath = join(dir, 'shared.json');
  const dbPath = join(dir, 'coordinator.sqlite');
  const { privateKey: ghPrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writePrivateFile(replayKeyFile, Buffer.alloc(32, 0x33));
  writePrivateFile(githubKeyFile, ghPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString());

  const operatorToken = 'op-token-synthetic-coord-0001';
  const verifierToken = 'vr-token-synthetic-coord-0002';
  const manifest = makeManifest();
  const keyPair = makeEd25519Pair();
  const verifierKey = makeVerifierKey('vk-test-1', keyPair.publicKeyPem, [manifest.profileDigest]);
  const fullGrant = makeGrant(manifest.profileDigest);

  const operatorCredential: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    userId: 'operator-user',
    tokenHash: sha256(operatorToken),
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

  const verifierCredential: SharedCredential = {
    id: 'verifier',
    audience: 'shared-v1',
    userId: 'verifier-user',
    tokenHash: sha256(verifierToken),
    scopeIds: [SCOPE_ID],
    repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
    permissions: ['contribute'],
    roles: [],
    capabilities: ['qa', CAPABILITY],
    workspaces: [{ id: 'ws-v1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
    poolId: POOL_ID,
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    verificationGrant: fullGrant,
  };

  const baseJson = {
    collaborationId: COLLAB_ID,
    keyId: 'coord-key-1',
    replayKeyFile,
    credentials: [operatorCredential, verifierCredential],
    acceptedDesigns: [makeAcceptedDesign()],
    artifactOrigins: [],
    github: {
      baseUrl: githubBaseUrl,
      appId: '1',
      appSlug: 'fixture-app',
      privateKeyFile: githubKeyFile,
    },
  };

  const writeConfig = (overrides: Record<string, unknown> = {}) => {
    const body = { ...baseJson, ...overrides };
    writePrivateFile(configPath, JSON.stringify(body, null, 2));
    return body;
  };

  return {
    configPath,
    dbPath,
    baseJson,
    manifest,
    keyPair,
    verifierKey,
    fullGrant,
    operatorToken,
    verifierToken,
    operatorCredential,
    verifierCredential,
    writeConfig,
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
            name: 'repo',
            full_name: 'owner/repo',
            owner: { login: 'owner' },
          },
        ],
      });
    }
    if (path === '/repos/owner/repo') {
      return send(200, {
        id: Number(REPOSITORY_ID),
        name: 'repo',
        full_name: 'owner/repo',
        owner: { login: 'owner' },
        permissions: { pull: true },
      });
    }
    return send(404, { message: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makeCoordinatorEnv(configPath: string, dbPath: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    POSTBOX_LISTENER_PROFILE: 'shared',
    SHARED_CONFIG_FILE: configPath,
    POSTBOX_DB: dbPath,
    HOST: '127.0.0.1',
    PORT: '0',
    AUTH_MODE: 'multi',
    POSTBOX_POOL_COORDINATOR_URL: 'http://127.0.0.1:41999',
    POSTBOX_POOL_BINARY_BASE_URL: 'http://127.0.0.1:41999',
    POSTBOX_POOL_GITHUB_API_URL: 'http://127.0.0.1:41999',
  };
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

function makeScopePolicy(manifest: ApprovedProfileManifest) {
  return {
    policyVersion: 'synthetic-coord-v1',
    checks: {
      [manifest.checkId]: {
        profileVersion: manifest.profileVersion,
        profileDigest: manifest.profileDigest,
        inputsDigest: manifest.inputsDigest,
      },
    },
    rules: [
      {
        id: 'synthetic-qa-rule',
        match: { labels: ['synthetic'], roles: ['qa' as const] },
        requireChecks: [manifest.checkId],
      },
    ],
  };
}

function makeEffectivePolicy(manifest: ApprovedProfileManifest): EffectiveVerificationPolicy {
  const scopePolicy = makeScopePolicy(manifest);
  return {
    ...scopePolicy,
    policyDigest: sha256(canonicalCrewPayload(scopePolicy)),
    stageChecks: { work: [], review: [], qa: [manifest.checkId] },
  };
}

describe('coordinator private verification config and safe reload semantics', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];
  const handles: PoolCoordinatorHandle[] = [];

  const mkTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-coord-verify-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (handles.length > 0) {
      await handles
        .pop()!
        .close()
        .catch(() => undefined);
    }
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('retains valid approvedProfileManifests and public Ed25519 verifierKeys and preserves omitted default-OFF', () => {
    const dir = mkTemp();
    const layout = createFixtureLayout(dir, 'http://127.0.0.1:4000');

    // Omitted: default-OFF
    layout.writeConfig();
    const omitted = loadSharedFile(layout.configPath);
    expect(omitted.approvedProfileManifests).toBeUndefined();
    expect(omitted.verifierKeys).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(omitted, 'approvedProfileManifests')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(omitted, 'verifierKeys')).toBe(false);

    // Provided: retained verbatim and validated
    layout.writeConfig({
      approvedProfileManifests: [layout.manifest],
      verifierKeys: [layout.verifierKey],
    });
    const loaded = loadSharedFile(layout.configPath);
    expect(loaded.approvedProfileManifests).toEqual([layout.manifest]);
    expect(loaded.verifierKeys).toEqual([layout.verifierKey]);
  });

  it('rejects private key material, non-Ed25519 keys, malformed manifests, bad digests, and duplicates with sanitized error', () => {
    const dir = mkTemp();
    const layout = createFixtureLayout(dir, 'http://127.0.0.1:4000');
    const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecPublicPem = ecPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPublicPem = rsaPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const secretFragment = layout.keyPair.privateKeyPem.split('\n')[1]!;

    const expectRejectedSanitized = (overrides: Record<string, unknown>, leakedToken?: string) => {
      layout.writeConfig(overrides);
      let caught: unknown;
      try {
        loadSharedFile(layout.configPath);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toBe('invalid private shared configuration');
      expect(message).not.toContain(secretFragment);
      expect(message).not.toContain('PRIVATE KEY');
      if (leakedToken) expect(message).not.toContain(leakedToken);
    };

    // Private Ed25519 PKCS#8 PEM placed in publicKey
    expectRejectedSanitized({
      verifierKeys: [
        makeVerifierKey('vk-priv', layout.keyPair.privateKeyPem, [layout.manifest.profileDigest]),
      ],
    });

    // Combined public + private PEM containing PRIVATE KEY marker
    expectRejectedSanitized({
      verifierKeys: [
        makeVerifierKey(
          'vk-combo',
          `${layout.keyPair.publicKeyPem}\n${layout.keyPair.privateKeyPem}`,
          [layout.manifest.profileDigest],
        ),
      ],
    });

    // Non-Ed25519 EC public key
    expectRejectedSanitized({
      verifierKeys: [makeVerifierKey('vk-ec', ecPublicPem, [layout.manifest.profileDigest])],
    });

    // Non-Ed25519 RSA public key
    expectRejectedSanitized({
      verifierKeys: [makeVerifierKey('vk-rsa', rsaPublicPem, [layout.manifest.profileDigest])],
    });

    // Duplicate PEM blocks / trailing garbage
    expectRejectedSanitized({
      verifierKeys: [
        makeVerifierKey(
          'vk-extra',
          `${layout.keyPair.publicKeyPem}${layout.keyPair.publicKeyPem}`,
          [layout.manifest.profileDigest],
        ),
      ],
    });
    expectRejectedSanitized({
      verifierKeys: [
        makeVerifierKey('vk-garbage', `${layout.keyPair.publicKeyPem}\nextra`, [
          layout.manifest.profileDigest,
        ]),
      ],
    });

    // Non-array verifierKeys / approvedProfileManifests
    expectRejectedSanitized({ verifierKeys: {} });
    expectRejectedSanitized({ approvedProfileManifests: {} });

    // Non-object entry inside verifierKeys
    expectRejectedSanitized({ verifierKeys: ['not-an-object'] });

    // Duplicate keyId
    expectRejectedSanitized({
      verifierKeys: [
        layout.verifierKey,
        makeVerifierKey('vk-test-1', makeEd25519Pair().publicKeyPem, [
          layout.manifest.profileDigest,
        ]),
      ],
    });

    // Malformed manifest (unexpected field)
    expectRejectedSanitized({
      approvedProfileManifests: [{ ...layout.manifest, unexpected: true }],
    });

    // Bad profileDigest
    expectRejectedSanitized({
      approvedProfileManifests: [{ ...layout.manifest, profileDigest: 'a'.repeat(64) }],
    });

    // Duplicate manifest pin
    expectRejectedSanitized({
      approvedProfileManifests: [layout.manifest, layout.manifest],
    });
  });

  it('watchSharedConfiguration deletes removed verificationGrant, narrows cleanly, and preserves SQLite/invite credentials', () => {
    vi.useFakeTimers();
    const dir = mkTemp();
    const layout = createFixtureLayout(dir, 'http://127.0.0.1:4000');
    layout.writeConfig({
      approvedProfileManifests: [layout.manifest],
      verifierKeys: [layout.verifierKey],
    });

    const shared = loadSharedFile(layout.configPath);
    const backing = registryBacking(shared);

    // Simulate a pool-invite credential hydrated from SQLite after boot.
    const runtimeInviteCred: SharedCredential = {
      id: 'invite-runner-01',
      audience: 'shared-v1',
      userId: 'invited-user',
      tokenHash: sha256('invite-runner-token'),
      scopeIds: [SCOPE_ID],
      repositories: [{ installationId: INSTALLATION_ID, repositoryId: REPOSITORY_ID }],
      permissions: ['contribute'],
      roles: ['worker'],
      capabilities: ['typescript'],
      workspaces: [{ id: 'ws-inv-1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
      poolId: 'pool-invite',
      maxConcurrent: 1,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    };
    shared.credentials.push(runtimeInviteCred);

    const stop = watchSharedConfiguration(shared, layout.configPath, backing);
    try {
      // Narrow verificationGrant first
      const narrowedGrant: SharedVerificationGrant = {
        enabled: true,
        stages: ['qa'],
        checkIds: [CHECK_ID],
        profileDigests: [layout.manifest.profileDigest],
        allowBundleRead: true,
        allowBundleUpload: false,
      };
      layout.writeConfig({
        approvedProfileManifests: [layout.manifest],
        verifierKeys: [layout.verifierKey],
        credentials: [
          layout.operatorCredential,
          { ...layout.verifierCredential, verificationGrant: narrowedGrant },
        ],
      });
      vi.advanceTimersByTime(2_100);

      const verifierAfterNarrow = shared.credentials.find((c) => c.id === 'verifier')!;
      expect(verifierAfterNarrow.verificationGrant).toEqual(narrowedGrant);
      expect(shared.credentials.find((c) => c.id === 'invite-runner-01')).toBe(runtimeInviteCred);

      // Remove verificationGrant completely — must NOT leave stale property via Object.assign
      const { verificationGrant: _removed, ...verifierWithoutGrant } = layout.verifierCredential;
      expect(_removed).toBeDefined();
      layout.writeConfig({
        approvedProfileManifests: [layout.manifest],
        verifierKeys: [layout.verifierKey],
        credentials: [layout.operatorCredential, verifierWithoutGrant],
      });
      vi.advanceTimersByTime(2_100);

      const verifierAfterRemoval = shared.credentials.find((c) => c.id === 'verifier')!;
      expect(verifierAfterRemoval.verificationGrant).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(verifierAfterRemoval, 'verificationGrant')).toBe(
        false,
      );
      expect(shared.credentials.find((c) => c.id === 'invite-runner-01')).toBe(runtimeInviteCred);
    } finally {
      stop();
    }
  });

  it('watchSharedConfiguration rejects the entire reload when verifierKeys or approvedProfileManifests change', () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const dir = mkTemp();
    const layout = createFixtureLayout(dir, 'http://127.0.0.1:4000');
    layout.writeConfig({
      approvedProfileManifests: [layout.manifest],
      verifierKeys: [layout.verifierKey],
    });

    const shared = loadSharedFile(layout.configPath);
    const backing = registryBacking(shared);
    const initialCreds = canonicalCrewPayload(shared.credentials);
    const initialDesigns = canonicalCrewPayload(shared.acceptedDesigns);
    const initialManifests = canonicalCrewPayload(shared.approvedProfileManifests);
    const initialKeys = canonicalCrewPayload(shared.verifierKeys);
    const stop = watchSharedConfiguration(shared, layout.configPath, backing);

    try {
      const changedCred = { ...layout.operatorCredential, maxConcurrent: 9 };
      const addedDesign = makeAcceptedDesign('design-new', 2);

      // 1. verifierKeys revoked while credentials & acceptedDesigns also changed -> reject ENTIRE reload
      layout.writeConfig({
        approvedProfileManifests: [layout.manifest],
        verifierKeys: [{ ...layout.verifierKey, revokedAt: '2026-12-23T08:00:00.000Z' }],
        credentials: [changedCred, layout.verifierCredential],
        acceptedDesigns: [makeAcceptedDesign(), addedDesign],
      });
      vi.advanceTimersByTime(2_100);
      expect(canonicalCrewPayload(shared.credentials)).toBe(initialCreds);
      expect(canonicalCrewPayload(shared.acceptedDesigns)).toBe(initialDesigns);
      expect(canonicalCrewPayload(shared.approvedProfileManifests)).toBe(initialManifests);
      expect(canonicalCrewPayload(shared.verifierKeys)).toBe(initialKeys);

      // 2. verifierKeys omitted -> reject ENTIRE reload
      layout.writeConfig({
        approvedProfileManifests: [layout.manifest],
        credentials: [changedCred, layout.verifierCredential],
        acceptedDesigns: [makeAcceptedDesign(), addedDesign],
      });
      vi.advanceTimersByTime(2_100);
      expect(canonicalCrewPayload(shared.credentials)).toBe(initialCreds);
      expect(canonicalCrewPayload(shared.acceptedDesigns)).toBe(initialDesigns);
      expect(canonicalCrewPayload(shared.verifierKeys)).toBe(initialKeys);

      // 3. approvedProfileManifests modified -> reject ENTIRE reload
      const secondManifest = makeManifest('synthetic-coord-qa-2');
      layout.writeConfig({
        approvedProfileManifests: [layout.manifest, secondManifest],
        verifierKeys: [layout.verifierKey],
        credentials: [changedCred, layout.verifierCredential],
        acceptedDesigns: [makeAcceptedDesign(), addedDesign],
      });
      vi.advanceTimersByTime(2_100);
      expect(canonicalCrewPayload(shared.credentials)).toBe(initialCreds);
      expect(canonicalCrewPayload(shared.acceptedDesigns)).toBe(initialDesigns);
      expect(canonicalCrewPayload(shared.approvedProfileManifests)).toBe(initialManifests);

      // 4. approvedProfileManifests omitted -> reject ENTIRE reload
      layout.writeConfig({
        verifierKeys: [layout.verifierKey],
        credentials: [changedCred, layout.verifierCredential],
        acceptedDesigns: [makeAcceptedDesign(), addedDesign],
      });
      vi.advanceTimersByTime(2_100);
      expect(canonicalCrewPayload(shared.credentials)).toBe(initialCreds);
      expect(canonicalCrewPayload(shared.acceptedDesigns)).toBe(initialDesigns);
      expect(canonicalCrewPayload(shared.approvedProfileManifests)).toBe(initialManifests);

      expect(warnSpy).toHaveBeenCalled();
      const serializedLogs = JSON.stringify(warnSpy.mock.calls);
      expect(serializedLogs).toContain(layout.configPath);
      expect(serializedLogs).not.toContain(layout.keyPair.privateKeyPem);
      expect(serializedLogs).not.toContain(layout.keyPair.publicKeyPem);
      expect(serializedLogs).not.toContain(layout.operatorToken);
      expect(serializedLogs).not.toContain(layout.verifierToken);
    } finally {
      stop();
    }
  });

  it('startPoolCoordinator exposes loaded trust config without duplicating registries and fails closed on restart after revocation or omission', async () => {
    const dir = mkTemp();
    const gh = await startStubGitHub();
    servers.push(gh.server);
    const layout = createFixtureLayout(dir, gh.baseUrl);
    layout.writeConfig({
      approvedProfileManifests: [layout.manifest],
      verifierKeys: [layout.verifierKey],
    });

    const scopePolicy = makeScopePolicy(layout.manifest);
    const policy = makeEffectivePolicy(layout.manifest);
    const env = makeCoordinatorEnv(layout.configPath, layout.dbPath);

    // Boot 1: full valid config
    const boot1 = await startPoolCoordinator(env);
    handles.push(boot1);
    expect(boot1.shared.approvedProfileManifests).toEqual([layout.manifest]);
    expect(boot1.shared.verifierKeys).toEqual([layout.verifierKey]);

    const scopePut = await postJson(
      boot1.address,
      '/v1/shared/scopes/put',
      {
        ...envelope('scope-put-1'),
        scopeId: SCOPE_ID,
        expectedRevision: 0,
        integrationId: 'gh-fixture',
        installationId: INSTALLATION_ID,
        repositoryId: REPOSITORY_ID,
        owner: 'owner',
        repository: 'repo',
        allowedPoolIds: [POOL_ID],
        plannerPoolIds: [POOL_ID],
        eligibleLabel: 'crew',
        requiredChecks: [CHECK_ID],
        qaStage: 'required',
        maxConcurrent: 2,
        enabled: true,
        acceptedDesignReceiptId: 'design',
        verificationPolicy: scopePolicy,
      },
      layout.operatorToken,
    );
    expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

    const grantPut = await postJson(
      boot1.address,
      '/v1/shared/grants/put',
      {
        ...envelope('grant-put-1'),
        scopeId: SCOPE_ID,
        poolId: POOL_ID,
        expectedRevision: 0,
        roles: [],
        capabilities: ['qa', CAPABILITY],
        workspaces: [{ id: 'ws-v1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        verificationGrant: layout.fullGrant,
      },
      layout.verifierToken,
    );
    expect(grantPut.status, JSON.stringify(grantPut.body)).toBe(200);

    const nowIso = new Date().toISOString();
    let probeOffsetMs = 0;
    const registerHost = async (baseUrl: string, reqId: string) => {
      probeOffsetMs += 10;
      const probedAtMs = Date.now() + probeOffsetMs;
      const probedAt = new Date(probedAtMs).toISOString();
      const offerExpiresAt = new Date(probedAtMs + 60_000).toISOString();
      const res = await postJson(
        baseUrl,
        '/v1/shared/hosts/register',
        {
          ...envelope(reqId),
          scopeId: SCOPE_ID,
          hostId: HOST_ID,
          agentId: 'agent-v1',
          bootId: `boot-${reqId}`,
          roles: [],
          capabilities: ['qa', CAPABILITY],
          workspaceIds: ['ws-v1'],
          maxConcurrent: 2,
          runnerType: 'cli',
          provider: 'synthetic-verifier',
          protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
          readiness: [
            {
              scopeId: SCOPE_ID,
              checkId: layout.manifest.checkId,
              profileVersion: layout.manifest.profileVersion,
              profileDigest: layout.manifest.profileDigest,
              inputsDigest: layout.manifest.inputsDigest,
              requiredCapabilities: [...layout.manifest.requiredCapabilities],
              probedAt,
              expiresAt: offerExpiresAt,
              probeDigest: sha256(`probe-${reqId}`),
            },
          ],
        },
        layout.verifierToken,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return {
        sessionId: String(res.body.sessionId),
        sessionGeneration: Number(res.body.generation),
      };
    };

    const runId = 'run-verify-coord-1';
    const jobId = sha256('job-verify-coord-1');
    const policyDigest = policy.policyDigest;
    const reg1 = await registerHost(boot1.address, 'host-reg-1');

    // Seed a synthetic active crew run + pending verification job in SQLite
    boot1.store.insertCrewRun({
      id: runId,
      tenantId: TENANT_ID,
      brief: 'Synthetic Coord Verify Run',
      workingContext: {},
      config: {},
      state: 'executing',
      summary: null,
      territory: [],
      territoryUpdated: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    } as never);
    const runRecord: SharedRunRecord = {
      tenantId: TENANT_ID,
      runId,
      scopeId: SCOPE_ID,
      parentIssueId: 'issue-1',
      planningAttempt: 1,
      planningState: 'complete',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      qaStage: 'required',
      effectiveVerificationPolicy: policy,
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
            jobId,
            runId,
            scopeId: SCOPE_ID,
            stage: 'qa',
            target: {
              kind: 'integrated_qa',
              scopeId: SCOPE_ID,
              runId,
              qaAttempt: 1,
              integratedCommitSha: '2'.repeat(40),
              integratedTreeSha: '3'.repeat(40),
            },
            checkId: layout.manifest.checkId,
            profileVersion: layout.manifest.profileVersion,
            profileDigest: layout.manifest.profileDigest,
            policyDigest,
            inputsDigest: layout.manifest.inputsDigest,
            inputDigest: sha256('input'),
            requiredChecksDigest: sha256('req'),
            eligibilityGeneration: 1,
            state: 'pending',
            latestGeneration: 0,
            generations: [],
            recovery: {
              replacementsUsed: 0,
              maxReplacements: 1,
              failedEnvironments: [],
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      },
    };
    boot1.store.putSharedRun(runRecord);

    const inbox1 = await postJson(
      boot1.address,
      '/v1/shared/verification/inbox',
      {
        ...envelope('inbox-1'),
        scopeId: SCOPE_ID,
        runId,
        sessionId: reg1.sessionId,
        sessionGeneration: reg1.sessionGeneration,
      },
      layout.verifierToken,
    );
    expect(inbox1.status, JSON.stringify(inbox1.body)).toBe(200);
    // inbox omits jobs without an authorized repo path for actual-diff verification; claim proves all trust gates pass.

    const claim1 = await postJson(
      boot1.address,
      '/v1/shared/verification/claim',
      {
        ...envelope('claim-1'),
        runId,
        scopeId: SCOPE_ID,
        sessionId: reg1.sessionId,
        sessionGeneration: reg1.sessionGeneration,
        processInstanceId: 'proc-1',
        jobId,
        expectedEligibilityGeneration: 1,
        workspaceId: 'ws-v1',
      },
      layout.verifierToken,
    );
    // All trust gates (grant, manifest, verifier key, policy, readiness) passed;
    // claim only stops at git bundle diff because this config test has no synthetic git repo.
    expect(claim1.status, JSON.stringify(claim1.body)).toBe(409);
    expect(JSON.stringify(claim1.body)).toContain('authorized repository path');
    await boot1.close();
    handles.pop();

    // Reset job to pending before testing fail-closed restarts
    const seededJob = runRecord.coordination!.verificationJobs![0]!;
    seededJob.state = 'pending';
    seededJob.latestGeneration = 0;
    seededJob.generations = [];
    seededJob.eligibilityGeneration = 2;

    const restartAndClaim = async (
      label: string,
      configOverrides: Record<string, unknown>,
      expectedStatus: number,
      expectedReasonSubstring: string,
    ) => {
      layout.writeConfig(configOverrides);
      const handle = await startPoolCoordinator(env);
      handles.push(handle);
      handle.store.putSharedRun(runRecord);
      const reg = await registerHost(handle.address, `host-reg-${label}`);
      const inbox = await postJson(
        handle.address,
        '/v1/shared/verification/inbox',
        {
          ...envelope(`inbox-${label}`),
          scopeId: SCOPE_ID,
          runId,
          sessionId: reg.sessionId,
          sessionGeneration: reg.sessionGeneration,
        },
        layout.verifierToken,
      );
      if (label === 'grant-omitted') {
        expect(inbox.status).toBe(403);
      } else {
        expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
        expect(inbox.body.items).toEqual([]);
      }
      const claim = await postJson(
        handle.address,
        '/v1/shared/verification/claim',
        {
          ...envelope(`claim-${label}`),
          runId,
          scopeId: SCOPE_ID,
          sessionId: reg.sessionId,
          sessionGeneration: reg.sessionGeneration,
          processInstanceId: `proc-${label}`,
          jobId,
          expectedEligibilityGeneration: 2,
          workspaceId: 'ws-v1',
        },
        layout.verifierToken,
      );
      expect(claim.status, `${label}: ${JSON.stringify(claim.body)}`).toBe(expectedStatus);
      expect(JSON.stringify(claim.body)).toContain(expectedReasonSubstring);
      return handle;
    };

    // Restart A: verifier key revoked
    const bootA = await restartAndClaim(
      'key-revoked',
      {
        approvedProfileManifests: [layout.manifest],
        verifierKeys: [{ ...layout.verifierKey, revokedAt: nowIso }],
      },
      403,
      'trusted verifier key is not configured',
    );
    expect(bootA.shared.verifierKeys?.[0]?.revokedAt).toBe(nowIso);
    await bootA.close();
    handles.pop();

    // Restart B: verifierKeys omitted
    const bootB = await restartAndClaim(
      'key-omitted',
      {
        approvedProfileManifests: [layout.manifest],
      },
      403,
      'trusted verifier key is not configured',
    );
    expect(bootB.shared.verifierKeys).toBeUndefined();
    await bootB.close();
    handles.pop();

    // Restart C: approvedProfileManifests omitted
    const bootC = await restartAndClaim(
      'manifest-omitted',
      {
        verifierKeys: [layout.verifierKey],
      },
      403,
      'approved profile manifest is not configured',
    );
    expect(bootC.shared.approvedProfileManifests).toBeUndefined();
    await bootC.close();
    handles.pop();

    // Restart D: credential.verificationGrant omitted
    const { verificationGrant: _omittedGrant, ...verifierNoGrant } = layout.verifierCredential;
    expect(_omittedGrant).toBeDefined();
    const bootD = await restartAndClaim(
      'grant-omitted',
      {
        approvedProfileManifests: [layout.manifest],
        verifierKeys: [layout.verifierKey],
        credentials: [layout.operatorCredential, verifierNoGrant],
      },
      403,
      'positive verificationGrant required',
    );
    expect(
      bootD.shared.credentials.find((c) => c.id === 'verifier')?.verificationGrant,
    ).toBeUndefined();
    // grant_put attempting to assert verificationGrant must also fail closed
    const widenedGrant = await postJson(
      bootD.address,
      '/v1/shared/grants/put',
      {
        ...envelope('grant-put-widen'),
        scopeId: SCOPE_ID,
        poolId: POOL_ID,
        expectedRevision: 1,
        roles: [],
        capabilities: ['qa', CAPABILITY],
        workspaces: [{ id: 'ws-v1', repositoryId: REPOSITORY_ID, isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        verificationGrant: layout.fullGrant,
      },
      layout.verifierToken,
    );
    expect(widenedGrant.status).toBe(403);
    await bootD.close();
    handles.pop();
  });
});
