import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { FollowupView, HandoffView } from '../../src/domain/supervision';
import type { Caller, CrewRun, Task } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { hashToken } from '../../src/http/auth';
import { createMcpServer } from '../../src/mcp/server';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner, SpawnFailure } from '../../src/services/spawner';
import { createSupervisorProofAuthority } from '../../src/services/supervisor-proof';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import type {
  AdvanceHandoffInput,
  LinkHandoffInput,
} from '../../specs/029-owned-followthrough/schemas';
import { callTool, callToolExpectError } from '../contract/harness';
import { FakeWaker } from '../helpers';

const context = {
  threadId: 'thr_owner',
  projectId: 'prj_owner',
  signal: new AbortController().signal,
};
const owner = { tenantId: 'default', actorId: `postbox-supervisor:${context.threadId}` };
const unrelated = { ...owner, actorId: 'unrelated' };
const digest = (patch: Buffer) => createHash('sha256').update(patch).digest('hex');

function parts(store: Store, config = loadConfig({ AUTH_MODE: 'local' }), clock = new FakeClock()) {
  const authority = createSupervisorProofAuthority(store, clock);
  const wake = vi
    .fn<(thread: string, message: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const spawner = new FakeSpawner();
  const waker = new FakeWaker();
  const services = buildServices(
    config,
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
    { verify: authority.verify, wake },
  );
  const app = buildApp(services);
  return { store, services, crew: services.crew, app, clock, authority, wake, waker, spawner };
}

interface QueryResult {
  followups: FollowupView[];
  handoffs: HandoffView[];
  runs: Array<{ id: string; state: string; revision: number; unknownDispatch: boolean }>;
  cursor: string | null;
}

describe.each(['memory', 'sqlite'] as const)('029 %s', (backend) => {
  let folder: string;
  let h: ReturnType<typeof parts>;
  let clients: Client[];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'postbox-029-'));
    h = parts(
      backend === 'memory' ? new MemoryStore() : new SqliteStore(join(folder, 'db.sqlite')),
    );
    clients = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    h.crew.supervision.stopMaintenance();
    h.authority.close();
    await h.crew.stopReviewRecoveryLoop();
    for (const client of clients) await client.close();
    await h.app.close();
    if (h.store instanceof SqliteStore) h.store.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const proof = () => h.authority.issue(context);
  const headers = (value = proof(), actorId = owner.actorId) => ({
    'x-postbox-actor': actorId,
    'x-postbox-supervisor-proof': value,
  });
  const post = (path: string, payload: object, auth = headers()) =>
    h.app.inject({ method: 'POST', url: `/v1/crew/supervision/${path}`, headers: auth, payload });
  async function query() {
    const response = await post('query', {});
    expect(response.statusCode, response.body).toBe(200);
    return response.json<QueryResult>();
  }
  async function mcp(caller: Caller = owner, supervisorProof: string | undefined = proof()) {
    const server = createMcpServer(h.services, { ...caller, supervisorProof });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'supervised-fixture', version: '1.0.0' });
    await client.connect(a);
    clients.push(client);
    return client;
  }
  const revision = (run: CrewRun) => h.store.getCrewRevision(owner.tenantId, run.id);
  const reloadTask = (task: Task) => h.store.getTask(owner.tenantId, task.id)!;
  const member = (run: CrewRun, role: string) =>
    h.store
      .listCrewMembers(run.id)
      .find((m) => m.role === role && !['finished', 'dead'].includes(m.state))!;
  const caller = (run: CrewRun, role: string) => ({ ...owner, actorId: member(run, role).id });

  async function start(
    brief: string,
    path = folder,
    options?: Parameters<typeof h.crew.start>[1]['config'],
  ) {
    return h.crew.start(
      owner,
      {
        brief,
        supervision: 'required',
        workingContext: { repoPath: path },
        config: { workerConcurrency: 1, ...options },
      },
      proof(),
    );
  }
  async function plan(
    run: CrewRun,
    tasks = [{ id: 'work', description: 'original task' }] as Parameters<
      typeof h.crew.submitPlan
    >[2],
  ) {
    await h.crew.submitPlan(caller(run, 'planner'), run.id, tasks);
  }
  const claim = (run: CrewRun) => h.crew.claimTask(caller(run, 'worker'), run.id)!;
  async function ship(run: CrewRun, task = claim(run)) {
    await h.crew.reportOutcome(
      caller(run, 'worker'),
      run.id,
      task.id,
      'completed',
      undefined,
      undefined,
      task.attempt,
    );
    await h.crew.submitReview(
      caller(run, 'reviewer'),
      run.id,
      task.id,
      'SHIP',
      'Reviewed exact private patch',
      task.attempt,
    );
    return task;
  }
  async function park(run: CrewRun, task = claim(run)) {
    await h.crew.reportOutcome(
      caller(run, 'worker'),
      run.id,
      task.id,
      'failed',
      undefined,
      'waiting on reviewed patch',
      task.attempt,
    );
    return reloadTask(task);
  }

  async function pair(
    consumerTasks?: Parameters<typeof h.crew.submitPlan>[2],
    paths?: { producer: string; consumer: string },
    startConsumer = true,
  ) {
    const producer = await start('producer', paths?.producer);
    const consumer = await start('consumer', paths?.consumer);
    await plan(producer);
    const source = await ship(producer);
    await plan(consumer, consumerTasks);
    const task = startConsumer ? await park(consumer) : undefined;
    const sourceEvent = (await query()).followups.find(
      (item) => item.runId === producer.id && item.kind === 'ship',
    )!;
    return { producer, consumer, source, task: task!, sourceEvent };
  }

  function linkInput(
    p: Awaited<ReturnType<typeof pair>>,
    artifact: Partial<LinkHandoffInput['artifact']> = {},
  ): LinkHandoffInput {
    return {
      key: 'link',
      expectedProducerRevision: revision(p.producer),
      expectedConsumerRevision: revision(p.consumer),
      sourceEventId: p.sourceEvent.id,
      expectedSourceEventVersion: p.sourceEvent.version,
      producer: {
        runId: p.producer.id,
        taskId: p.source.id,
        attempt: p.source.attempt,
        reviewId: p.sourceEvent.triggerId,
      },
      consumer: { runId: p.consumer.id, taskId: p.task.id, attempt: p.task.attempt },
      artifact: {
        repository: 'repository',
        producerWorkspace: 'producer',
        consumerWorkspace: 'consumer',
        baseCommit: 'a'.repeat(40),
        patchDigest: 'b'.repeat(64),
        reviewEvidence: ['review:exact'],
        ...artifact,
      },
    };
  }

  async function link(p: Awaited<ReturnType<typeof pair>>, input = linkInput(p)) {
    const response = await post('handoffs', input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<HandoffView>();
  }
  function advanceBase(handoff: HandoffView, key: string) {
    return {
      consumerRunId: handoff.consumer.runId,
      handoffId: handoff.id,
      expectedVersion: handoff.version,
      key,
      reason: 'operator attestation',
      evidence: ['local fixture'],
    };
  }
  const publishInput = (handoff: HandoffView, commit = 'c'.repeat(40)) => ({
    ...advanceBase(handoff, 'publish'),
    action: 'published' as const,
    publishedCommit: commit,
    patchDigest: handoff.artifact.patchDigest,
  });
  const verifyInput = (handoff: HandoffView, commit = 'd'.repeat(40)) => ({
    ...advanceBase(handoff, 'verify'),
    action: 'verified' as const,
    publicationReceiptId: handoff.publication!.receiptId,
    publishedCommit: handoff.publication!.publishedCommit,
    patchDigest: handoff.artifact.patchDigest,
    consumerWorkspace: handoff.artifact.consumerWorkspace,
    consumerCommit: commit,
    guidance: 'Use the exact verified patch in this consumer.',
    checks: [
      { name: 'isolated test', passed: true as const, evidence: 'passing local test output' },
    ],
  });
  const continueInput = (handoff: HandoffView, run: CrewRun) => ({
    ...advanceBase(handoff, 'continue'),
    action: 'continued' as const,
    expectedConsumerRevision: revision(run),
  });
  async function advance(input: AdvanceHandoffInput) {
    const response = await post('advance', input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<HandoffView>();
  }
  const verify = async (handoff: HandoffView) =>
    advance(verifyInput(await advance(publishInput(handoff))));

  it('keeps an exact SHIP duty and a parked consumer until the owner transfers and checks the patch', async () => {
    const git = (path: string, ...args: string[]) =>
      execFileSync(
        'git',
        [
          '-C',
          path,
          '-c',
          'user.name=Fixture Owner',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
    const repo = join(folder, 'repository');
    const worktree = join(folder, 'consumer');
    git(folder, 'init', '--template=', '--initial-branch=main', repo);
    writeFileSync(join(repo, 'feature.cjs'), 'module.exports = 0;\n');
    writeFileSync(
      join(repo, 'check.cjs'),
      'require("node:assert/strict").equal(require("./feature.cjs"), 42);\nconsole.log("reviewed fixture feature is 42");\n',
    );
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'base fixture');
    const baseCommit = git(repo, 'rev-parse', 'HEAD').toString().trim();
    git(repo, 'worktree', 'add', '-b', 'consumer', worktree, baseCommit);
    writeFileSync(join(repo, 'feature.cjs'), 'module.exports = 42;\n');
    const patchDigest = digest(git(repo, 'diff', '--binary', 'HEAD'));
    const check = () =>
      spawnSync(process.execPath, ['check.cjs'], { cwd: worktree, encoding: 'utf8' });
    const initial = check();
    expect(initial.status).toBe(1);
    expect(initial.stderr).toContain('0 !== 42');

    const pairResult = await pair(
      [
        { id: 'a-accepted', description: 'accepted sibling' },
        { id: 'b-consumer', description: 'consumer original', dependsOn: ['a-accepted'] },
        { id: 'c-downstream', description: 'retain outgoing edge', dependsOn: ['b-consumer'] },
      ],
      { producer: repo, consumer: worktree },
      false,
    );
    const sibling = await ship(pairResult.consumer);
    const p = { ...pairResult, task: await park(pairResult.consumer) };
    const beforeReview = h.store.listReviewsForTask(sibling.id);
    const beforeTasks = h.store.listTasks(p.consumer.id);
    const producerReviews = h.store.listReviewsForTask(p.source.id);
    expect(h.store.getCrewRun('default', p.producer.id)?.state).toBe('done');
    expect(h.store.getCrewRun('default', p.consumer.id)?.state).toBe('paused');
    expect(p.task.state).toBe('needs_human');

    const commands = await mcp();
    expect(await callTool(commands, 'postbox_crew_supervision', {})).toEqual(await query());
    const input = linkInput(p, {
      repository: repo,
      producerWorkspace: repo,
      consumerWorkspace: worktree,
      baseCommit,
      patchDigest,
    });
    const handoff = await link(p, input);
    expect(await callTool(commands, 'postbox_crew_link_handoff', input)).toEqual(handoff);
    expect((await post('advance', continueInput(handoff, p.consumer))).statusCode).toBe(409);
    expect(git(repo, 'rev-parse', 'HEAD').toString().trim()).toBe(baseCommit);
    expect(check().status).toBe(1);

    // Only this test's Git owner publishes and applies the patch.
    git(repo, 'add', 'feature.cjs');
    git(repo, 'commit', '-m', 'publish reviewed fixture patch');
    const publishedCommit = git(repo, 'rev-parse', 'HEAD').toString().trim();
    expect(digest(git(repo, 'diff', '--binary', baseCommit, publishedCommit))).toBe(patchDigest);
    const published = await advance(publishInput(handoff, publishedCommit));
    const beforeTransfer = check();
    expect(beforeTransfer.status).toBe(1);
    expect(beforeTransfer.stderr).toContain('0 !== 42');
    expect(reloadTask(p.task)).toEqual(p.task);
    git(worktree, 'merge', '--ff-only', publishedCommit);
    const passed = check();
    expect(passed.error).toBeUndefined();
    expect(passed.status, passed.stderr).toBe(0);

    const checkedCommit = git(worktree, 'rev-parse', 'HEAD').toString().trim();
    expect(checkedCommit).toBe(publishedCommit);
    expect(passed.stdout.trim()).toBe('reviewed fixture feature is 42');
    const verified = await callTool<HandoffView>(commands, 'postbox_crew_advance_handoff', {
      ...verifyInput(published, checkedCommit),
      checks: [{ name: 'node check.cjs', passed: true, evidence: passed.stdout.trim() }],
    });
    const continuation = continueInput(verified, p.consumer);
    const outcomes = await Promise.all([
      post('advance', continuation),
      post('advance', continuation),
    ]);
    expect(outcomes.map((r) => r.statusCode)).toEqual([200, 200]);
    const result = outcomes[0]!.json<HandoffView>();
    expect(result).toEqual(outcomes[1]!.json());
    expect(result.continuation).toMatchObject({ attempt: p.task.attempt + 1, resumed: true });
    expect(await callTool(commands, 'postbox_crew_advance_handoff', continuation)).toEqual(result);
    expect(reloadTask(p.task)).toMatchObject({
      state: 'ready',
      attempt: p.task.attempt + 1,
      description: p.task.description,
      dependsOn: p.task.dependsOn,
    });
    expect(h.store.getCrewRun('default', p.consumer.id)?.state).toBe('executing');
    expect(h.store.listTasks(p.consumer.id).filter((t) => t.id !== p.task.id)).toEqual(
      beforeTasks.filter((t) => t.id !== p.task.id),
    );
    expect(h.store.listReviewsForTask(sibling.id)).toEqual(beforeReview);
    expect(h.store.listReviewsForTask(p.source.id)).toEqual(producerReviews);
    expect(h.store.listCrewRuns('default')).toHaveLength(2);
    expect((await query()).followups.find((duty) => duty.id === handoff.eventId)?.status).toBe(
      'continued',
    );
    const messages = await h.services.bus.fetch(owner, 0, 50);
    const duties = (await query()).followups;
    expect(duties).toHaveLength(4);
    expect(messages).toHaveLength(duties.length);
    expect(messages.map((m) => m.message.body)).toEqual(
      expect.arrayContaining(
        duties.map(({ runId, taskId, attempt, id }) => ({
          type: 'crew_supervisor_followup',
          runId,
          taskId,
          attempt,
          eventId: id,
        })),
      ),
    );
    h.services.bus.ack(
      owner,
      messages.map((m) => m.message.id),
    );
    expect((await query()).followups.find((duty) => duty.id === p.sourceEvent.id)?.status).toBe(
      'needs_owner',
    );

    await settle();
    expect(
      h.waker.wakes.filter((call) => call.reason.startsWith('A verified handoff')),
    ).toHaveLength(1);
    const claimed = claim(p.consumer);
    expect(claimed.description).toContain(verified.verification!.guidance);
    await expect(
      h.crew.reportOutcome(caller(p.consumer, 'worker'), p.consumer.id, p.task.id, 'completed'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      h.crew.reportOutcome(
        caller(p.consumer, 'worker'),
        p.consumer.id,
        p.task.id,
        'completed',
        undefined,
        undefined,
        p.task.attempt,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await h.crew.reportOutcome(
      caller(p.consumer, 'worker'),
      p.consumer.id,
      p.task.id,
      'completed',
      undefined,
      undefined,
      claimed.attempt,
    );
    await expect(
      h.crew.submitReview(
        caller(p.consumer, 'reviewer'),
        p.consumer.id,
        p.task.id,
        'SHIP',
        'late review',
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      h.crew.submitReview(
        caller(p.consumer, 'reviewer'),
        p.consumer.id,
        p.task.id,
        'SHIP',
        'late review',
        p.task.attempt,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await h.crew.submitReview(
      caller(p.consumer, 'reviewer'),
      p.consumer.id,
      p.task.id,
      'SHIP',
      'current review',
      claimed.attempt,
    );
    console.log(
      JSON.stringify({
        backend,
        baseCommit,
        patchDigest,
        publishedCommit,
        checkedCommit,
        consumerCheckBefore: beforeTransfer.status,
        consumerCheckAfter: passed.status,
      }),
    );
  });

  it('checks origin before replay, binds source and verification, and allows explicit cancellation after escalation of a stale source', async () => {
    const p = await pair();
    const input = linkInput(p);
    expect(
      (
        await post('handoffs', {
          ...input,
          expectedProducerRevision: input.expectedProducerRevision + 1,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await post('handoffs', { ...input, producer: { ...input.producer, reviewId: 'obsolete' } }))
        .statusCode,
    ).toBe(409);
    const handoff = await link(p, input);
    expect((await post('handoffs', { ...input, key: 'another' })).statusCode).toBe(409);
    expect(
      (
        await post('handoffs', {
          ...input,
          artifact: { ...input.artifact, consumerWorkspace: 'changed' },
        })
      ).statusCode,
    ).toBe(409);
    expect((await post('handoffs', input, headers(proof(), unrelated.actorId))).statusCode).toBe(
      403,
    );
    expect((await post('handoffs', input, headers('forged'))).statusCode).toBe(403);
    const foreign = { ...context, projectId: 'prj_foreign' };
    expect((await post('handoffs', input, headers(h.authority.issue(foreign)))).statusCode).toBe(
      403,
    );
    expect((await query()).handoffs).toHaveLength(1);
    expect((await post('query', { supervisorProof: proof() })).statusCode).toBe(400);
    expect(
      (await post('advance', { ...publishInput(handoff), patchDigest: 'f'.repeat(64) })).statusCode,
    ).toBe(409);
    const published = await advance(publishInput(handoff));
    const verification = verifyInput(published);
    for (const changes of [
      { publicationReceiptId: 'not-the-receipt' },
      { publishedCommit: '0'.repeat(40) },
      { consumerWorkspace: 'foreign-workspace' },
      { patchDigest: 'f'.repeat(64) },
    ])
      expect((await post('advance', { ...verification, ...changes })).statusCode).toBe(409);
    expect((await post('advance', { ...verification, guidance: '  ' })).statusCode).toBe(400);
    expect(
      (
        await post('advance', {
          ...verification,
          checks: [{ ...verification.checks[0], passed: false }],
        })
      ).statusCode,
    ).toBe(400);
    const verified = await advance(verification);
    const before = revision(p.consumer);
    await expect(
      h.crew.retryTask(unrelated, p.consumer.id, p.task.id, 'bypass'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    for (const duty of [
      { runId: p.sourceEvent.runId, eventId: p.sourceEvent.id, expectedVersion: 1 },
      { runId: p.consumer.id, eventId: handoff.eventId, expectedVersion: verified.version },
    ]) {
      for (const disposition of ['handled', 'not_required', 'escalated'])
        expect(
          (
            await post('resolve', {
              ...duty,
              key: `blocked-${disposition}`,
              disposition,
              reason: 'reason',
              evidence: ['receipt'],
            })
          ).statusCode,
        ).toBe(409);
    }
    const publicView = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/runs/${p.consumer.id}`,
      headers: { 'x-postbox-actor': 'reader' },
    });
    expect(publicView.body).not.toContain(verification.guidance);
    expect(publicView.body).not.toContain(handoff.id);
    expect(publicView.body).not.toContain(handoff.artifact.patchDigest);

    h.crew.cancel(owner, p.producer.id);
    expect((await post('advance', continueInput(verified, p.consumer))).statusCode).toBe(409);
    const escalated = await advance({ ...advanceBase(verified, 'escalate'), action: 'escalated' });
    expect(escalated.stage).toBe('escalated');
    expect((await query()).followups.find((duty) => duty.id === handoff.eventId)?.status).toBe(
      'needs_owner',
    );
    expect(
      (
        await post('advance', {
          ...advanceBase(escalated, 'publish-after-escalation'),
          action: 'published',
          publishedCommit: published.publication!.publishedCommit,
          patchDigest: handoff.artifact.patchDigest,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await post('resolve', {
          runId: p.sourceEvent.runId,
          eventId: p.sourceEvent.id,
          expectedVersion: 1,
          key: 'blocked-after-escalation',
          disposition: 'not_required',
          reason: 'reason',
          evidence: ['receipt'],
        })
      ).statusCode,
    ).toBe(409);
    const cancellation = { ...advanceBase(escalated, 'cancel'), action: 'cancelled' as const };
    const cancelled = await advance(cancellation);
    expect(await advance(cancellation)).toEqual(cancelled);
    expect(
      (await post('advance', { ...advanceBase(cancelled, 'restart'), action: 'escalated' }))
        .statusCode,
    ).toBe(409);
    expect(reloadTask(p.task)).toEqual(p.task);
    expect(revision(p.consumer)).toBe(before);
    expect((await query()).followups.find((duty) => duty.id === handoff.eventId)?.status).toBe(
      'cancelled',
    );
    const ordinary = await h.crew.retryTask(
      unrelated,
      p.consumer.id,
      p.task.id,
      'independent operator recovery',
    );
    expect(ordinary.attempt).toBe(p.task.attempt + 1);
    expect(h.store.getCrewRun('default', p.consumer.id)?.state).toBe('executing');

    const resolve = {
      runId: p.sourceEvent.runId,
      eventId: p.sourceEvent.id,
      expectedVersion: 1,
      key: 'source-disposition',
      disposition: 'handled',
      reason: 'publication assessed',
      evidence: ['explicit receipt'],
    };
    const done = (await post('resolve', resolve)).json();
    expect(done).toMatchObject({ status: 'handled', version: 2 });
    const oldProof = proof();
    h.clock.advanceMs(60_000);
    expect((await post('resolve', resolve, headers(oldProof))).statusCode).toBe(403);
    const otherTenant = await mcp({ ...owner, tenantId: 'foreign-tenant' });
    expect(
      (await callToolExpectError(otherTenant, 'postbox_crew_resolve_followup', resolve)).code,
    ).toBe('FORBIDDEN');
    expect((await post('resolve', resolve)).json()).toEqual(done);
    expect((await post('resolve', { ...resolve, key: 'stale' })).statusCode).toBe(409);
    expect((await post('resolve', { ...resolve, reason: 'changed payload' })).statusCode).toBe(409);
    const currentProof = proof();
    const existingMember = h.store.listCrewMembers(p.producer.id)[0]!;
    h.store.updateCrewMember({ ...existingMember, bbThreadId: context.threadId });
    expect(() => proof()).toThrow(/current embedded/);
    expect((await post('resolve', resolve, headers(currentProof))).statusCode).toBe(403);
  });

  it('rolls back follow-up, notice, delivery, and observer effects if a review cannot commit', async () => {
    const run = await start('rollback SHIP');
    await plan(run);
    const task = claim(run);
    await h.crew.reportOutcome(caller(run, 'worker'), run.id, task.id, 'completed');
    const startingRevision = revision(run);
    const beforeActivity = h.crew.listActivity(owner, run.id);
    const wakeObserver = vi.spyOn(h.services.wakeup, 'signal');
    const originalDelivery = h.store.insertDelivery.bind(h.store);
    const insert = vi.spyOn(h.store, 'insertDelivery').mockImplementation((delivery) => {
      originalDelivery(delivery);
      throw new Error('simulate delivery failure after insertion');
    });
    await expect(
      h.crew.submitReview(caller(run, 'reviewer'), run.id, task.id, 'SHIP', 'tested'),
    ).rejects.toThrow('simulate delivery failure');
    expect(revision(run)).toBe(startingRevision);
    expect(h.store.listReviewsForTask(task.id)).toEqual([]);
    expect(h.crew.listActivity(owner, run.id)).toEqual(beforeActivity);
    expect(h.store.listInboxForActor('default', owner.actorId, 10)).toEqual([]);
    expect((await query()).followups).toEqual([]);
    expect(h.wake).not.toHaveBeenCalled();
    expect(wakeObserver).not.toHaveBeenCalled();
    insert.mockRestore();
    await h.crew.submitReview(caller(run, 'reviewer'), run.id, task.id, 'SHIP', 'tested');
    expect(h.wake).toHaveBeenCalledOnce();
    expect(wakeObserver).toHaveBeenCalledOnce();
    expect((await query()).followups).toHaveLength(1);
  });

  it('reopens a finite maintenance cycle, advances past failures, and fences a late wake', async () => {
    const run = await start('maintenance fixture');
    await plan(run);
    const lost = new Error('synthetic lost wake response');
    h.wake.mockRejectedValueOnce(lost);
    const task = await ship(run);
    const duty = (await query()).followups[0]!;
    const inbox = await h.services.bus.fetch(owner, 0, 10);
    expect(inbox).toHaveLength(1);
    h.services.bus.ack(owner, [inbox[0]!.message.id]);
    expect(h.wake).toHaveBeenCalledOnce();

    function seedOrigin(index: number) {
      const threadId = `thr_maintenance_${index}`;
      const origin = {
        ...owner,
        actorId: `postbox-supervisor:${threadId}`,
        threadId,
        projectId: context.projectId,
      };
      const runId = `maintenance-${index}`;
      h.store.appendSupervisionRecord({ kind: 'origin', key: runId, origin, runId });
      h.store.appendSupervisionRecord({
        kind: 'event',
        key: runId,
        origin,
        runId,
        event: { ...duty, id: runId, runId, taskId: `${runId}:task` },
      });
    }
    for (let index = 1; index <= 101; index++) seedOrigin(index);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    h.wake.mockClear();
    const records = h.store.listSupervisionRecords.bind(h.store);
    const inspect = vi
      .spyOn(h.store, 'listSupervisionRecords')
      .mockImplementation((tenant, filter) => {
        if ('origin' in filter && filter.origin.threadId === 'thr_maintenance_1') throw lost;
        return records(tenant, filter);
      });
    h.crew.supervision.startMaintenance();
    await settle();
    expect(h.wake).toHaveBeenCalledTimes(99);
    expect(h.wake.mock.calls[0]?.[0]).toBe(context.threadId);
    expect(h.wake.mock.calls.at(-1)?.[0]).toBe('thr_maintenance_99');
    const cursor = h.store.getSupervisionCursor()!;
    expect(cursor.after).toBeLessThan(cursor.through);
    seedOrigin(102);
    vi.advanceTimersByTime(59_999);
    await settle();
    expect(h.wake).toHaveBeenCalledTimes(99);
    inspect.mockRestore();
    const before = h;
    const staleProof = proof();
    before.authority.close();
    before.crew.supervision.stopMaintenance();
    await before.crew.stopReviewRecoveryLoop();
    await before.app.close();
    if (before.store instanceof SqliteStore) before.store.close();
    h = parts(backend === 'sqlite' ? new SqliteStore(join(folder, 'db.sqlite')) : before.store);
    expect(h.store.getSupervisionCursor()).toEqual(cursor);
    expect((await post('query', {}, headers(staleProof))).statusCode).toBe(403);
    expect((await query()).followups).toEqual([duty]);
    expect(h.store.getTask(owner.tenantId, task.id)?.state).toBe('completed');
    expect(await h.services.bus.fetch(owner, 0, 10)).toEqual([]);

    h.crew.supervision.startMaintenance();
    await settle();
    expect(h.wake.mock.calls.map(([thread]) => thread)).toEqual([
      'thr_maintenance_100',
      'thr_maintenance_101',
    ]);
    expect(h.store.getSupervisionCursor()).toEqual({
      after: cursor.through,
      through: cursor.through,
    });
    let rejectLate!: (error: Error) => void;
    h.wake.mockImplementation((thread) =>
      thread === context.threadId
        ? new Promise((_, reject) => {
            rejectLate = reject;
          })
        : Promise.resolve(),
    );
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(h.wake.mock.calls.filter(([thread]) => thread === context.threadId)).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(h.wake.mock.calls.at(-1)?.[0]).toBe('thr_maintenance_102');
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(h.wake.mock.calls.filter(([thread]) => thread === context.threadId)).toHaveLength(1);

    h.crew.supervision.stopMaintenance();
    const lateRead = vi.spyOn(h.store, 'listSupervisionRecords');
    const lateMemberRead = vi.spyOn(h.store, 'getCrewMemberByThreadId');
    const sent = h.wake.mock.calls.length;
    rejectLate(lost);
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(h.wake).toHaveBeenCalledTimes(sent);
    expect(lateRead).not.toHaveBeenCalled();
    expect(lateMemberRead).not.toHaveBeenCalled();
  });

  it('suppresses a queued SDK wake if the target has since become a crew member', async () => {
    const run = await start('origin role change fixture');
    await plan(run);
    const task = claim(run);
    await h.crew.reportOutcome(caller(run, 'worker'), run.id, task.id, 'completed');
    const reviewer = member(run, 'reviewer');
    const saved = h.crew.submitReview(
      { ...owner, actorId: reviewer.id },
      run.id,
      task.id,
      'SHIP',
      'fixture review',
    );
    const latest = h.store.getCrewMember(owner.tenantId, reviewer.id)!;
    h.store.updateCrewMember({ ...latest, bbThreadId: context.threadId });
    await saved;
    await settle();
    expect(h.wake).not.toHaveBeenCalled();
    expect(h.store.listInboxForActor(owner.tenantId, owner.actorId, 10)).toHaveLength(1);
    expect(() => proof()).toThrow(/current embedded/);
  });

  it('rolls back retry, resume and postcommit effects when the continuation receipt fails', async () => {
    const p = await pair();
    const verified = await verify(await link(p));
    await settle();
    const original = h.store.appendSupervisionRecord.bind(h.store);
    const append = vi.spyOn(h.store, 'appendSupervisionRecord').mockImplementation((record) => {
      original(record);
      if (
        record.kind === 'command' &&
        record.operation === 'advance' &&
        record.input.action === 'continued'
      )
        throw new Error('injected continuation receipt failure');
    });
    const command = continueInput(verified, p.consumer);
    const oldWakes = h.waker.wakes.length;
    const oldActivity = h.crew.listActivity(owner, p.consumer.id);
    expect(() => h.crew.supervision.advance(owner, proof(), command)).toThrow(
      'injected continuation receipt failure',
    );
    expect(reloadTask(p.task)).toEqual(p.task);
    expect(revision(p.consumer)).toBe(command.expectedConsumerRevision);
    expect(h.store.getCrewRun('default', p.consumer.id)?.state).toBe('paused');
    expect(h.crew.listActivity(owner, p.consumer.id)).toEqual(oldActivity);
    expect(h.waker.wakes.length).toBe(oldWakes);
    expect((await query()).handoffs[0]?.stage).toBe('verified');
    append.mockRestore();

    const readRoster = h.store.listCrewMembers.bind(h.store);
    let failRead = true;
    vi.spyOn(h.store, 'listCrewMembers').mockImplementation((runId) => {
      if (runId === p.consumer.id && failRead) {
        failRead = false;
        throw new Error('injected postcommit roster failure');
      }
      return readRoster(runId);
    });
    const result = await advance(command);
    expect(result.stage).toBe('continued');
    expect(reloadTask(p.task).attempt).toBe(p.task.attempt + 1);
    expect(await advance(command)).toEqual(result);
  });

  it('records an explicit pause over an automatic pause and vetoes stale continuation without mutation', async () => {
    const p = await pair();
    const verified = await verify(await link(p));
    const stale = continueInput(verified, p.consumer);
    h.crew.pause(unrelated, p.consumer.id);
    expect(revision(p.consumer)).toBeGreaterThan(stale.expectedConsumerRevision);
    expect((await post('advance', stale)).statusCode).toBe(409);
    const fresh = await post('advance', continueInput(verified, p.consumer));
    expect(fresh.statusCode).toBe(409);
    expect(fresh.json().message).toContain('manual pause');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect((await query()).handoffs[0]?.stage).toBe('verified');
  });

  it('links a previously handled SHIP, protects both duties, and admits a new link only after cancellation', async () => {
    const p = await pair();
    const scope = { runId: p.producer.id, eventId: p.sourceEvent.id };
    const disposition = {
      ...scope,
      key: 'handled-before-link',
      expectedVersion: 1,
      disposition: 'handled',
      reason: 'review assessed earlier',
      evidence: ['initial assessment'],
    };
    const resolved = await post('resolve', disposition);
    expect(resolved.statusCode).toBe(200);
    const oldDuty = resolved.json<FollowupView>();
    expect(oldDuty).toMatchObject({ version: 2, status: 'handled' });
    const pinned = { ...linkInput(p), expectedSourceEventVersion: oldDuty.version };
    const handoff = await link(p, pinned);
    expect((await post('resolve', disposition)).json()).toEqual(oldDuty);
    for (const choice of ['handled', 'not_required', 'escalated']) {
      const blocked = await post('resolve', {
        ...disposition,
        key: choice,
        expectedVersion: 2,
        disposition: choice,
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().message).toContain('active handoff');
    }
    const cancelled = await advance({
      ...advanceBase(handoff, 'cancel-old-link'),
      action: 'cancelled',
    });
    expect(cancelled.stage).toBe('cancelled');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect((await query()).followups.find((item) => item.id === p.sourceEvent.id)).toEqual(oldDuty);
    const replacement = await link(p, { ...pinned, key: 'replacement-link' });
    expect(replacement.id).not.toBe(handoff.id);
    expect(replacement.eventId).not.toBe(handoff.eventId);
    expect((await query()).handoffs.map(({ stage }) => stage)).toEqual(['cancelled', 'open']);
  });

  it('vetoes automatic resume while another sibling remains parked', async () => {
    const p = await pair([
      { id: 'a', description: 'consumer' },
      { id: 'b', description: 'sibling' },
    ]);
    const sibling = await park(p.consumer);
    const verified = await verify(await link(p));
    const blocked = await post('advance', continueInput(verified, p.consumer));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().message).toContain('automatic resume');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect(reloadTask(sibling)).toEqual(sibling);
    expect(h.store.getCrewRun(owner.tenantId, p.consumer.id)?.state).toBe('paused');
  });

  it('vetoes 028 coordination and graph amendments while the linked task stays parked', async () => {
    const p = await pair([
      { id: 'a', description: 'consumer' },
      { id: 'b', description: 'related work' },
    ]);
    const verified = await verify(await link(p));
    const request = {
      key: 'coordination',
      affectedTaskIds: [p.task.id],
      scopeRationale: 'same scope',
      reason: 'another prerequisite',
      references: [],
      evidence: [],
      requiresDecision: true,
    };
    await expect(h.crew.requestChange(owner, p.consumer.id, request)).resolves.toMatchObject({
      status: 'needs_decision',
    });
    const blocked = await post('advance', continueInput(verified, p.consumer));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().message).toContain('unresolved coordination');
    await h.crew.decideChange(owner, p.consumer.id, request.key, {
      key: 'authorized-coordination',
      expectedRevision: revision(p.consumer),
      decision: 'authorize',
      guidance: 'use new prerequisite',
      affectedTaskIds: [p.task.id],
    });
    await expect(
      h.crew.amendGraph(caller(p.consumer, 'planner'), p.consumer.id, {
        key: 'blocked-amendment',
        requestId: request.key,
        expectedRevision: revision(p.consumer),
        assessment: { rationale: 'authorized scope', inScope: true },
        tasks: [],
        edges: [{ taskId: p.task.id, dependsOn: `${p.consumer.id}:b` }],
      }),
    ).rejects.toThrow('active owned handoff');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect((await query()).handoffs[0]?.stage).toBe('verified');
  });

  it('refuses a verified continuation without current SHIP for every consumer prerequisite', async () => {
    const setup = await pair(
      [
        { id: 'a', description: 'prerequisite' },
        { id: 'b', description: 'consumer', dependsOn: ['a'] },
      ],
      undefined,
      false,
    );
    const prerequisite = await ship(setup.consumer);
    const p = { ...setup, task: await park(setup.consumer) };
    const verified = await verify(await link(p));
    // Simulate a persisted dependency whose earlier SHIP belongs to another attempt.
    const current = reloadTask(prerequisite);
    h.store.updateTask({ ...current, attempt: current.attempt + 1 });
    const blocked = await post('advance', continueInput(verified, p.consumer));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().message).toContain('current-attempt SHIP');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect((await query()).handoffs[0]?.stage).toBe('verified');
  });

  it('blocks automatic resume for an unrelated owner decision and refuses UNKNOWN dispatch', async () => {
    const p = await pair([
      { id: 'a', description: 'consumer' },
      { id: 'b', description: 'downstream', dependsOn: ['a'] },
    ]);
    const verified = await verify(await link(p));
    const downstream = `${p.consumer.id}:b`;
    const request = {
      key: 'unrelated-owner-decision',
      affectedTaskIds: [downstream],
      scopeRationale: 'existing scope',
      reason: 'needs a separate owner decision',
      references: [],
      evidence: [],
      requiresDecision: true,
    };
    await expect(h.crew.requestChange(owner, p.consumer.id, request)).resolves.toMatchObject({
      status: 'needs_decision',
    });
    const veto = await post('advance', continueInput(verified, p.consumer));
    expect(veto.statusCode).toBe(409);
    expect(veto.json().message).toContain('automatic resume');
    await h.crew.decideChange(owner, p.consumer.id, request.key, {
      key: 'decline-unrelated-change',
      expectedRevision: revision(p.consumer),
      decision: 'decline',
      guidance: 'keep original scope',
      affectedTaskIds: [downstream],
    });
    const spawn = vi
      .spyOn(h.spawner, 'spawn')
      .mockRejectedValueOnce(new SpawnFailure('unknown', 'synthetic coordinator lost response'));
    await expect(
      h.crew.requestChange(owner, p.consumer.id, {
        ...request,
        key: 'unrelated-technical-request',
        requiresDecision: false,
      }),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(spawn).toHaveBeenCalledOnce();
    expect((await query()).runs.find(({ id }) => id === p.consumer.id)?.unknownDispatch).toBe(true);
    const unknown = await post('advance', continueInput(verified, p.consumer));
    expect(unknown.statusCode).toBe(409);
    expect(unknown.json().message).toContain('unresolved coordination or dispatch');
    expect(reloadTask(p.task)).toEqual(p.task);
    expect((await query()).handoffs[0]?.stage).toBe('verified');
  });

  it('fences an unknown initial dispatch and exposes its original run only to the proved owner', async () => {
    const spawn = vi
      .spyOn(h.spawner, 'spawn')
      .mockRejectedValueOnce(new SpawnFailure('unknown', 'lost synthetic response'));
    await expect(start('UNKNOWN fixture')).rejects.toMatchObject({ code: 'CONFLICT' });
    const only = await query();
    expect(only.runs).toEqual([
      expect.objectContaining({ unknownDispatch: true, state: 'failed' }),
    ]);
    await expect(start('duplicate fixture')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(spawn).toHaveBeenCalledOnce();
    expect(h.store.listCrewRuns('default')).toHaveLength(1);
    const other = { ...context, threadId: 'thr_other' };
    const response = await post(
      'query',
      {},
      headers(h.authority.issue(other), 'postbox-supervisor:thr_other'),
    );
    expect(response.json<QueryResult>().runs).toEqual([]);
  });

  it('retains operator cancellation when the supervised planner returns UNKNOWN late', async () => {
    const error = new SpawnFailure('unknown', 'late synthetic launch response');
    let rejectSpawn!: (reason: Error) => void;
    const pendingSpawn = new Promise<never>((_, reject) => {
      rejectSpawn = reject;
    });
    const spawn = vi.spyOn(h.spawner, 'spawn').mockReturnValueOnce(pendingSpawn);
    const result = start('cancel while native response is pending');
    const rejected = expect(result).rejects.toMatchObject({ code: 'CONFLICT' });
    await settle();
    const pending = (await query()).runs[0]!;
    expect(pending.state).toBe('planning');
    expect(spawn).toHaveBeenCalledOnce();
    h.crew.cancel(owner, pending.id);
    rejectSpawn(error);
    await rejected;
    expect((await query()).runs[0]).toMatchObject({
      id: pending.id,
      state: 'stopped',
      unknownDispatch: true,
    });
    expect(h.store.getCrewRun(owner.tenantId, pending.id)?.summary).toEqual({
      reason: 'cancelled',
    });
  });

  it('rejects forged, expired and resolver-mismatched from-thread starts before writes', async () => {
    const path = '/v1/crew/runs/from-thread';
    const payload = {
      threadId: context.threadId,
      brief: 'offline authority race',
      supervision: 'required',
    };
    const incoming = (auth: ReturnType<typeof headers>, body = payload) =>
      h.app.inject({ method: 'POST', url: path, headers: auth, payload: body });
    const resolver = vi.fn(async () => ({ repoPath: folder, projectId: context.projectId }));
    h.services.threadResolver = { resolve: resolver };
    expect((await incoming(headers('forged'))).statusCode).toBe(403);
    expect((await incoming(headers(), { ...payload, threadId: 'thr_forged' })).statusCode).toBe(
      403,
    );
    expect(resolver).not.toHaveBeenCalled();
    resolver.mockImplementationOnce(async () => {
      h.clock.advanceMs(60_000);
      return { repoPath: folder, projectId: context.projectId };
    });
    expect((await incoming(headers())).statusCode).toBe(403);
    resolver.mockResolvedValueOnce({ repoPath: folder, projectId: 'foreign' });
    expect((await incoming(headers())).statusCode).toBe(403);
    expect(h.store.getActor(owner.tenantId, owner.actorId)).toBeUndefined();
    expect(h.store.listCrewRuns(owner.tenantId)).toEqual([]);

    const readConfig = h.services.projectConfig.read.bind(h.services.projectConfig);
    vi.spyOn(h.services.projectConfig, 'read').mockImplementationOnce((repoPath) => {
      h.clock.advanceMs(60_000);
      return readConfig(repoPath);
    });
    expect((await incoming(headers())).statusCode).toBe(403);
    expect(h.store.listCrewRuns(owner.tenantId)).toEqual([]);

    const startResponse = await incoming(headers());
    expect(startResponse.json()).toMatchObject({ supervision: 'supervised' });
    const unbound = await incoming(headers(), { ...payload, supervision: 'off' });
    expect(unbound.json()).toMatchObject({
      supervision: 'unbound',
      supervisionReason: 'supervision_off',
    });
    const result = await query();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.id).toBe(startResponse.json().id);
  });

  it('refuses a valid local origin proof over multi-user bearer HTTP and MCP', async () => {
    const multi = parts(h.store, loadConfig({ AUTH_MODE: 'multi' }), h.clock);
    try {
      const now = h.clock.now().toISOString();
      const token = 'disposable-fixture-bearer';
      h.store.insertActor({
        id: owner.actorId,
        tenantId: owner.tenantId,
        kind: 'agent',
        displayName: 'fixture',
        createdAt: now,
      });
      h.store.insertCredential({
        id: 'fixture-credential',
        ...owner,
        tokenHash: hashToken(token),
        createdAt: now,
        revokedAt: null,
      });
      const actualProof = multi.authority.issue(context);
      const auth = { ...headers(actualProof), authorization: `Bearer ${token}` };
      const payload = {
        brief: 'must refuse',
        supervision: 'required',
        workingContext: { repoPath: folder, bbProject: context.projectId },
      };
      expect(
        (await multi.app.inject({ method: 'POST', url: '/v1/crew/runs', headers: auth, payload }))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await multi.app.inject({
            method: 'POST',
            url: '/v1/crew/runs',
            headers: auth,
            payload: { ...payload, supervision: 'auto' },
          })
        ).statusCode,
      ).toBe(403);
      const server = createMcpServer(multi.services, { ...owner, supervisorProof: actualProof });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'multi-fixture', version: '1.0.0' });
      clients.push(client);
      await client.connect(clientTransport);
      expect((await callToolExpectError(client, 'postbox_crew_start', payload)).code).toBe(
        'FORBIDDEN',
      );
      expect(h.store.listCrewRuns(owner.tenantId)).toEqual([]);
      expect(multi.spawner.requests).toEqual([]);
    } finally {
      multi.crew.supervision.stopMaintenance();
      multi.authority.close();
      await multi.app.close();
    }
  });
  it.each(['http', 'mcp'] as const)(
    'ignores superseded cap history after operator recovery while preserving the current cap veto over %s',
    async (transport) => {
      const producer = await start('superseded cap producer');
      await plan(producer);
      const source = await ship(producer);
      const sourceEvent = (await query()).followups.find(
        (event) => event.runId === producer.id && event.kind === 'ship',
      )!;
      const consumer = await start('superseded cap consumer', folder, { reviewIterationCap: 1 });
      await plan(consumer);
      const initial = claim(consumer);
      await h.crew.reportOutcome(
        caller(consumer, 'worker'),
        consumer.id,
        initial.id,
        'completed',
        undefined,
        undefined,
        initial.attempt,
      );
      await h.crew.submitReview(
        caller(consumer, 'reviewer'),
        consumer.id,
        initial.id,
        'NEEDS_WORK',
        'correct the capped attempt',
        initial.attempt,
      );
      const capped = reloadTask(initial);
      const client = transport === 'mcp' ? await mcp() : undefined;
      const cappedInput = linkInput({ producer, consumer, source, sourceEvent, task: capped });
      if (client)
        expect(
          (await callToolExpectError(client, 'postbox_crew_link_handoff', cappedInput)).code,
        ).toBe('CONFLICT');
      else expect((await post('handoffs', cappedInput)).statusCode).toBe(409);
      const recovered = await h.crew.retryTask(
        owner,
        consumer.id,
        capped.id,
        'operator resolves the old cap',
      );
      if (h.store.getCrewRun('default', consumer.id)!.state === 'paused')
        await h.crew.resume(owner, consumer.id);
      const active = claim(consumer);
      expect(active.attempt).toBe(recovered.attempt);
      const task = await park(consumer, active);
      const before = h.crew.getRunDetail(owner, consumer.id);
      expect(before.reviewRecoveries).toHaveLength(1);
      expect(before.reviewRecoveries[0]?.status).toBe('superseded');
      expect(before.requests).toEqual([]);
      expect(task).toMatchObject({ state: 'needs_human', claimedBy: null, attempt: 2 });
      const reviews = h.store.listReviewsForTask(task.id);
      const input = linkInput({ producer, consumer, source, sourceEvent, task });
      const linked = client
        ? await callTool<HandoffView>(client, 'postbox_crew_link_handoff', input)
        : await link({ producer, consumer, source, sourceEvent, task }, input);
      expect(linked).toMatchObject({ stage: 'open', consumer: { taskId: task.id, attempt: 2 } });
      expect(reloadTask(task)).toEqual(task);
      expect(h.store.listReviewsForTask(task.id)).toEqual(reviews);
      expect(h.crew.getRunDetail(owner, consumer.id).reviewRecoveries[0]?.status).toBe(
        'superseded',
      );
    },
  );
});
