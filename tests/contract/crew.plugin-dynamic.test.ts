import { afterEach, expect, it, vi } from 'vitest';
import { registerCrewTools } from '../../bb-plugin-postbox/crew-tools';
import { makeHarness, type TestHarness } from '../helpers';

type Tool = {
  name: string;
  execute: (params: unknown, ctx: { threadId: string }) => Promise<unknown>;
};
let h: TestHarness;
afterEach(async () => {
  vi.unstubAllGlobals();
  await h?.app.close();
});
it('plugin forwards a structured blocker and preserves engine validation errors', async () => {
  h = await makeHarness();
  const run = await h.services.crew.start(
    { tenantId: 'default', actorId: 'operator' },
    { brief: 'plugin', workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' } },
  );
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'work', description: 'work' },
  ]);
  const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!;
  const task = h.services.crew.claimTask({ tenantId: 'default', actorId: worker.id }, run.id)!;
  const tools = new Map<string, Tool>();
  const sdk = {
    agents: { registerTool: (tool: Tool) => tools.set(tool.name, tool) },
    log: { info: () => undefined },
  } as unknown as Parameters<typeof registerCrewTools>[0];
  vi.stubGlobal(
    'fetch',
    async (
      url: string,
      options: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      const res = await h.app.inject({
        method: (options.method ?? 'GET') as 'GET' | 'POST',
        url: new URL(url).pathname,
        headers: options.headers,
        ...(options.body ? { payload: options.body } : {}),
      });
      return new Response(res.body, {
        status: res.statusCode,
        headers: { 'content-type': 'application/json' },
      });
    },
  );
  registerCrewTools(sdk, { baseUrl: 'http://postbox', token: '' });
  const tool = tools.get('crew_report_outcome')!;
  const invalid = await tool.execute(
    {
      taskId: task.id,
      outcome: 'failed',
      blocker: {
        kind: 'technical_dependency',
        reason: 'missing',
        references: [],
        evidence: [],
        injected: true,
      },
    },
    { threadId: worker.bbThreadId! },
  );
  expect(invalid).toMatchObject({ isError: true });
  expect(h.services.store.getTask('default', task.id)?.state).toBe('claimed');
  const extra = await tool.execute(
    { taskId: task.id, outcome: 'failed', extra: true },
    { threadId: worker.bbThreadId! },
  );
  expect(extra).toMatchObject({ isError: true });
  expect(h.services.store.getTask('default', task.id)?.state).toBe('claimed');
  const valid = await tool.execute(
    {
      taskId: task.id,
      outcome: 'failed',
      blocker: {
        kind: 'technical_dependency',
        reason: 'missing',
        references: ['issue'],
        evidence: ['RED'],
      },
    },
    { threadId: worker.bbThreadId! },
  );
  expect(typeof valid).toBe('string');
  expect(
    h.services.store.listCrewRecords('default', run.id).filter((r) => r.kind === 'blocker'),
  ).toHaveLength(1);
  const request = h.services.store
    .listCrewRecords('default', run.id)
    .find((r) => r.kind === 'request')!;
  const amend = tools.get('crew_amend_graph')!;
  const patch = {
    key: 'patch',
    requestId: request.key,
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'within scope' },
    tasks: [{ id: `${run.id}:design`, description: 'design' }],
    edges: [{ taskId: task.id, dependsOn: `${run.id}:design` }],
  };
  const invalidPatch = await amend.execute(
    { ...patch, unexpected: true },
    { threadId: planner.bbThreadId! },
  );
  expect(invalidPatch).toMatchObject({ isError: true });
  const applied = await amend.execute(patch, { threadId: planner.bbThreadId! });
  expect(typeof applied).toBe('string');
  expect(h.services.store.getTask('default', task.id)?.dependsOn).toContain(`${run.id}:design`);
});
