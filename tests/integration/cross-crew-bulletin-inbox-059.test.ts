import { expect, it } from 'vitest';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { sharedServiceAccess } from '../../src/services/shared-access';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, tenant, tokens } from '../helpers/shared-026';

it('discovers a durable bulletin-only turn through the Planner inbox', async () => {
  const h = await pactHarness();
  try {
    sharedServiceAccess(
      { credentialId: 'contributor', userId: 'contributor', poolId: 'pool-a', tenantId: tenant },
      'scope',
      'reconcile',
    )(() =>
      new CrossCrewBulletins(h.store, h.clock, h.bus, tenant).publish({
        scopeId: 'scope',
        sourceRunId: h.newer,
        milestoneId: 'plan:1',
        kind: 'peer_planned',
        summary: 'Shared API plan ready',
        paths: ['src/common/api.ts'],
      }),
    );
    const inbox = await h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: envelope('bulletin-inbox').correlationId,
      ...h.session,
      scopeId: 'scope',
      role: 'planner',
      waitMs: 0,
      limit: 100,
    });
    expect(inbox).toMatchObject({
      deliveries: expect.arrayContaining([
        expect.objectContaining({
          runId: h.older,
          kind: 'coordination_request',
          coordinationKind: 'bulletin',
        }),
      ]),
    });
  } finally {
    await h.close();
  }
});
