import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import {
  evaluateStepbackReview,
  validateReviewVerdict,
  type ReviewFindingInput,
} from '../src/domain/review';
import { amendTaskGraph } from '../src/domain/taskgraph';
import { buildApp } from '../src/http/app';
import { createMcpServer } from '../src/mcp/server';
import { buildServices } from '../src/services/container';
import { createInputAuthority } from '../src/services/input-authority';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeSpawner } from '../src/services/spawner';
import { MemoryStore } from '../src/store/memory';

it.each([
  { wire: 'http', protectedReview: false },
  { wire: 'mcp', protectedReview: false },
  { wire: 'http', protectedReview: true },
  { wire: 'mcp', protectedReview: true },
] as const)(
  'enforces structured verdicts and projects findings over $wire (protected=$protectedReview)',
  async ({ wire, protectedReview }) => {
    const store = new MemoryStore();
    const config = loadConfig({ AUTH_MODE: 'local' });
    const clock = new FakeClock();
    const authority = protectedReview
      ? createInputAuthority(store, clock, async () => undefined)
      : undefined;
    const services = buildServices(
      config,
      store,
      clock,
      new FakeSpawner(),
      undefined,
      undefined,
      new FakeProjectResolver(),
      authority?.bridge,
    );
    const app = buildApp(services);
    const repoPath = mkdtempSync(join(tmpdir(), 'postbox-verdict-'));
    const operator = { tenantId: 'default', actorId: 'operator' };
    const client = new Client({ name: '034-fixture', version: '1.0.0' });
    try {
      const run = await services.crew.start(operator, {
        brief: 'Review a correction',
        workingContext: { repoPath, bbProject: 'project-034' },
      });
      const member = (role: string) => ({
        ...operator,
        actorId: store.listCrewMembers(run.id).find((entry) => entry.role === role)!.id,
      });
      await services.crew.submitPlan(member('planner'), run.id, [
        { id: 'impl', description: 'Make a correction' },
      ]);
      const worker = member('worker');
      const task = services.crew.claimTask(worker, run.id)!;
      await services.crew.reportOutcome(worker, run.id, task.id, 'completed');
      const reviewer = member('reviewer');
      const reviewerThread = store.getCrewMember(reviewer.tenantId, reviewer.actorId)!.bbThreadId!;
      const registration = authority?.register(
        {
          threadId: reviewerThread,
          projectId: 'project-034',
          signal: new AbortController().signal,
        },
        'member',
        'review',
      );
      const proofHeaders = registration ? { 'x-postbox-member-proof': registration.proof } : {};
      const route = `/v1/crew/runs/${run.id}`;
      if (wire === 'mcp') {
        const server = createMcpServer(services, { ...reviewer, memberProof: registration?.proof });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(b);
        await client.connect(a);
      }
      const submit = async (decision: string, findings: ReviewFindingInput[]) => {
        const body = {
          decision,
          findings,
          feedback: 'Reviewed the correction',
          expectedAttempt: task.attempt,
        };
        if (wire === 'http') {
          const response = await app.inject({
            method: 'POST',
            url: `${route}/tasks/${encodeURIComponent(task.id)}/reviews`,
            headers: { 'x-postbox-actor': reviewer.actorId, ...proofHeaders },
            payload: body,
          });
          return { ok: response.statusCode === 200, payload: response.json() as unknown };
        }
        const response = await client.callTool({
          name: 'postbox_crew_submit_review',
          arguments: { crewRunId: run.id, taskId: task.id, ...body },
        });
        return {
          ok: !response.isError,
          payload: JSON.parse((response.content as Array<{ text: string }>)[0]!.text) as unknown,
        };
      };
      const p3 = {
        severity: 'P3',
        file: 'src/impl.ts',
        line: 3,
        summary: 'Optional cleanup',
      } as const;
      for (const [decision, findings] of [
        ['SHIP', [{ ...p3, severity: 'P2' }]],
        ['NEEDS_WORK', [p3]],
      ] as const) {
        const error = await submit(decision, [...findings]);
        expect(error).toEqual({
          ok: false,
          payload: expect.objectContaining({
            code: 'CONFLICT',
            message: expect.stringMatching(/CONTRADICTORY_VERDICT/),
          }),
        });
        if (protectedReview)
          expect(error.payload).toEqual({
            code: 'CONFLICT',
            message: 'CONTRADICTORY_VERDICT: The verdict conflicts with its findings.',
          });
        expect(store.listReviewsForTask(task.id)).toHaveLength(0);
      }
      expect((await submit('SHIP', [p3])).ok).toBe(true);
      const status =
        wire === 'http'
          ? ((
              await app.inject({
                method: 'GET',
                url: route,
                headers: { 'x-postbox-actor': reviewer.actorId },
              })
            ).json() as unknown)
          : (JSON.parse(
              (
                (
                  await client.callTool({
                    name: 'postbox_crew_status',
                    arguments: { crewRunId: run.id },
                  })
                ).content as Array<{ text: string }>
              )[0]!.text,
            ) as unknown);
      const findings = [
        expect.objectContaining({
          severity: 'P3',
          filePath: p3.file,
          line: p3.line,
          title: p3.summary,
          disposition: 'advisory',
        }),
      ];
      expect(status).toMatchObject({
        tasks: [{ id: task.id, findings, reviews: [{ decision: 'SHIP', findings }] }],
      });
    } finally {
      authority?.close();
      await client.close();
      await services.crew.stopReviewRecoveryLoop();
      await app.close();
      store.close();
      rmSync(repoPath, { recursive: true, force: true });
    }
  },
);

describe('034 calibrated findings', () => {
  it('retains concise and canonical P3 advisories on a SHIP review', () => {
    expect(
      validateReviewVerdict('SHIP', [
        { severity: 'P3', file: 'src/a.ts', line: 14, summary: 'Optional timeout tuning' },
        {
          id: 'canonical',
          severity: 'P3',
          title: 'Optional cleanup',
          detail: 'Preserve this rationale',
          filePath: 'src/b.ts',
          line: null,
          inDiff: false,
          class: 'standard',
          deleteOrSimplifyTarget: 'unused helper',
          sourceRedFlagCode: 'CUSTOM_QUALITY_CHECK_WARNING',
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        severity: 'P3',
        title: 'Optional timeout tuning',
        filePath: 'src/a.ts',
        line: 14,
        disposition: 'advisory',
      }),
      {
        id: 'canonical',
        severity: 'P3',
        title: 'Optional cleanup',
        detail: 'Preserve this rationale',
        filePath: 'src/b.ts',
        line: null,
        inDiff: false,
        class: 'standard',
        deleteOrSimplifyTarget: 'unused helper',
        sourceRedFlagCode: 'CUSTOM_QUALITY_CHECK_WARNING',
        disposition: 'advisory',
      },
    ]);
  });

  it.each(['P1', 'P2'] as const)('rejects ordinary SHIP with a %s outside the diff', (severity) => {
    expect(() =>
      validateReviewVerdict('SHIP', [
        { severity, file: 'src/a.ts', summary: 'Existing defect', inDiff: false },
      ]),
    ).toThrow(
      expect.objectContaining({
        code: 'CONFLICT',
        message: expect.stringMatching(/CONTRADICTORY_VERDICT/),
      }),
    );
  });

  it.each(['NEEDS_WORK', 'MAJOR_RETHINK'] as const)(
    'requires a blocker for structured %s',
    (decision) => {
      expect(validateReviewVerdict(decision, undefined)).toBeUndefined();
      expect(() => validateReviewVerdict(decision, [])).toThrow(/CONTRADICTORY_VERDICT/);
      expect(() =>
        validateReviewVerdict(decision, [
          { severity: 'P3', file: 'src/a.ts', summary: 'Optional cleanup' },
        ]),
      ).toThrow(/CONTRADICTORY_VERDICT/);
      expect(
        validateReviewVerdict(decision, [
          { severity: 'P2', file: 'src/a.ts', summary: 'Production defect' },
        ]),
      ).toEqual([expect.objectContaining({ severity: 'P2', disposition: 'blocking' })]);
    },
  );
});

describe('034 Step-Back findings', () => {
  const taskId = 'run:task';
  const deferred: ReviewFindingInput = {
    severity: 'P2',
    file: 'src/legacy.ts',
    line: 42,
    summary: 'Fix stale result',
    inDiff: false,
  };

  it('requires explicit diff scope for every finding and accepts an explicit empty list', () => {
    expect(() => evaluateStepbackReview('SHIP', undefined, { taskId })).toThrow(/findings/);
    expect(() =>
      evaluateStepbackReview('SHIP', [{ ...deferred, inDiff: undefined }], { taskId }),
    ).toThrow(/inDiff/);
    expect(evaluateStepbackReview('SHIP', [], { taskId })).toEqual({ findings: [], followups: [] });
  });

  it.each<ReviewFindingInput>([
    { ...deferred, severity: 'P1' },
    { ...deferred, inDiff: true },
    { ...deferred, class: 'security' },
    { ...deferred, class: 'data_loss' },
    { ...deferred, class: 'auth' },
  ])('treats %j as blocking during Step-Back', (finding) => {
    expect(() => evaluateStepbackReview('SHIP', [finding], { taskId })).toThrow(
      /CONTRADICTORY_VERDICT/,
    );
    const verdict = evaluateStepbackReview('NEEDS_WORK', [finding, deferred], { taskId });
    expect(verdict.findings.map((item) => item.disposition)).toEqual(['blocking', 'deferred']);
    expect(verdict.followups).toEqual([]);
  });

  it('groups deferred findings by file, bounds follow-ups, and preserves every finding', () => {
    const findings = [
      deferred,
      { ...deferred, line: 45, summary: 'Handle the second stale result' },
      ...Array.from({ length: 6 }, (_, i) => ({ ...deferred, file: `src/legacy${i}.ts` })),
    ];
    const verdict = evaluateStepbackReview('SHIP', findings, { taskId });
    expect(verdict.findings.map((finding) => finding.disposition)).toEqual(
      Array(8).fill('deferred'),
    );
    expect(verdict.followups).toHaveLength(5);
    expect(verdict.followups[0]).toMatchObject({
      dependsOn: [taskId],
      origin: 'stepback_followup',
      description: expect.stringContaining('src/legacy.ts:42'),
    });
    expect(verdict.followups[0]?.description).toContain('src/legacy.ts:45');
    expect(
      evaluateStepbackReview('SHIP', findings, { taskId, followUpDepth: 1 }).followups,
    ).toEqual([]);
    expect(() => evaluateStepbackReview('NEEDS_WORK', findings, { taskId })).toThrow(
      /CONTRADICTORY_VERDICT/,
    );
  });
});

describe('034 Step-Back graph amendments', () => {
  const parked = {
    id: 'run:task',
    description: 'Broad scope',
    dependsOn: [],
    state: 'needs_human' as const,
  };
  const existing = [parked];
  const sibling = { id: 'run:sibling', description: 'Independent scope', dependsOn: [] };
  const dependent = { id: 'run:dependent', description: 'Dependent scope', dependsOn: [parked.id] };
  const base = {
    runId: 'run',
    existing,
    affectedTaskIds: [parked.id],
    tasks: [sibling, dependent],
    edges: [],
  };
  const split = { kind: 'split', taskId: parked.id, description: 'Narrow scope' } as const;

  it('narrows the parked task scope and allows dependent and sibling tasks in a validated graph', () => {
    expect(amendTaskGraph({ ...base, stepback: split })).toEqual([
      { id: parked.id, description: 'Narrow scope', dependsOn: [] },
      sibling,
      dependent,
    ]);
    expect(parked.description).toBe('Broad scope');
    expect(() => amendTaskGraph(base)).toThrow(/prerequisite/);
    expect(() =>
      amendTaskGraph({
        ...base,
        stepback: split,
        edges: [{ taskId: parked.id, dependsOn: dependent.id }],
      }),
    ).toThrow(/cycle/);
    expect(() =>
      amendTaskGraph({ ...base, stepback: split, tasks: [{ ...sibling, id: 'other:sibling' }] }),
    ).toThrow(/cross-run/);
    expect(() =>
      amendTaskGraph({ ...base, stepback: split, existing: [{ ...parked, state: 'ready' }] }),
    ).toThrow(/parked/);
    expect(parked.dependsOn).toEqual([]);
  });

  it('validates that follow-up tasks directly depend on the completed parent', () => {
    const followup = {
      ...base,
      tasks: [dependent],
      existing: [{ ...parked, state: 'completed' as const }],
      stepback: { kind: 'followup', taskId: parked.id } as const,
    };
    expect(amendTaskGraph(followup)).toHaveLength(2);
    expect(() => amendTaskGraph({ ...followup, tasks: [sibling] })).toThrow(/depend on/);
    expect(() => amendTaskGraph({ ...followup, existing })).toThrow(/completed/);
  });
});
