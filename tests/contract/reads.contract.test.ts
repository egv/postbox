import { describe, it, expect, afterEach } from 'vitest';
import { makeParityHarness, callTool, type ParityHarness } from './harness';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };

describe('002 contract parity: additive read endpoints (HTTP == MCP)', () => {
  it('lists crew runs over HTTP and MCP identically', async () => {
    h = await makeParityHarness();
    await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    });

    const http = await h.app.inject({
      method: 'GET',
      url: '/v1/crew/runs',
      headers: { 'x-postbox-actor': 'operator' },
    });
    const httpRuns = http.json() as Array<{ id: string; state: string; counts: unknown }>;
    expect(httpRuns).toHaveLength(1);
    expect(httpRuns[0]!.state).toBe('planning');

    const opMcp = await h.mcpFor(op);
    const mcpRuns = await callTool<Array<{ id: string; state: string }>>(
      opMcp,
      'postbox_crew_list',
      {},
    );
    expect(mcpRuns.map((r) => r.id)).toEqual(httpRuns.map((r) => r.id));
  });

  it('lists actors over HTTP and MCP identically', async () => {
    h = await makeParityHarness();
    const aRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'A', kind: 'agent' },
    });
    const a = (aRes.json() as { id: string }).id;

    const http = await h.app.inject({ method: 'GET', url: '/v1/actors' });
    const httpActors = http.json() as Array<{ id: string; displayName: string }>;
    expect(httpActors.map((x) => x.id)).toContain(a);

    const opMcp = await h.mcpFor(op);
    const mcpActors = await callTool<Array<{ id: string }>>(opMcp, 'postbox_list_actors', {});
    expect(new Set(mcpActors.map((x) => x.id))).toEqual(new Set(httpActors.map((x) => x.id)));
  });

  it("reads a given actor's inbox over HTTP and MCP identically (newest-first)", async () => {
    h = await makeParityHarness();
    const aRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'A', kind: 'agent' },
    });
    const a = (aRes.json() as { id: string }).id;
    const bRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'B', kind: 'agent' },
    });
    const b = (bRes.json() as { id: string }).id;

    // A sends two messages to B.
    for (const n of [1, 2]) {
      await h.app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { 'x-postbox-actor': a },
        payload: { destKind: 'actor', dest: b, body: { n } },
      });
    }

    const http = await h.app.inject({
      method: 'GET',
      url: `/v1/actors/${b}/inbox`,
      headers: { 'x-postbox-actor': 'operator' },
    });
    const httpInbox = http.json() as Array<{ messageId: string; senderActorId: string }>;
    expect(httpInbox).toHaveLength(2);
    expect(httpInbox[0]!.senderActorId).toBe(a);

    const opMcp = await h.mcpFor(op);
    const mcpInbox = await callTool<Array<{ messageId: string }>>(opMcp, 'postbox_actor_inbox', {
      actorId: b,
    });
    expect(mcpInbox.map((x) => x.messageId)).toEqual(httpInbox.map((x) => x.messageId));

    // Unknown actor → NOT_FOUND over HTTP.
    const missing = await h.app.inject({
      method: 'GET',
      url: '/v1/actors/ghost/inbox',
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(missing.statusCode).toBe(404);
  });
});
