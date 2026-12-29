import { afterEach, describe, expect, it } from 'vitest';
import type { SharedScopeAuthorizationRecord } from '../../src/domain/shared';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { envelope, tenant, tokens } from '../helpers/shared-026';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';

let harness: CoordinationHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function fixture(adapter: 'memory' | 'sqlite' = 'memory') {
  const h = await coordinationHarness(adapter, true, { inProcess: true });
  harness = h;
  const pool = new PoolInvitesService({
    coordinatorUrl: 'http://127.0.0.1:4100',
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => null,
    shared: h.shared,
    store: h.store,
    clock: h.clock,
  });
  const grant: SharedScopeAuthorizationRecord = {
    tenantId: tenant,
    scopeId: 'scope',
    installationId: '10',
    repositoryId: '20',
    operatorUserId: 'user-operator',
    automationCredentialId: 'automation',
    acceptedDesignReceiptId: 'design',
    requestId: 'onboarding',
    correlationId: 'onboarding',
    createdAt: h.clock.now().toISOString(),
    updatedAt: h.clock.now().toISOString(),
  };
  const input = h.claimInput('a', (await h.inbox('a', 'planner'))[0]!, 'planning');
  const authority = () =>
    pool.planningAuthority(tokens.contributor, {
      ...envelope('authority'),
      scopeId: 'scope',
      runId: h.runId,
      sessionId: h.a.sessionId,
      generation: h.a.generation,
    });
  const claim = () => h.request('claim', input, tokens.contributor);
  const charter = (assignment: Assignment) =>
    pool.runCharter(tokens.contributor, {
      ...envelope('charter'),
      scopeId: 'scope',
      runId: h.runId,
      sessionId: assignment.sessionId,
      generation: assignment.generation,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      planningAttempt: assignment.planningAttempt,
    });
  return { h, grant, authority, claim, charter };
}

describe.each(['memory', 'sqlite'] as const)('%s design scope authority', (adapter) => {
  it('uses the exact stored design grant for planning claims and pool assignment redemption', async () => {
    const f = await fixture(adapter);
    f.h.acceptedDesigns[0]!.authorizedScopeIds = ['static-existing-scope'];
    f.h.store.putSharedScopeAuthorization(f.grant);
    expect(f.authority().acceptedDesignReceiptId).toBe('design');
    const claimed = await f.claim();
    expect(claimed.status).toBe(200);
    expect(claimed.body.designAuthorization).toMatchObject({
      receiptId: 'design',
      manifestDigest: f.h.acceptedDesigns[0]!.receipt.manifestDigest,
      registryRevision: 1,
      scopeId: 'scope',
      runId: f.h.runId,
    });
    expect(f.charter(claimed.body as unknown as Assignment)).toEqual({
      runId: f.h.runId,
      charter: null,
    });
  });

  it('retains static design scope authority without any durable grant', async () => {
    const f = await fixture(adapter);
    expect(f.authority().acceptedDesignReceiptId).toBe('design');
    const claimed = await f.claim();
    expect(claimed.status).toBe(200);
    expect(f.charter(claimed.body as unknown as Assignment).runId).toBe(f.h.runId);
    f.h.store.putSharedScopeAuthorization({ ...f.grant, acceptedDesignReceiptId: 'other' });
    expect(f.authority().acceptedDesignReceiptId).toBe('design');
    expect(f.charter(claimed.body as unknown as Assignment).runId).toBe(f.h.runId);
  });
});

it('rechecks the durable design binding before replay and pool assignment redemption', async () => {
  const f = await fixture();
  f.h.acceptedDesigns[0]!.authorizedScopeIds = ['static-existing-scope'];
  f.h.store.putSharedScopeAuthorization(f.grant);
  const claimed = await f.claim();
  expect(claimed.status).toBe(200);
  f.h.store.putSharedScopeAuthorization({ ...f.grant, acceptedDesignReceiptId: 'other' });
  expect(f.authority().acceptedDesignReceiptId).toBeNull();
  expect((await f.claim()).body.code).toBe('DESIGN_NOT_ACCEPTED');
  expect(() => f.charter(claimed.body as unknown as Assignment)).toThrow(
    'current independent design authorization required',
  );
});

it.each([
  { tenantId: 'shared:other' },
  { scopeId: 'other' },
  { installationId: '11' },
  { repositoryId: '21' },
  { installationId: '010' },
  { repositoryId: '020' },
  { acceptedDesignReceiptId: 'other-design' },
])('rejects a durable design grant with a different exact binding: %j', async (binding) => {
  const f = await fixture();
  f.h.acceptedDesigns[0]!.authorizedScopeIds = ['static-existing-scope'];
  f.h.store.putSharedScopeAuthorization({ ...f.grant, ...binding });
  expect(f.authority().acceptedDesignReceiptId).toBeNull();
  expect((await f.claim()).body.code).toBe('DESIGN_NOT_ACCEPTED');
});

const invalidDesigns: Array<[string, (h: CoordinationHarness) => void]> = [
  ['removed entry', (h) => h.acceptedDesigns.splice(0)],
  ['disabled entry', (h) => (h.acceptedDesigns[0]!.enabled = false)],
  ['malformed digest', (h) => (h.acceptedDesigns[0]!.receipt.manifestDigest = 'invalid')],
  ['malformed scope list', (h) => (h.acceptedDesigns[0]!.authorizedScopeIds = [])],
  ['receipt mismatch', (h) => (h.acceptedDesigns[0]!.receipt.id = 'other')],
  ['unaccepted decision', (h) => (h.acceptedDesigns[0]!.receipt.decision = 'NEEDS_WORK')],
  [
    'non-independent review',
    (h) => {
      h.acceptedDesigns[0]!.receipt.reviewerMemberId = h.acceptedDesigns[0]!.receipt.authorMemberId;
    },
  ],
  [
    'missing operator validation',
    (h) => (h.acceptedDesigns[0]!.receipt.validatedByOperatorId = ''),
  ],
  ['negative revision', (h) => (h.acceptedDesigns[0]!.registryRevision = -1)],
  ['fractional revision', (h) => (h.acceptedDesigns[0]!.registryRevision = 1.5)],
  [
    'unsafe revision',
    (h) => (h.acceptedDesigns[0]!.registryRevision = Number.MAX_SAFE_INTEGER + 1),
  ],
  [
    'different selected receipt',
    (h) => {
      const scope = h.store.getSharedScope(tenant, 'scope')!;
      h.store.putSharedScope({ ...scope, acceptedDesignReceiptId: 'other' });
    },
  ],
];

it.each(invalidDesigns)(
  'durable scope authority does not override %s',
  async (_name, invalidate) => {
    const f = await fixture();
    f.h.acceptedDesigns[0]!.authorizedScopeIds = ['static-existing-scope'];
    f.h.store.putSharedScopeAuthorization(f.grant);
    const claimed = await f.claim();
    expect(claimed.status).toBe(200);
    invalidate(f.h);
    expect(f.authority().acceptedDesignReceiptId).toBeNull();
    expect((await f.claim()).body.code).toBe('DESIGN_NOT_ACCEPTED');
    expect(() => f.charter(claimed.body as unknown as Assignment)).toThrow(
      'current independent design authorization required',
    );
  },
);

it.each(['registryRevision', 'manifestDigest'] as const)(
  'revalidates the pinned %s before pool assignment redemption',
  async (field) => {
    const f = await fixture();
    f.h.acceptedDesigns[0]!.authorizedScopeIds = ['static-existing-scope'];
    f.h.store.putSharedScopeAuthorization(f.grant);
    const claimed = await f.claim();
    expect(claimed.status).toBe(200);
    if (field === 'registryRevision') f.h.acceptedDesigns[0]!.registryRevision++;
    else f.h.acceptedDesigns[0]!.receipt.manifestDigest = 'a'.repeat(64);
    expect(f.authority().acceptedDesignReceiptId).toBe('design');
    expect(() => f.charter(claimed.body as unknown as Assignment)).toThrow(
      'design authorization changed',
    );
  },
);
