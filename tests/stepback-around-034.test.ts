import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { FakeClock } from '../src/domain/clock';
import type { ReviewDecision, ReviewFindingInput } from '../src/domain/review';
import { buildApp } from '../src/http/app';
import { createMcpServer } from '../src/mcp/server';
import { buildServices } from '../src/services/container';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeSpawner } from '../src/services/spawner';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const deferred = {
  severity: 'P2',
  file: 'src/legacy.ts',
  line: 42,
  summary: 'Existing defect',
  inDiff: false,
} as const;

async function fixture(architect = false) {
  const repoPath = mkdtempSync(join(tmpdir(), 'postbox-stepback-'));
  cleanups.push(() => rmSync(repoPath, { recursive: true, force: true }));
  if (architect) {
    mkdirSync(join(repoPath, '.postbox'));
    writeFileSync(
      join(repoPath, '.postbox', 'crew.yaml'),
      'roles:\n  architect:\n    kind: coordinator\n',
    );
  }
  const store = new SqliteStore(':memory:');
  cleanups.push(() => store.close());
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    new FakeProjectResolver(),
  );
  const crew = services.crew;
  const app = buildApp(services);
  cleanups.push(async () => {
    await crew.stopReviewRecoveryLoop();
    await app.close();
  });
  const owner = { tenantId: 'default', actorId: 'operator' };
  const run = await crew.start(owner, {
    brief: 'Correct fragile design',
    workingContext: { repoPath },
  });
  const member = (role: string) => ({
    ...owner,
    actorId: store
      .listCrewMembers(run.id)
      .find((entry) => entry.role === role && entry.state !== 'dead' && entry.state !== 'finished')!
      .id,
  });
  await crew.submitPlan(member('planner'), run.id, [
    { id: 'impl', description: 'Implement the broad design' },
  ]);
  const claim = () => crew.claimTask(member('worker'), run.id)!;
  const task = claim();
  const status = async () =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/crew/runs/${run.id}`,
        headers: { 'x-postbox-actor': owner.actorId },
      })
    ).json<{
      state: string;
      revision: number;
      reviewRecoveries: Array<{ reviewId: string; taskId: string; status: string }>;
      tasks: Array<{ id: string; state: string; origin?: string }>;
    }>();
  const review = async (
    task: { id: string; attempt: number },
    decision: ReviewDecision,
    findings?: ReviewFindingInput[],
  ) => {
    await crew.reportOutcome(
      member('worker'),
      run.id,
      task.id,
      'completed',
      undefined,
      undefined,
      task.attempt,
    );
    return submit(task, decision, findings);
  };
  const submit = (
    task: { id: string; attempt: number },
    decision: ReviewDecision,
    findings?: ReviewFindingInput[],
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/reviews`,
      headers: { 'x-postbox-actor': member('reviewer').actorId },
      payload: {
        expectedAttempt: task.attempt,
        decision,
        feedback: 'The design needs correction.',
        findings,
      },
    });
  const recover = async (
    taskId: string,
    proposal: string | undefined,
    extra: Record<string, unknown> = {},
  ) => {
    const detail = await status();
    const recovery = detail.reviewRecoveries.find(
      (entry) => entry.taskId === taskId && entry.status === 'pending',
    )!;
    return app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(taskId)}/recover-review`,
      headers: { 'x-postbox-actor': member('planner').actorId },
      payload: {
        key: `recover:${taskId}`,
        expectedRevision: detail.revision,
        reviewId: recovery.reviewId,
        ...(proposal ? { proposal, diagnosis: 'Too much shared state' } : {}),
        guidance: 'Keep only the small correction.',
        ...extra,
      },
    });
  };
  return { app, claim, crew, member, recover, review, run, services, status, store, submit, task };
}

it('adds optional verdict and Step-Back fields to the published contract', () => {
  const document = buildOpenApiDocument() as {
    paths: Record<string, unknown>;
    components: { schemas: Record<string, unknown> };
  };
  expect(document.paths).toHaveProperty(['/crew/runs/{id}/tasks/{taskId}/recover-review']);
  expect(document.components.schemas.ReviewSubmission).toMatchObject({
    properties: { findings: { type: 'array' } },
    required: ['decision', 'feedback'],
  });
  expect(document.components.schemas.CrewInput030RunDetail).toHaveProperty(
    'properties.tasks.items.properties.isStepbackRound',
  );
});

it('records the A-Round baseline and creates only one generation of deferred follow-ups', async () => {
  const h = await fixture();
  const reviewedSha = '5'.repeat(40);
  h.store.upsertTaskAttemptGit({
    tenantId: h.run.tenantId,
    crewRunId: h.run.id,
    taskId: h.task.id,
    attempt: h.task.attempt,
    reviewedSha,
    baseSha: 'a'.repeat(40),
    integratedSha: null,
    rescueRef: null,
    updatedAt: h.run.createdAt,
  });
  expect((await h.review(h.task, 'MAJOR_RETHINK')).statusCode).toBe(200);
  const recovered = await h.recover(h.task.id, 'simplify', { keepFindings: ['prior-bug'] });
  expect(recovered.statusCode, recovered.body).toBe(200);
  const bonus = h.claim();
  expect(bonus).toMatchObject({
    isStepbackRound: true,
    stepbackBaseSha: reviewedSha,
    diagnosis: 'Too much shared state',
    keepFindings: ['prior-bug'],
  });
  expect((await h.review(bonus, 'SHIP')).statusCode).toBe(400);
  expect((await h.submit(bonus, 'SHIP', [{ ...deferred, inDiff: undefined }])).statusCode).toBe(
    400,
  );
  expect((await h.submit(bonus, 'SHIP', [deferred])).statusCode).toBe(200);
  const shipped = await h.status();
  expect(shipped.tasks).toHaveLength(2);
  expect(shipped.tasks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: bonus.id,
        state: 'completed',
        findings: [expect.objectContaining({ disposition: 'deferred' })],
      }),
      expect.objectContaining({
        state: 'ready',
        origin: 'stepback_followup',
        dependsOn: [bonus.id],
        description: expect.stringContaining('src/legacy.ts:42'),
      }),
    ]),
  );
  const followup = h.claim();
  expect(followup).toMatchObject({ origin: 'stepback_followup' });
  expect((await h.review(followup, 'MAJOR_RETHINK')).statusCode).toBe(200);
  expect((await h.recover(followup.id, 'simplify')).statusCode).toBe(200);
  expect((await h.review(h.claim(), 'SHIP', [deferred])).statusCode).toBe(200);
  expect((await h.status()).tasks).toHaveLength(2);
});

it.each([true, false])(
  'scopes legacy retry submissions and preserves legacy review input (structured=%s)',
  async (structured) => {
    const h = await fixture();
    const findings = [{ ...deferred, inDiff: true }];
    expect((await h.review(h.task, 'MAJOR_RETHINK', findings)).statusCode).toBe(200);
    const recovered = await h.recover(h.task.id, undefined, { action: 'retry' });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect((await h.status()).tasks).toEqual([
      expect.objectContaining({
        isStepbackRound: true,
        diagnosis: 'Keep only the small correction.',
      }),
    ]);
    const bonus = h.claim();
    expect(bonus).toMatchObject({ isStepbackRound: true, keepFindings: [] });
    const shipped = await h.review(bonus, 'SHIP', structured ? [deferred] : undefined);
    expect(shipped.statusCode, shipped.body).toBe(200);
    const tasks = (await h.status()).tasks;
    expect(tasks).toHaveLength(structured ? 2 : 1);
    if (structured)
      expect(tasks).toContainEqual(expect.objectContaining({ origin: 'stepback_followup' }));
  },
);

it('keeps prior blocking findings in history after an ordinary unstructured SHIP', async () => {
  const h = await fixture();
  expect((await h.review(h.task, 'NEEDS_WORK', [{ ...deferred, inDiff: true }])).statusCode).toBe(
    200,
  );
  expect((await h.review(h.claim(), 'SHIP')).statusCode).toBe(200);
  const [shipped] = (await h.status()).tasks;
  expect(shipped).not.toHaveProperty('findings');
  expect(shipped).toMatchObject({
    reviews: [
      {
        attempt: 0,
        decision: 'NEEDS_WORK',
        findings: [expect.objectContaining({ disposition: 'blocking' })],
      },
      { attempt: 1, decision: 'SHIP' },
    ],
  });
});

it('dispatches the configured architect, who can resolve Step-Back over MCP', async () => {
  const h = await fixture(true);
  expect((await h.review(h.task, 'MAJOR_RETHINK')).statusCode).toBe(200);
  const detail = await h.status();
  expect(detail.reviewRecoveries).toEqual([expect.objectContaining({ status: 'pending' })]);
  const architect = h.store.listCrewMembers(h.run.id).find((entry) => entry.role === 'architect');
  expect(architect).toMatchObject({ state: 'active' });
  expect(() =>
    h.crew.claimTask({ tenantId: h.run.tenantId, actorId: architect!.id }, h.run.id),
  ).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  const server = createMcpServer(h.services, { tenantId: h.run.tenantId, actorId: architect!.id });
  const client = new Client({ name: 'architect', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const result = await client.callTool({
      name: 'postbox_crew_recover_review',
      arguments: {
        crewRunId: h.run.id,
        taskId: h.task.id,
        reviewId: detail.reviewRecoveries[0]!.reviewId,
        expectedRevision: detail.revision,
        key: 'architect-recovery',
        proposal: 'escalate',
        diagnosis: 'The required behavior conflicts with the brief.',
        guidance: 'Ask the owner to clarify the behavior.',
      },
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(await h.status()).toMatchObject({
      state: 'paused',
      reviewRecoveries: [expect.objectContaining({ status: 'escalated' })],
    });
  } finally {
    await client.close();
    await server.close();
  }
});

it('parks an early A-Round with a blocking finding and grants no further coordinator retry', async () => {
  const h = await fixture();
  expect((await h.review(h.task, 'MAJOR_RETHINK')).statusCode).toBe(200);
  expect((await h.recover(h.task.id, 'simplify')).statusCode).toBe(200);
  const bonus = h.claim();
  const response = await h.review(bonus, 'NEEDS_WORK', [{ ...deferred, class: 'auth' }]);
  expect(response.json()).toMatchObject({ state: 'needs_human' });
  expect(await h.status()).toMatchObject({
    state: 'paused',
    reviewRecoveries: expect.arrayContaining([
      expect.objectContaining({ status: 'needs_operator' }),
    ]),
  });
});

it('atomically narrows the parked scope and inserts validated split tasks', async () => {
  const h = await fixture();
  expect((await h.review(h.task, 'MAJOR_RETHINK')).statusCode).toBe(200);
  const before = await h.status();
  const invalid = await h.recover(h.task.id, 'split', {
    splitTasks: [{ id: 'cycle', description: 'Cycle', dependsOn: ['cycle'] }],
  });
  expect(invalid.statusCode, invalid.body).toBe(400);
  expect(await h.status()).toEqual(before);
  const recovered = await h.recover(h.task.id, 'split', {
    splitTasks: [{ id: 'rest', description: 'Implement remaining work', dependsOn: [h.task.id] }],
  });
  expect(recovered.statusCode, recovered.body).toBe(200);
  expect(await h.status()).toMatchObject({
    tasks: [
      expect.objectContaining({
        id: h.task.id,
        description: 'Keep only the small correction.',
        state: 'ready',
      }),
      expect.objectContaining({ id: `${h.run.id}:rest`, state: 'blocked', dependsOn: [h.task.id] }),
    ],
  });
});
