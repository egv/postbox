import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { sharedDefinition } from '../../src/contracts/shared';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewArbiter } from '../../src/domain/cross-crew';
import type { SharedConfiguration, SharedScopeInput } from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { SharedService } from '../../src/services/shared';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const token = 'scope-test-operator';
const tenantId = 'shared:scope-test';
const identity = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
const workspace = { id: 'workspace', repositoryId: '20', isolation: 'isolated' as const };
const envelope = (requestId: string) => ({
  contractVersion: '1.0' as const,
  correlationId: 'scope-test',
  requestId,
});
const scopeInput = (overrides: Partial<SharedScopeInput> = {}): SharedScopeInput => ({
  ...envelope('create'),
  ...identity,
  scopeId: 'scope',
  expectedRevision: 0,
  integrationId: 'integration',
  eligibleLabel: 'crew',
  allowedPoolIds: ['pool'],
  plannerPoolIds: ['pool'],
  requiredChecks: ['test'],
  maxConcurrent: 2,
  enabled: true,
  acceptedDesignReceiptId: 'design',
  ...overrides,
});
const teamLead = (): CrossCrewArbiter => ({
  mode: 'team_lead',
  evaluatePlan: vi.fn<CrossCrewArbiter['evaluatePlan']>(() => ({ kind: 'allow' })),
  evaluateEvent: vi.fn<CrossCrewArbiter['evaluateEvent']>(() => ({ kind: 'allow' })),
});

function harness(store: Store, arbiters: readonly CrossCrewArbiter[] = []) {
  const clock = new FakeClock();
  const shared: SharedConfiguration = {
    collaborationId: 'scope-test',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: createHash('sha256').update(token).digest('hex'),
        userId: 'operator',
        poolId: 'pool',
        scopeIds: ['scope'],
        permissions: ['operator', 'audit', 'contribute'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['planner'],
        capabilities: [],
        workspaces: [workspace],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    verifyRepository: vi.fn(async () => identity),
  };
  const config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile: 'shared' as const,
    shared,
  };
  const services = buildServices(
    config,
    store,
    clock,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    arbiters,
  );
  return {
    services,
    shared: services.shared!,
    verifyRepository: shared.verifyRepository,
    put: (input: unknown = scopeInput()) => services.shared!.execute('scope_put', token, input),
    record: () => store.getSharedScope(tenantId, 'scope')!,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew scope configuration', (adapter) => {
  let store: Store;
  beforeEach(() => {
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  });
  afterEach(() => store.close());

  it('persists and returns effective defaults and selects the default hybrid arbiter', async () => {
    const h = harness(store);
    const response = await h.put();
    const defaults = { coordinationMode: 'hybrid', pactTimeoutSeconds: 600 };
    expect(response).toMatchObject(defaults);
    expect(Value.Check(sharedDefinition('ScopeView'), response)).toBe(true);
    expect(h.record()).toMatchObject(defaults);
    const resolved = h.shared.resolveCrossCrewCoordination(h.record());
    expect(resolved).toMatchObject(defaults);
    expect(resolved.arbiter).toBeInstanceOf(HybridPeerArbiter);
    expect(h.shared.resolveCrossCrewCoordination({})).toMatchObject(defaults);
  });

  it('also supplies the hybrid default when SharedService is constructed directly', () => {
    const { services } = harness(store);
    const shared = new SharedService(
      store,
      services.clock,
      services.config.shared!,
      services.actors,
      services.presence,
      services.bus,
      services.wakeup,
    );
    expect(shared.resolveCrossCrewCoordination({}).arbiter).toBeInstanceOf(HybridPeerArbiter);
  });

  it('persists explicit overrides and preserves them when an older client updates the scope', async () => {
    const h = harness(store, [teamLead()]);
    const settings = { coordinationMode: 'team_lead' as const, pactTimeoutSeconds: 90 };
    expect(await h.put(scopeInput(settings))).toMatchObject(settings);
    const createdAt = h.record().createdAt;
    expect(
      await h.put(scopeInput({ requestId: 'update', expectedRevision: 1, maxConcurrent: 1 })),
    ).toMatchObject({ ...settings, revision: 2, maxConcurrent: 1 });
    expect(h.record()).toMatchObject({ ...settings, createdAt, revision: 2 });
    expect(
      await h.put(
        scopeInput({
          requestId: 'reset',
          expectedRevision: 2,
          coordinationMode: 'hybrid',
          pactTimeoutSeconds: 600,
        }),
      ),
    ).toMatchObject({ coordinationMode: 'hybrid', pactTimeoutSeconds: 600, revision: 3 });
  });

  it.each([{ coordinationMode: 'hybrid' as const }, { pactTimeoutSeconds: 1 }])(
    'defaults omitted settings independently: %j',
    async (settings) => {
      const h = harness(store);
      expect(await h.put(scopeInput(settings))).toMatchObject({
        coordinationMode: 'hybrid',
        pactTimeoutSeconds: 600,
        ...settings,
      });
    },
  );

  it.each([
    { coordinationMode: 'unknown' },
    { coordinationMode: '' },
    { coordinationMode: null },
    { pactTimeoutSeconds: 0 },
    { pactTimeoutSeconds: -1 },
    { pactTimeoutSeconds: 0.5 },
    { pactTimeoutSeconds: '600' },
    { pactTimeoutSeconds: null },
    { pactTimeoutSeconds: Number.NaN },
    { pactTimeoutSeconds: Number.POSITIVE_INFINITY },
    { pactTimeoutSeconds: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects invalid settings before mutation: %j', async (settings) => {
    const h = harness(store);
    await h.put();
    const before = h.record();
    const putScope = vi.spyOn(store, 'putSharedScope');
    const putRequest = vi.spyOn(store, 'putSharedRequest');
    vi.mocked(h.verifyRepository).mockClear();
    await expect(
      h.put({ ...scopeInput({ requestId: 'invalid', expectedRevision: 1 }), ...settings }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(putScope).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
    expect(h.verifyRepository).not.toHaveBeenCalled();
    expect(h.record()).toEqual(before);
  });

  it('rejects unregistered team_lead on create and update before identity I/O or mutation', async () => {
    const h = harness(store);
    const putScope = vi.spyOn(store, 'putSharedScope');
    const putRequest = vi.spyOn(store, 'putSharedRequest');
    await expect(h.put(scopeInput({ coordinationMode: 'team_lead' }))).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    expect(putScope).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
    expect(h.verifyRepository).not.toHaveBeenCalled();
    await h.put();
    const before = h.record();
    putScope.mockClear();
    putRequest.mockClear();
    vi.mocked(h.verifyRepository).mockClear();
    await expect(
      h.put(
        scopeInput({
          requestId: 'unsupported',
          expectedRevision: 1,
          coordinationMode: 'team_lead',
        }),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(putScope).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
    expect(h.verifyRepository).not.toHaveBeenCalled();
    expect(h.record()).toEqual(before);
  });

  it('selects a registered team_lead adapter through the container without invoking policy', async () => {
    const arbiter = teamLead();
    const h = harness(store, [arbiter]);
    const settings = { coordinationMode: 'team_lead' as const, pactTimeoutSeconds: 75 };
    expect(await h.put(scopeInput(settings))).toMatchObject(settings);
    expect(h.shared.resolveCrossCrewCoordination(h.record())).toEqual({ ...settings, arbiter });
    expect(h.shared.resolveCrossCrewCoordination({}).arbiter).toBeInstanceOf(HybridPeerArbiter);
    expect(arbiter.evaluatePlan).not.toHaveBeenCalled();
    expect(arbiter.evaluateEvent).not.toHaveBeenCalled();
  });

  it('fails closed for existing team_lead configuration, including replays after adapter removal', async () => {
    const registered = harness(store, [teamLead()]);
    const input = scopeInput({ coordinationMode: 'team_lead' });
    await registered.put(input);
    const before = registered.record();
    const h = harness(store);
    const putScope = vi.spyOn(store, 'putSharedScope');
    const putRequest = vi.spyOn(store, 'putSharedRequest');
    const putGrant = vi.spyOn(store, 'putSharedGrant');
    expect(() => h.shared.resolveCrossCrewCoordination(h.record())).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
    );
    await expect(h.put(input)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      h.put(scopeInput({ requestId: 'legacy-update', expectedRevision: 1 })),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      h.shared.execute('grant_put', token, {
        ...envelope('grant'),
        scopeId: 'scope',
        poolId: 'pool',
        expectedRevision: 0,
        roles: ['planner'],
        capabilities: [],
        workspaces: [workspace],
        maxConcurrent: 1,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(putScope).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
    expect(putGrant).not.toHaveBeenCalled();
    expect(h.record()).toEqual(before);
  });

  it.each(['hybrid', 'team_lead'] as const)(
    'preserves %s settings through factory list, disable and upsert',
    async (coordinationMode) => {
      const h = harness(store, [teamLead()]);
      const factory = new FactoryOperatorService(h.services);
      const settings = { coordinationMode, pactTimeoutSeconds: 45 };
      await h.put(scopeInput(settings));
      const listed = await factory.execute('factory_scopes_list', token, {}, 'list');
      expect(listed.scopes[0]).toMatchObject(settings);
      const disabled = await factory.execute(
        'factory_scope_disable',
        token,
        {
          scopeId: 'scope',
          requestId: 'disable',
          expectedRevision: 1,
        },
        'disable',
      );
      expect(disabled).toMatchObject({ ...settings, enabled: false, revision: 2 });
      expect(h.record()).toMatchObject(settings);
      const fields: Record<string, unknown> = { ...disabled };
      for (const key of ['repoScope', 'revision', 'createdAt', 'updatedAt'])
        Reflect.deleteProperty(fields, key);
      const enabled = await factory.execute(
        'factory_scope_upsert',
        token,
        {
          ...fields,
          enabled: true,
          requestId: 'enable',
          expectedRevision: disabled.revision,
        },
        'enable',
      );
      expect(enabled).toMatchObject({ ...settings, enabled: true, revision: 3 });
      expect(h.record()).toMatchObject(settings);
    },
  );
});

it('retains effective defaults and overrides across a SQLite restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cross-crew-scope-059-'));
  const path = join(root, 'scope.db');
  let store = new SqliteStore(path);
  try {
    await harness(store).put();
    store.close();
    store = new SqliteStore(path);
    let h = harness(store, [teamLead()]);
    expect(h.record()).toMatchObject({ coordinationMode: 'hybrid', pactTimeoutSeconds: 600 });
    const settings = { coordinationMode: 'team_lead' as const, pactTimeoutSeconds: 120 };
    await h.put(scopeInput({ ...settings, expectedRevision: 1, requestId: 'update' }));
    store.close();
    store = new SqliteStore(path);
    h = harness(store, [teamLead()]);
    expect(h.record()).toMatchObject(settings);
    expect(h.shared.resolveCrossCrewCoordination(h.record()).arbiter.mode).toBe('team_lead');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
