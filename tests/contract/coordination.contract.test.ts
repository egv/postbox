import { describe, it, expect, afterEach } from 'vitest';
import { makeParityHarness, callTool, callToolExpectError, type ParityHarness } from './harness';
import { DEFAULT_TENANT } from '../../src/domain/types';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});

describe('US3 contract parity: presence + reservations over MCP', () => {
  it('heartbeat/list_presence and reserve/conflict behave identically', async () => {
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

    const aMcp = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: a });
    const bMcp = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: b });

    await callTool(aMcp, 'postbox_heartbeat', { currentActivity: 'planning' });
    const presence = await callTool<Array<{ actorId: string }>>(bMcp, 'postbox_list_presence', {});
    expect(presence.map((p) => p.actorId)).toContain(a);

    await callTool(aMcp, 'postbox_reserve', { path: 'src/x.ts' });
    const conflict = await callToolExpectError(bMcp, 'postbox_reserve', { path: 'src/x.ts' });
    expect(conflict.code).toBe('RESERVATION_CONFLICT');
  });
});
