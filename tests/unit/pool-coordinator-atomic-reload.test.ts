import { createHash, generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeInputsDigest,
  computeProfileDigest,
} from '../../src/adapters/verification-profiles';
import { registryBacking, watchSharedConfiguration } from '../../src/cli/pool-coordinator';
import { loadSharedFile } from '../../src/config/shared-file';
import type { SharedAcceptedDesign, SharedCredential } from '../../src/domain/shared';
import { logger } from '../../src/obs/logger';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { initializePoolInviteSchema } from '../../src/store/sqlite/schema';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const collaborationId = 'atomic-reload';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const githubKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const publicKey = generateKeyPairSync('ed25519')
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();
const manifestBody = {
  checkId: 'reload-check',
  profileVersion: '1.0.0',
  inputs: { mode: 'strict' },
  inputsDigest: computeInputsDigest({ mode: 'strict' }),
  requiredCapabilities: ['reload-check'],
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
    sandboxBoundary: 'linux-cgroup-bwrap-v1',
  },
  expectedEvidence: [{ kind: 'synthetic_report', requiredDigests: ['log'] }],
  probeRef: 'probe:reload-check',
  executorRef: 'exec:reload-check',
};
const manifest = { ...manifestBody, profileDigest: computeProfileDigest(manifestBody) };
const verifierKey = {
  keyId: 'verifier-key',
  publicKey,
  tenantId: `shared:${collaborationId}`,
  scopeId: 'scope',
  poolId: 'pool',
  hostId: 'host',
  allowedProfileDigests: [manifest.profileDigest],
  allowedSandboxBoundaryIds: ['linux-cgroup-bwrap-v1'],
  expiresAt: '2099-01-01T00:00:00.000Z',
  revokedAt: null,
};

function credential(id: string): SharedCredential {
  return {
    id,
    audience: 'shared-v1',
    tokenHash: sha256(id),
    userId: `${id}-user`,
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['contribute'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: ['worker'],
    capabilities: ['typescript'],
    workspaces: [{ id: `${id}-workspace`, repositoryId: '20', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
    verificationGrant: {
      enabled: true,
      stages: ['qa', 'work'],
      checkIds: ['reload-check'],
      profileDigests: [manifest.profileDigest],
      allowBundleRead: true,
      allowBundleUpload: true,
    },
  };
}

function design(receiptId: string): SharedAcceptedDesign {
  return {
    receiptId,
    registryRevision: 1,
    enabled: true,
    authorizedScopeIds: ['scope'],
    receipt: {
      id: receiptId,
      runId: 'design-run',
      taskId: 'design-task',
      attempt: 0,
      authorMemberId: 'author',
      reviewerMemberId: 'reviewer',
      reviewerUserId: 'reviewer-user',
      manifestDigest: sha256(receiptId),
      decision: 'SHIP',
      proofEvidenceDigest: sha256(`${receiptId}-proof`),
      validatedByOperatorId: 'operator',
    },
  };
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture() {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), 'postbox-atomic-reload-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'shared.json');
  const replayKeyFile = join(directory, 'replay.key');
  const privateKeyFile = join(directory, 'github.pem');
  writeFileSync(replayKeyFile, Buffer.alloc(32, 0x37), { mode: 0o600 });
  writeFileSync(privateKeyFile, githubKey, { mode: 0o600 });
  const base = {
    collaborationId,
    keyId: 'replay-key',
    replayKeyFile,
    credentials: [credential('first'), credential('removed')],
    acceptedDesigns: [design('first-design'), design('removed-design')],
    approvedProfileManifests: [manifest],
    verifierKeys: [verifierKey],
    github: {
      baseUrl: 'https://github.example.test',
      appId: '1',
      appSlug: 'reload-test',
      privateKeyFile,
    },
  };
  let version = 0;
  function write(body: unknown, timestamp = 1_800_000_000 + ++version) {
    const contents = typeof body === 'string' ? body : JSON.stringify(body);
    // Keep size and inode fixed so retry tests can repair a rejected file without changing its stamp.
    expect(contents.length).toBeLessThan(16_384);
    writeFileSync(path, contents.padEnd(16_384, ' '), { mode: 0o600 });
    utimesSync(path, timestamp, timestamp);
    return timestamp;
  }
  write(base);
  const shared = loadSharedFile(path);
  const backing = registryBacking(shared);
  const start = () => cleanup.push(watchSharedConfiguration(shared, path, backing));
  return { path, base, write, shared, backing, start };
}

describe('pool coordinator atomic registry reload', () => {
  it('replaces both arrays while preserving earlier arrays and entry snapshots across reloads', () => {
    const f = fixture();
    f.start();
    const originalCredentials = f.shared.credentials;
    const originalDesigns = f.shared.acceptedDesigns!;
    const originalSnapshot = structuredClone([originalCredentials, originalDesigns]);
    const { verificationGrant: removedGrant, ...updatedCredential } = credential('first');
    expect(removedGrant).toBeDefined();
    updatedCredential.maxConcurrent = 7;
    updatedCredential.scopeIds = ['narrowed-scope'];
    const updatedDesign = { ...design('first-design'), registryRevision: 2, enabled: false };

    f.write({
      ...f.base,
      // Existing entries retain their positions even if the file puts new entries first.
      credentials: [credential('added'), updatedCredential],
      acceptedDesigns: [design('added-design'), updatedDesign],
    });
    vi.advanceTimersByTime(2_000);

    expect(f.shared.credentials).not.toBe(originalCredentials);
    expect(f.shared.acceptedDesigns).not.toBe(originalDesigns);
    expect([originalCredentials, originalDesigns]).toEqual(originalSnapshot);
    expect(f.shared.credentials).toEqual([updatedCredential, credential('added')]);
    expect(f.shared.acceptedDesigns).toEqual([updatedDesign, design('added-design')]);
    expect(f.shared.credentials[0]).not.toBe(originalCredentials[0]);
    expect(f.shared.acceptedDesigns![0]).not.toBe(originalDesigns[0]);
    expect(f.shared.credentials[0]).not.toHaveProperty('verificationGrant');
    expect([...f.backing.credentials]).toEqual(['added', 'first']);
    expect([...f.backing.designs]).toEqual(['added-design', 'first-design']);

    const firstCredentials = f.shared.credentials;
    const firstDesigns = f.shared.acceptedDesigns!;
    const firstSnapshot = structuredClone([firstCredentials, firstDesigns]);
    f.write({
      ...f.base,
      credentials: [credential('added')],
      acceptedDesigns: [design('added-design')],
    });
    vi.advanceTimersByTime(2_000);
    expect(f.shared.credentials).not.toBe(firstCredentials);
    expect(f.shared.acceptedDesigns).not.toBe(firstDesigns);
    expect(f.shared.credentials).toEqual([credential('added')]);
    expect(f.shared.acceptedDesigns).toEqual([design('added-design')]);
    expect([originalCredentials, originalDesigns]).toEqual(originalSnapshot);
    expect([firstCredentials, firstDesigns]).toEqual(firstSnapshot);

    const settledCredentials = f.shared.credentials;
    const settledDesigns = f.shared.acceptedDesigns;
    vi.advanceTimersByTime(2_000);
    expect(f.shared.credentials).toBe(settledCredentials);
    expect(f.shared.acceptedDesigns).toBe(settledDesigns);
  });

  it('retains a SQLite-hydrated runner and runtime designs through file changes and removals', () => {
    const f = fixture();
    const database = new Database(':memory:');
    const store = new SqliteStore(':memory:', () => database);
    cleanup.push(() => store.close());
    initializePoolInviteSchema(database);
    const enrolledCredential = credential('enrolled-runner');
    database
      .prepare(
        'INSERT INTO pool_runner_credential (tenant_id, credential_id, expires_at, payload) VALUES (?, ?, ?, ?)',
      )
      .run(
        `shared:${collaborationId}`,
        enrolledCredential.id,
        enrolledCredential.expiresAt,
        JSON.stringify(enrolledCredential),
      );
    new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example.test',
      binaryBaseUrl: 'https://artifacts.example.test/releases',
      database,
      store,
      shared: f.shared,
      verifyGitHubIdentity: async () => null,
    });
    const runtimeCredential = f.shared.credentials.find(({ id }) => id === enrolledCredential.id)!;
    expect(runtimeCredential).toEqual(enrolledCredential);
    const runtimeDesign = design('runtime-design');
    f.shared.acceptedDesigns!.push(runtimeDesign);
    f.start();
    const initialCredentials = f.shared.credentials;
    const initialDesigns = f.shared.acceptedDesigns!;
    const snapshot = structuredClone([initialCredentials, initialDesigns]);

    for (const fileRegistry of [
      {
        credentials: [{ ...credential('first'), maxConcurrent: 9 }],
        acceptedDesigns: [{ ...design('first-design'), registryRevision: 2 }],
      },
      {
        credentials: [credential('replacement')],
        acceptedDesigns: [design('replacement-design')],
      },
    ]) {
      f.write({ ...f.base, ...fileRegistry });
      vi.advanceTimersByTime(2_000);
      expect(f.shared.credentials.find(({ id }) => id === runtimeCredential.id)).toBe(
        runtimeCredential,
      );
      expect(
        f.shared.acceptedDesigns!.find(({ receiptId }) => receiptId === runtimeDesign.receiptId),
      ).toBe(runtimeDesign);
      expect([...f.backing.credentials]).toEqual(fileRegistry.credentials.map(({ id }) => id));
      expect([...f.backing.designs]).toEqual(
        fileRegistry.acceptedDesigns.map(({ receiptId }) => receiptId),
      );
      expect([initialCredentials, initialDesigns]).toEqual(snapshot);
    }
    expect(f.shared.credentials.map(({ id }) => id)).toEqual(['enrolled-runner', 'replacement']);
    expect(f.shared.acceptedDesigns!.map(({ receiptId }) => receiptId)).toEqual([
      'runtime-design',
      'replacement-design',
    ]);

    const beforeRemovalCredentials = f.shared.credentials;
    const beforeRemovalDesigns = f.shared.acceptedDesigns;
    const beforeRemovalSnapshot = structuredClone([beforeRemovalCredentials, beforeRemovalDesigns]);
    rmSync(f.path);
    vi.advanceTimersByTime(2_000);
    expect(f.shared.credentials).toBe(beforeRemovalCredentials);
    expect(f.shared.acceptedDesigns).toBe(beforeRemovalDesigns);
    f.write(f.base);
    vi.advanceTimersByTime(2_000);
    expect(f.shared.credentials).toEqual([runtimeCredential, ...f.base.credentials]);
    expect(f.shared.acceptedDesigns).toEqual([runtimeDesign, ...f.base.acceptedDesigns]);
    expect(f.shared.credentials[0]).toBe(runtimeCredential);
    expect(f.shared.acceptedDesigns![0]).toBe(runtimeDesign);
    expect([beforeRemovalCredentials, beforeRemovalDesigns]).toEqual(beforeRemovalSnapshot);
  });

  it.each([
    'malformed JSON',
    'invalid schema',
    'tenant mismatch',
    'changed manifests',
    'changed verifier keys',
  ])('rejects %s without changing registry references, contents, or reload bookkeeping', (kind) => {
    const f = fixture();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    f.start();
    const originalCredentials = f.shared.credentials;
    const originalDesigns = f.shared.acceptedDesigns!;
    const originalCredentialBacking = f.backing.credentials;
    const originalDesignBacking = f.backing.designs;
    const snapshot = structuredClone([originalCredentials, originalDesigns]);
    const replacement = {
      ...f.base,
      credentials: [credential('replacement')],
      acceptedDesigns: [design('replacement-design')],
    };
    let rejected: unknown;
    switch (kind) {
      case 'malformed JSON':
        rejected = JSON.stringify(replacement).slice(0, -1);
        break;
      case 'invalid schema':
        rejected = { ...replacement, acceptedDesigns: [{ ...design('invalid'), enabled: 'yes' }] };
        break;
      case 'tenant mismatch':
        rejected = { ...replacement, collaborationId: 'another-collaboration' };
        break;
      case 'changed manifests':
        rejected = { ...replacement, approvedProfileManifests: [] };
        break;
      case 'changed verifier keys':
        rejected = {
          ...replacement,
          verifierKeys: [{ ...verifierKey, revokedAt: '2026-01-01T00:00:00.000Z' }],
        };
        break;
    }
    const timestamp = f.write(rejected);
    const rejectedStat = lstatSync(f.path);
    for (let attempt = 1; attempt <= 2; attempt++) {
      vi.advanceTimersByTime(2_000);
      expect(f.shared.credentials).toBe(originalCredentials);
      expect(f.shared.acceptedDesigns).toBe(originalDesigns);
      expect([originalCredentials, originalDesigns]).toEqual(snapshot);
      expect(f.backing.credentials).toBe(originalCredentialBacking);
      expect(f.backing.designs).toBe(originalDesignBacking);
      expect([...f.backing.credentials]).toEqual(['first', 'removed']);
      expect([...f.backing.designs]).toEqual(['first-design', 'removed-design']);
      expect(f.shared.approvedProfileManifests).toEqual([manifest]);
      expect(f.shared.verifierKeys).toEqual([verifierKey]);
      expect(warn).toHaveBeenCalledTimes(attempt);
      expect(warn).toHaveBeenNthCalledWith(
        attempt,
        { path: f.path },
        expect.stringContaining(
          kind === 'tenant mismatch'
            ? 'different collaboration'
            : kind.startsWith('changed')
              ? 'verification trust configuration changed'
              : 'failed validation',
        ),
      );
      expect(info).not.toHaveBeenCalled();
    }

    // Repair without changing any stamp component: rejection must not mark the file as applied.
    f.write(replacement, timestamp);
    const repairedStat = lstatSync(f.path);
    expect([repairedStat.ino, repairedStat.size, repairedStat.mtimeMs]).toEqual([
      rejectedStat.ino,
      rejectedStat.size,
      rejectedStat.mtimeMs,
    ]);
    vi.advanceTimersByTime(2_000);
    expect(f.shared.credentials).not.toBe(originalCredentials);
    expect(f.shared.acceptedDesigns).not.toBe(originalDesigns);
    expect(f.shared.credentials).toEqual(replacement.credentials);
    expect(f.shared.acceptedDesigns).toEqual(replacement.acceptedDesigns);
    expect([originalCredentials, originalDesigns]).toEqual(snapshot);
    expect([...f.backing.credentials]).toEqual(['replacement']);
    expect([...f.backing.designs]).toEqual(['replacement-design']);
    expect(info).toHaveBeenCalledOnce();
  });
});
