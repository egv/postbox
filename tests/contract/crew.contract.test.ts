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
      const status = await callTool<{ state: string; tasks: Array<{ id: string; state: string }> }>(
        opMcp,
        'postbox_crew_status',
        { crewRunId: run.id },
      );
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
