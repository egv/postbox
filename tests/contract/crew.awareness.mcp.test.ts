import { afterEach, expect, it } from 'vitest';
import { callTool, makeParityHarness, type ParityHarness } from './harness';
import { DEFAULT_TENANT } from '../../src/domain/types';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});

it('exposes the awareness operations to MCP callers using the same service', async () => {
  h = await makeParityHarness();
  const op = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: 'operator' });
  const a = await callTool<{ id: string }>(op, 'postbox_crew_start', {
    brief: 'a',
    workingContext: { repoPath: '/tmp/mcp-awareness' },
    territory: ['src'],
  });
  const b = await callTool<{ id: string }>(op, 'postbox_crew_start', {
    brief: 'b',
    workingContext: { repoPath: '/tmp/mcp-awareness' },
  });
  const planner = h.services.store.listCrewMembers(b.id).find((m) => m.role === 'planner')!;
  const coordinator = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: planner.id });
  await callTool(coordinator, 'postbox_crew_submit_plan', {
    crewRunId: b.id,
    tasks: [{ id: 't', description: 'work' }],
  });
  expect(
    await callTool(coordinator, 'postbox_crew_set_territory', {
      crewRunId: b.id,
      territory: ['src/a'],
    }),
  ).toEqual({ territory: ['src/a'] });
  const registry = await callTool<Array<{ id: string }>>(op, 'postbox_crew_registry', {
    repoPath: '/tmp/mcp-awareness',
  });
  expect(registry.map((r) => r.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  expect(await callTool(op, 'postbox_crew_overlaps', { crewRunId: a.id })).toEqual([
    expect.objectContaining({ id: b.id }),
  ]);
});

it('rejects malformed territory before starting a crew through MCP', async () => {
  h = await makeParityHarness();
  const op = await h.mcpFor({ tenantId: DEFAULT_TENANT, actorId: 'operator' });
  await expect(
    callTool(op, 'postbox_crew_start', {
      brief: 'bad',
      workingContext: { repoPath: '/tmp/mcp-invalid' },
      territory: 'src',
    }),
  ).rejects.toThrow('INVALID_BODY');
  expect(h.services.store.listCrewRuns(DEFAULT_TENANT)).toHaveLength(0);
});
