import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { loadSharedFile } from '../../src/config/shared-file';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedCredential,
  SharedRepositoryIdentity,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'shared:live-activation';
const operatorBearer = 'live-operator';
const automationBearer = 'live-automation';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const identity = { installationId: '10', repositoryId: '21', owner: 'owner', repository: 'new' };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function fixture(kind: 'memory' | 'sqlite') {
  vi.useFakeTimers();
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'factory-live-activation-'));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, 'coordinator.json');
  const databasePath = join(root, 'state.db');
  const replayKeyFile = join(root, 'replay.key');
  const privateKeyFile = join(root, 'github.pem');
  const automationCredentialFile = join(root, 'automation.token');
  writeFileSync(replayKeyFile, Buffer.alloc(32, 7), { mode: 0o600 });
  writeFileSync(privateKeyFile, privateKey, { mode: 0o600 });
  writeFileSync(automationCredentialFile, automationBearer, { mode: 0o600 });
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: hash(operatorBearer),
    userId: 'operator-user',
    poolId: null,
    scopeIds: ['seed'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const originalCredentials = [
    operator,
    {
      ...operator,
      id: 'automation',
      userId: 'automation-user',
      tokenHash: hash(automationBearer),
      permissions: ['watch', 'reconcile'],
    },
  ];
  const originalDesigns = [
    {
      receiptId: 'design',
      registryRevision: 1,
      enabled: true,
      authorizedScopeIds: ['seed'],
      receipt: {
        id: 'design',
        runId: 'design-run',
        taskId: 'design-task',
        attempt: 0,
        authorMemberId: 'author',
        reviewerMemberId: 'reviewer',
        reviewerUserId: 'reviewer-user',
        manifestDigest: 'a'.repeat(64),
        proofEvidenceDigest: 'b'.repeat(64),
        decision: 'SHIP',
        validatedByOperatorId: 'operator-user',
      },
    },
  ];
  writeFileSync(
    path,
    JSON.stringify({
      collaborationId: 'live-activation',
      keyId: 'key',
      replayKeyFile,
      automationCredentialFile,
      credentials: originalCredentials,
      acceptedDesigns: originalDesigns,
      github: {
        baseUrl: 'https://github.example.test',
        appId: '1',
        appSlug: 'activation',
        privateKeyFile,
      },
    }),
    { mode: 0o600 },
  );
  const originalBytes = readFileSync(path);
  const clock = new FakeClock();
  const parent = {
    id: '30',
    number: 1,
    title: 'Implement live activation',
    body: 'Acceptance: activate the repository.',
    state: 'open' as const,
    labels: ['ready'],
    pullRequest: false,
    appCreator: false,
  };
  let database = kind === 'sqlite' ? new Database(databasePath) : undefined;
  let store = database ? new SqliteStore(databasePath, () => database!) : new MemoryStore();
  const seed: SharedScopeRecord = {
    ...identity,
    repositoryId: '20',
    repository: 'existing',
    tenantId,
    scopeId: 'seed',
    integrationId: 'integration',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: clock.now().toISOString(),
    updatedAt: clock.now().toISOString(),
  };
  store.putSharedScope(seed);
  const scan = vi.fn(async (scope: SharedRepositoryIdentity) => ({
    issues:
      scope.repositoryId === '21'
        ? [
            parent,
            { ...parent, id: '31', number: 2, state: 'closed' },
            { ...parent, id: '32', number: 3, labels: [] },
            { ...parent, id: '33', number: 4, pullRequest: true },
          ]
        : [],
  }));
  function open() {
    const shared = loadSharedFile(path);
    const github = shared.github!;
    vi.spyOn(github, 'resolveRepository').mockResolvedValue(identity);
    vi.spyOn(github, 'verifyRepository').mockImplementation(async (value) => value);
    shared.verifyRepository = github.verifyRepository.bind(github);
    vi.spyOn(github, 'scanEligibleIssues').mockImplementation(scan);
    vi.spyOn(github, 'getIssue').mockResolvedValue(parent);
    vi.spyOn(github, 'relation').mockResolvedValue([]);
    vi.spyOn(github, 'comments').mockResolvedValue([]);
    vi.spyOn(github, 'writeComment').mockImplementation(async (_scope, _number, body) => ({
      id: '40',
      body,
      appCreator: true,
    }));
    const services = buildServices(
      loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared),
      store,
      clock,
    );
    const factory = new FactoryOperatorService(services);
    const pool = new PoolInvitesService({
      store,
      database,
      clock,
      shared,
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/releases',
      verifyGitHubIdentity: async () => ({ githubUserId: '99', githubLogin: 'contributor' }),
    });
    return { shared, services, factory, pool };
  }
  let runtime = open();
  cleanup.push(async () => {
    await runtime.services.shared!.webhooks.stop();
    store.close();
  });
  runtime.services.shared!.webhooks.start();
  await vi.advanceTimersByTimeAsync(0);
  clock.advanceMs(1000);
  scan.mockClear();
  const onboard = (enabled = true) =>
    runtime.factory.execute(
      'factory_repository_onboard',
      operatorBearer,
      {
        repoScope: 'owner/new',
        expectedRevision: 0,
        requestId: 'onboard',
        settings: { enabled },
      },
      'onboard',
    );
  const settings = (enabled: boolean, expectedRevision: number) =>
    runtime.factory.execute(
      'factory_scope_settings_update',
      operatorBearer,
      {
        scopeId: 'owner/new',
        expectedRevision,
        requestId: `settings-${expectedRevision}`,
        settings: { enabled },
      },
      'settings',
    );
  const assertUnchanged = () => {
    expect(readFileSync(path)).toEqual(originalBytes);
    expect(runtime.shared.credentials.slice(0, 2)).toEqual(originalCredentials);
    expect(runtime.shared.acceptedDesigns).toEqual(originalDesigns);
  };
  const joinRunner = async () => {
    const run = store.listSharedRuns(tenantId).find((value) => value.scopeId === 'owner/new')!;
    expect(run).toMatchObject({ parentIssueId: '30', planningState: 'queued' });
    const created = runtime.pool.create(operatorBearer, {
      repoScope: 'owner/new',
      allowedRoles: ['pm', 'dev'],
    });
    const joined = await runtime.pool.join({
      inviteCode: created.inviteCode,
      githubToken: 'github-identity',
      hostId: 'host',
      hostLabel: 'Runner',
      providers: ['codex'],
      maxSlots: 1,
      ramAvailableMb: 4096,
    });
    expect(joined.scopeId).toBe('owner/new');
    const session = (await runtime.services.shared!.execute('host_register', joined.runnerToken, {
      contractVersion: '1.0',
      correlationId: 'register',
      requestId: 'register',
      scopeId: joined.scopeId,
      hostId: 'host',
      agentId: 'agent',
      bootId: 'boot',
      roles: joined.config.roles,
      capabilities: joined.config.capabilities,
      workspaceIds: joined.workspaces.map(({ id }) => id),
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'codex',
    })) as { sessionId: string; generation: number };
    expect(
      runtime.pool.planningAuthority(joined.runnerToken, {
        scopeId: joined.scopeId,
        runId: run.runId,
        sessionId: session.sessionId,
        generation: session.generation,
      }),
    ).toMatchObject({ scopeId: 'owner/new', acceptedDesignReceiptId: 'design' });
    assertUnchanged();
  };
  return {
    clock,
    scan,
    onboard,
    settings,
    assertUnchanged,
    joinRunner,
    get store() {
      return store;
    },
    get runtime() {
      return runtime;
    },
    async reopen() {
      await runtime.services.shared!.webhooks.stop();
      store.close();
      database = new Database(databasePath);
      store = new SqliteStore(databasePath, () => database!);
      runtime = open();
      runtime.services.shared!.webhooks.start();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

describe.each(['memory', 'sqlite'] as const)('%s live factory activation', (kind) => {
  it('onboards and discovers eligible work before the next poll with original configuration bytes', async () => {
    const h = await fixture(kind);
    await h.onboard();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.listSharedRuns(tenantId)).toHaveLength(1);
    await h.joinRunner();
  });
});

describe.each(['memory', 'sqlite'] as const)('%s deferred factory activation', (kind) => {
  it('keeps disabled scopes idle and activates re-enabled scopes before the next poll', async () => {
    const h = await fixture(kind);
    await h.onboard(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.store.listSharedRuns(tenantId)).toEqual([]);
    expect(() =>
      h.runtime.pool.create(operatorBearer, { repoScope: 'owner/new', allowedRoles: ['dev'] }),
    ).toThrow();
    await h.settings(true, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.store.listSharedRuns(tenantId)).toHaveLength(1);
    await h.joinRunner();
  });

  it('retains onboarding during an existing GitHub backoff without shortening its deadline', async () => {
    const h = await fixture(kind);
    const retryAt = new Date(h.clock.now().getTime() + 5000).toISOString();
    h.store.putSharedReconcileLease({
      ...h.store.getSharedReconcileLease(tenantId, 'integration')!,
      nextAttemptAt: retryAt,
      lastError: 'RATE_LIMITED',
      retries: 4,
    });
    await h.onboard();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.store.getSharedReconcileLease(tenantId, 'integration')).toMatchObject({
      nextAttemptAt: retryAt,
      retries: 4,
    });
    h.clock.advanceMs(4999);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.scan).not.toHaveBeenCalled();
    h.clock.advanceMs(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.store.listSharedRuns(tenantId)).toHaveLength(1);
    await h.joinRunner();
  });

  it('schedules no reconciliation when onboarding rolls back', async () => {
    const h = await fixture(kind);
    const persist = vi.spyOn(h.store, 'putSharedRequest').mockImplementationOnce(() => {
      throw new Error('injected replay failure');
    });
    await expect(h.onboard()).rejects.toThrow('injected replay failure');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
    persist.mockRestore();
    h.assertUnchanged();
  });
});

it('reopens the database during backoff and activates durable onboarding from unchanged configuration', async () => {
  const h = await fixture('sqlite');
  const retryAt = new Date(h.clock.now().getTime() + 5000).toISOString();
  h.store.putSharedReconcileLease({
    ...h.store.getSharedReconcileLease(tenantId, 'integration')!,
    nextAttemptAt: retryAt,
    lastError: 'RATE_LIMITED',
    retries: 4,
  });
  await h.onboard();
  await vi.advanceTimersByTimeAsync(0);
  await h.reopen();
  expect(h.scan).not.toHaveBeenCalled();
  expect(h.store.getSharedReconcileLease(tenantId, 'integration')!.nextAttemptAt).toBe(retryAt);
  h.clock.advanceMs(5000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.store.listSharedRuns(tenantId)).toHaveLength(1);
  await h.joinRunner();
});

describe.each(['memory', 'sqlite'] as const)('%s bounded activation without polling', (kind) => {
  it('retains the post-commit request until prior backoff expires and then stops scheduling', async () => {
    const h = await fixture(kind);
    await h.runtime.services.shared!.webhooks.stop();
    const retryAt = new Date(h.clock.now().getTime() + 5000).toISOString();
    h.store.putSharedReconcileLease({
      ...h.store.getSharedReconcileLease(tenantId, 'integration')!,
      nextAttemptAt: retryAt,
      lastError: 'RATE_LIMITED',
      retries: 4,
    });
    await h.onboard();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.scan).not.toHaveBeenCalled();
    expect(h.store.getSharedReconcileLease(tenantId, 'integration')!.nextAttemptAt).toBe(retryAt);
    h.clock.advanceMs(4999);
    await vi.advanceTimersByTimeAsync(4999);
    expect(h.scan).not.toHaveBeenCalled();
    h.clock.advanceMs(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.store.listSharedRuns(tenantId)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await h.joinRunner();
  });
});
