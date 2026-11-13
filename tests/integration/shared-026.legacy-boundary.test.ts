import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sharedHarness,
  tenant,
  tokens,
  scopeInput,
  type SharedHarness,
} from '../helpers/shared-026';
let h: SharedHarness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s shared/legacy boundary', (kind) => {
  it('removes legacy HTTP/MCP paths from the shared-only listener and refuses credential substitution', async () => {
    h = await sharedHarness(kind);
    const remote = await fetch(h.baseUrl + '/v1/actors', {
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(remote.status).toBe(404);
    expect(await remote.json()).toMatchObject({
      code: 'NOT_FOUND',
      correlationId: expect.any(String),
    });
    const legacy = await fetch(h.legacyUrl + '/v1/actors');
    expect(legacy.status).toBe(200);
    const client = await h.mcp({
      tenantId: 'default',
      actorId: 'operator',
      sharedBearer: tokens.operator,
    });
    const attempt = await client.callTool({
      name: 'postbox_send',
      arguments: { destKind: 'actor', dest: 'remote', body: 'x' },
    });
    expect(attempt.isError).toBe(true);
    const provision = h.services.credentials.provision('ordinary', 'legitimate');
    expect((await h.request('scope_put', scopeInput(), provision.token)).status).toBe(401);
  });
  it('rejects direct reserved-tenant service/MCP calls before any private payload lookup or mutation', async () => {
    h = await sharedHarness(kind);
    const getActor = vi.spyOn(h.store, 'getActor');
    const listActors = vi.spyOn(h.store, 'listActors');
    const putPresence = vi.spyOn(h.store, 'upsertPresence');
    expect(() => h!.legacyServices.actors.list(tenant)).toThrow();
    expect(() =>
      h!.legacyServices.actors.register(tenant, { displayName: 'foreign', kind: 'agent' }),
    ).toThrow();
    expect(() => h!.legacyServices.credentials.provision(tenant, 'foreign')).toThrow();
    expect(() =>
      h!.legacyServices.presence.heartbeat({ tenantId: tenant, actorId: 'remote' }, 'spoof'),
    ).toThrow();
    const client = await h.mcp({ tenantId: tenant, actorId: 'remote' }, true);
    const reply = await client.callTool({ name: 'postbox_list_presence', arguments: {} });
    expect(reply.isError).toBe(true);
    expect(getActor).not.toHaveBeenCalled();
    expect(listActors).not.toHaveBeenCalled();
    expect(putPresence).not.toHaveBeenCalled();
  });
  it('blocks actual no-token default-tenant actor spoof before shared presence touch and excludes legacy sweepers', async () => {
    h = await sharedHarness(kind);
    const now = h.clock.now().toISOString();
    h.store.insertTenant({ id: tenant, name: 'private', createdAt: now });
    h.store.insertActor({
      id: 'remote-actor',
      tenantId: tenant,
      displayName: 'PRIVATE ACTOR',
      kind: 'agent',
      createdAt: now,
    });
    const presence = {
      actorId: 'remote-actor',
      tenantId: tenant,
      online: true,
      currentActivity: 'PRIVATE ACTIVITY',
      lastHeartbeatAt: now,
      updatedAt: now,
    };
    h.store.upsertPresence(presence);
    const mutate = vi.spyOn(h.store, 'upsertPresence');
    const response = await fetch(h.legacyUrl + '/v1/presence/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-postbox-actor': 'remote-actor' },
      body: JSON.stringify({ currentActivity: 'overwrite' }),
    });
    expect(response.status).toBe(403);
    expect(mutate).not.toHaveBeenCalled();
    expect(h.store.getPresence(tenant, 'remote-actor')).toEqual(presence);
    const client = await h.mcp({ tenantId: 'default', actorId: 'remote-actor' }, true);
    const mcp = await client.callTool({
      name: 'postbox_heartbeat',
      arguments: { currentActivity: 'overwrite' },
    });
    expect(mcp.isError).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
    h.clock.advanceMs(60 * 60 * 1000);
    h.legacyServices.reaper.sweep();
    expect(h.store.getPresence(tenant, 'remote-actor')).toEqual(presence);
    const publicView = await fetch(h.legacyUrl + '/v1/actors');
    expect(await publicView.text()).not.toContain('PRIVATE');
  });
});

describe.each(['memory', 'sqlite'] as const)('%s all legacy payload/effect paths', (kind) => {
  it('rejects shared run/message/reservation IDs and preserves shared deliveries/reservations during legacy maintenance', async () => {
    h = await sharedHarness(kind);
    const now = h.clock.now().toISOString();
    h.store.insertTenant({ id: tenant, name: 'PRIVATE TENANT', createdAt: now });
    h.store.insertActor({
      id: 'private-member',
      tenantId: tenant,
      displayName: 'PRIVATE ACTOR',
      kind: 'agent',
      createdAt: now,
    });
    h.store.insertCrewRun({
      id: 'private-run',
      tenantId: tenant,
      brief: 'PRIVATE BRIEF',
      workingContext: { repoPath: h.root, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    h.store.insertMessage({
      id: 'private-message',
      tenantId: tenant,
      correlationId: 'private-correlation',
      senderActorId: 'private-member',
      destKind: 'actor',
      dest: 'private-member',
      type: 'message',
      body: 'PRIVATE CONTENT',
      headers: null,
      idempotencyKey: null,
      replyDeadline: null,
      createdAt: now,
    });
    h.store.insertDelivery({
      id: 'private-delivery',
      tenantId: tenant,
      messageId: 'private-message',
      recipientActorId: 'private-member',
      state: 'pending',
      createdAt: now,
      ackedAt: null,
    });
    h.store.insertReservation({
      id: 'private-reservation',
      tenantId: tenant,
      path: 'PRIVATE ROOT',
      holderActorId: 'private-member',
      crewRunId: 'private-run',
      state: 'held',
      createdAt: now,
      releasedAt: null,
    });
    h.store.upsertPresence({
      tenantId: tenant,
      actorId: 'private-member',
      online: true,
      currentActivity: 'PRIVATE ACTIVITY',
      lastHeartbeatAt: now,
      updatedAt: now,
    });
    const getActor = vi.spyOn(h.store, 'getActor');
    const getRun = vi.spyOn(h.store, 'getCrewRun');
    const routes = [
      ['GET', '/v1/crew/runs/private-run', undefined],
      ['GET', '/v1/actors/private-member/inbox', undefined],
      ['POST', '/v1/messages', { destKind: 'actor', dest: 'private-member', body: 'spoof' }],
      ['DELETE', '/v1/reservations/private-reservation', undefined],
      ['POST', '/v1/reservations', { path: 'new', crewRunId: 'private-run' }],
    ] as const;
    for (const [method, path, body] of routes) {
      const response = await fetch(h.legacyUrl + path, {
        method,
        headers: {
          'x-postbox-actor': 'operator',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('PRIVATE');
    }
    expect(getActor).not.toHaveBeenCalled();
    expect(getRun).not.toHaveBeenCalled();
    const client = await h.mcp({ tenantId: 'default', actorId: 'operator' }, true);
    for (const [name, args] of [
      ['postbox_crew_status', { crewRunId: 'private-run' }],
      ['postbox_send', { destKind: 'actor', dest: 'private-member', body: 'spoof' }],
      ['postbox_reserve', { path: 'new', crewRunId: 'private-run' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
    }
    h.clock.advanceMs(8 * 24 * 60 * 60 * 1000);
    expect(h.legacyServices.reaper.sweep().deadActors).not.toContain('private-member');
    h.legacyServices.retention.sweep();
    expect(
      h.store.getDeliveryForMessageAndRecipient(tenant, 'private-message', 'private-member')?.state,
    ).toBe('pending');
    expect(h.store.getReservation(tenant, 'private-reservation')?.state).toBe('held');
    expect(h.store.getPresence(tenant, 'private-member')?.online).toBe(true);
  });
});
