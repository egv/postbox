import { describe, it, expect, afterEach } from 'vitest';
import { makeParityHarness, callTool, callToolExpectError, type ParityHarness } from './harness';
import { DEFAULT_TENANT } from '../../src/domain/types';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});

interface Registered {
  id: string;
}
interface SendResult {
  messageId: string;
  deliveredTo: number;
}
interface Inbox {
  deliveries: Array<{ message: { id: string; senderActorId: string; body: unknown } }>;
}

describe('US2 contract parity: HTTP and MCP behave identically', () => {
  it('registers, sends (MCP), receives + acks (MCP), with HTTP parity', async () => {
    h = await makeParityHarness();

    // Register two actors over HTTP.
    const aRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'A', kind: 'agent' },
    });
    const a = (aRes.json() as Registered).id;
    const bRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'B', kind: 'agent' },
    });
    const b = (bRes.json() as Registered).id;

    const aMcp = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: a });
    const bMcp = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: b });

    // A sends via MCP.
    const sent = await callTool<SendResult>(aMcp, 'postbox_send', {
      destKind: 'actor',
      dest: b,
      body: { via: 'mcp' },
    });
    expect(sent.deliveredTo).toBe(1);

    // B receives via MCP.
    const viaMcp = await callTool<Inbox>(bMcp, 'postbox_receive', {});
    expect(viaMcp.deliveries).toHaveLength(1);
    expect(viaMcp.deliveries[0]!.message.senderActorId).toBe(a);
    expect(viaMcp.deliveries[0]!.message.body).toEqual({ via: 'mcp' });

    // B acks via MCP; a subsequent HTTP fetch is empty (shared state, parity).
    await callTool(bMcp, 'postbox_ack', { messageIds: [sent.messageId] });
    const httpInbox = await h.app.inject({
      method: 'GET',
      url: '/v1/inbox',
      headers: { 'x-postbox-actor': b },
    });
    expect((httpInbox.json() as Inbox).deliveries).toHaveLength(0);
  });

  it('surfaces UNKNOWN_RECIPIENT identically over MCP', async () => {
    h = await makeParityHarness();
    const aRes = await h.app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName: 'A', kind: 'agent' },
    });
    const a = (aRes.json() as Registered).id;
    const aMcp = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: a });

    const err = await callToolExpectError(aMcp, 'postbox_send', {
      destKind: 'actor',
      dest: 'ghost',
      body: {},
    });
    expect(err.code).toBe('UNKNOWN_RECIPIENT');

    // HTTP returns the same code.
    const httpErr = await h.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-postbox-actor': a },
      payload: { destKind: 'actor', dest: 'ghost', body: {} },
    });
    expect((httpErr.json() as { code: string }).code).toBe('UNKNOWN_RECIPIENT');
  });
});
