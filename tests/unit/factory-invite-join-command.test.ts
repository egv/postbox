import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config';
import type { PoolInviteCreated } from '../../src/contracts/runner-pool';
import { FakeClock } from '../../src/domain/clock';
import type { SharedConfiguration, SharedScopeRecord } from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MemoryStore } from '../../src/store/memory';

const bearer = 'invite-operator';
const inviteCode = 'a'.repeat(43);
const createdAt = '2026-01-01T00:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

function fixture(inviteUrl: string) {
  const store = new MemoryStore();
  stores.push(store);
  const scope: SharedScopeRecord = {
    tenantId: 'shared:invite-command',
    scopeId: 'scope',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: [],
    maxConcurrent: 1,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
  store.putSharedScope(scope);
  const shared: SharedConfiguration = {
    collaborationId: 'invite-command',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: createHash('sha256').update(bearer).digest('hex'),
        userId: 'owner',
        poolId: null,
        scopeIds: [scope.scopeId],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        permissions: ['operator'],
        roles: [],
        capabilities: [],
        workspaces: [],
        maxConcurrent: 1,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    verifyRepository: async (identity) => identity,
  };
  const created: PoolInviteCreated = {
    inviteCode,
    inviteUrl,
    installCommand: 'original installer command',
    invite: {
      inviteId: 'invite',
      tenantId: scope.tenantId,
      repoScope: 'owner/repo',
      allowedRoles: ['dev'],
      maxSlotsCeiling: 1,
      maxUses: 1,
      usedCount: 0,
      expiresAt: '2026-01-02T00:00:00.000Z',
      createdAt,
      createdByActorId: 'owner',
      revokedAt: null,
    },
  };
  const service = new FactoryOperatorService(
    buildServices(
      loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared),
      store,
      new FakeClock(new Date(createdAt)),
    ),
    {
      coordinatorUrl: 'https://informational.example',
      poolInvites: {
        create: () => created,
        list: () => [],
        revoke: () => {
          throw new Error('not used');
        },
      },
    },
  );
  return service;
}

describe('factory invite join command', () => {
  it('uses the invite authority origin and preserves its install command', async () => {
    const result = await fixture(`https://coordinator.example:8443/join/${inviteCode}`).execute(
      'factory_invite_create',
      bearer,
      { scopeId: 'scope', allowedRoles: ['dev'] },
      'correlation',
    );
    expect(result.joinCommand).toBe(
      `postbox join 'https://coordinator.example:8443' --invite '${inviteCode}'`,
    );
    expect(result.installCommand).toBe('original installer command');
  });

  it('quotes shell metacharacters and omits the invite URL path and query', async () => {
    const result = await fixture(
      `https://coordinator'quote.example/join/${inviteCode}?value=$(touch%20unwanted)`,
    ).execute(
      'factory_invite_create',
      bearer,
      { scopeId: 'scope', allowedRoles: ['dev'] },
      'correlation',
    );
    expect(result.joinCommand).toBe(
      `postbox join 'https://coordinator'"'"'quote.example' --invite '${inviteCode}'`,
    );
    expect(result.installCommand).toBe('original installer command');
  });
});
