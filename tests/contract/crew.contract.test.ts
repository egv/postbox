import { describe, it, expect, afterEach } from 'vitest';
import { makeParityHarness, callTool, type ParityHarness } from './harness';
import { DEFAULT_TENANT, type CrewRole } from '../../src/domain/types';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});

const ctx = (actorId: string) => ({ tenantId: DEFAULT_TENANT, actorId });

describe('US1 contract parity: crew orchestration over MCP', () => {
  it('runs a full crew flow entirely through MCP tools', async () => {
    h = await makeParityHarness();
    const opMcp = await h.mcpFor(ctx('operator'));

    const run = await callTool<{ id: string; state: string }>(opMcp, 'postbox_crew_start', {
      brief: 'ship a thing',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3 },
    });
    expect(run.state).toBe('planning');

    const roleIds = (role: CrewRole): string[] =>
      h.services.store
        .listCrewMembers(run.id)
        .filter((m) => m.role === role)
        .map((m) => m.id);

    const plannerMcp = await h.mcpFor(ctx(roleIds('planner')[0]!));
    await callTool(plannerMcp, 'postbox_crew_submit_plan', {
      crewRunId: run.id,
      tasks: [
        { id: 'a', description: 'one', dependsOn: [] },
        { id: 'b', description: 'two', dependsOn: ['a'] },
      ],
    });

    const worker = roleIds('worker')[0]!;
    const reviewer = roleIds('reviewer')[0]!;
    const workerMcp = await h.mcpFor(ctx(worker));
    const reviewerMcp = await h.mcpFor(ctx(reviewer));

    const reviewed = new Set<string>();
    for (let guard = 0; guard < 20; guard += 1) {
      const status = await callTool<{
        state: string;
        tasks: Array<{ id: string; state: string; awaitingReview: boolean }>;
      }>(opMcp, 'postbox_crew_status', { crewRunId: run.id });
      if (status.state === 'done') break;
      const claimed = await callTool<{ id: string } | null>(workerMcp, 'postbox_crew_claim_task', {
        crewRunId: run.id,
      });
      if (claimed && claimed.id) {
        await callTool(workerMcp, 'postbox_crew_report_outcome', {
          crewRunId: run.id,
          taskId: claimed.id,
          outcome: 'completed',
        });
      }
      for (const t of status.tasks) {
        if (t.state === 'completed' && !reviewed.has(t.id)) {
          await callTool(reviewerMcp, 'postbox_crew_submit_review', {
            crewRunId: run.id,
            taskId: t.id,
            decision: 'SHIP',
            feedback: 'ok',
          });
          reviewed.add(t.id);
        }
      }
    }

    const final = await callTool<{ state: string }>(opMcp, 'postbox_crew_status', {
      crewRunId: run.id,
    });
    expect(final.state).toBe('done');
  });
});

it('exposes recovery and review feedback through MCP', async () => {
  h = await makeParityHarness();
  const op = await h.mcpFor(ctx('operator'));
  const run = await callTool<{ id: string }>(op, 'postbox_crew_start', {
    brief: 'retry',
    workingContext: { repoPath: '/tmp/s' },
  });
  const role = (name: CrewRole) =>
    h.services.store.listCrewMembers(run.id).find((m) => m.role === name)!.id;
  const planner = await h.mcpFor(ctx(role('planner')));
  await callTool(planner, 'postbox_crew_submit_plan', {
    crewRunId: run.id,
    tasks: [{ id: 'a', description: 'original' }],
  });
  const worker = await h.mcpFor(ctx(role('worker')));
  const task = await callTool<{ id: string }>(worker, 'postbox_crew_claim_task', {
    crewRunId: run.id,
  });
  await callTool(worker, 'postbox_crew_report_outcome', {
    crewRunId: run.id,
    taskId: task.id,
    outcome: 'failed',
  });
  const retried = await callTool<{ attempt: number }>(op, 'postbox_crew_retry_task', {
    crewRunId: run.id,
    taskId: task.id,
    guidance: 'operator instruction',
  });
  expect(retried.attempt).toBe(1);
  await callTool(op, 'postbox_crew_resume', { crewRunId: run.id });
  const replacement = await h.mcpFor(
    ctx(
      h.services.store
        .listCrewMembers(run.id)
        .filter((m) => m.role === 'worker')
        .at(-1)!.id,
    ),
  );
  const claimed = await callTool<{ description: string }>(replacement, 'postbox_crew_claim_task', {
    crewRunId: run.id,
  });
  expect(claimed.description).toContain('operator instruction');
  await callTool(replacement, 'postbox_crew_report_outcome', {
    crewRunId: run.id,
    taskId: task.id,
    outcome: 'completed',
  });
  const reviewerId = h.services.store
    .listCrewMembers(run.id)
    .filter((m) => m.role === 'reviewer')
    .at(-1)!.id;
  const reviewer = await h.mcpFor(ctx(reviewerId));
  await callTool(reviewer, 'postbox_crew_submit_review', {
    crewRunId: run.id,
    taskId: task.id,
    decision: 'NEEDS_WORK',
    feedback: 'mcp unique correction',
  });
  const rework = await callTool<{ description: string }>(replacement, 'postbox_crew_claim_task', {
    crewRunId: run.id,
  });
  expect(rework.description).toContain('mcp unique correction');
  expect(h.services.store.getTask(DEFAULT_TENANT, task.id)?.description).toBe('original');
});

it('advertises and validates retry arguments in the registered MCP tool', async () => {
  h = await makeParityHarness();
  const op = await h.mcpFor(ctx('operator'));
  const { tools } = await op.listTools();
  const schema = tools.find((tool) => tool.name === 'postbox_crew_retry_task')!.inputSchema;
  expect(schema.required).toEqual(expect.arrayContaining(['crewRunId', 'taskId', 'guidance']));
  expect(schema.properties).toMatchObject({
    guidance: { type: 'string' },
    description: { type: 'string' },
  });
  for (const args of [
    { crewRunId: 'run', taskId: 'task' },
    { crewRunId: 'run', taskId: 'task', guidance: ' ' },
    { crewRunId: 'run', taskId: 'task', guidance: 'ok', description: ' ' },
    { crewRunId: 'run', taskId: 'task', guidance: 42 },
  ]) {
    const result = await op.callTool({ name: 'postbox_crew_retry_task', arguments: args });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe(
      'INVALID_BODY',
    );
  }
});
