import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { Caller } from '../../src/domain/types';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeWaker } from '../helpers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server';
import { callToolExpectError } from '../contract/harness';

const operator: Caller = { tenantId: 'default', actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: 'default', actorId });
const close: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const done of close.splice(0).reverse()) await done();
});

async function setup(backend: string, databasePath = ':memory:') {
  const store = backend === 'memory' ? new MemoryStore() : new SqliteStore(databasePath);
  const clock = new FakeClock();
  const waker = new FakeWaker();
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    clock,
    new FakeSpawner(),
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  await app.ready();
  close.push(() => app.close());
  const run = await services.crew.start(operator, {
    brief: 'integration',
    workingContext: { repoPath: '/tmp/postbox-024-synthetic' },
    config: { workerConcurrency: 2 },
  });
  const member = (role: string) =>
    store
      .listCrewMembers(run.id)
      .find((m) => m.role === role && m.state !== 'dead' && m.state !== 'finished') ??
    store.listCrewMembers(run.id).find((m) => m.role === role)!;
  await services.crew.submitPlan(caller(member('planner').id), run.id, [
    { id: 'a', description: 'Original' },
    { id: 'b', description: 'Dependent', dependsOn: ['a'] },
    { id: 'c', description: 'Independent' },
  ]);
  return { store, services, app, run, member, clock, waker };
}

describe.each(['memory', 'sqlite'])('combined atomic integration (%s)', (backend) => {
  it.each(['planner', 'worker', 'reviewer'])(
    'rejects %s retry writes and operator-envelope replay through HTTP and MCP',
    async (role) => {
      const { store, services, app, run, member, waker } = await setup(backend);
      const worker = member('worker');
      const task = services.crew.claimTask(caller(worker.id), run.id)!;
      await services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'failed');
      const identity = caller(member(role).id);
      const server = createMcpServer(services, identity);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'retry-authority', version: '0.0.0' });
      await client.connect(clientTransport);
      close.push(() => client.close());
      const command = {
        key: 'operator-retry',
        expectedRevision: store.getCrewRevision('default', run.id),
      };
      const body = {
        guidance: 'Operator guidance',
        description: 'Operator description',
        ...command,
      };
      const snapshot = () =>
        structuredClone({
          task: store.getTask('default', task.id),
          revision: store.getCrewRevision('default', run.id),
          activity: store.listCrewActivity(run.id),
          records: store.listCrewRecords('default', run.id),
          members: store.listCrewMembers(run.id),
          reservations: store.listHeldReservations('default'),
          wakes: waker.wakes,
        });
      async function denied() {
        const before = snapshot();
        const response = await app.inject({
          method: 'POST',
          url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/retry`,
          headers: { 'x-postbox-actor': identity.actorId },
          payload: body,
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: 'FORBIDDEN' });
        expect(snapshot()).toEqual(before);
        expect(
          await callToolExpectError(client, 'postbox_crew_retry_task', {
            crewRunId: run.id,
            taskId: task.id,
            ...body,
          }),
        ).toMatchObject({ code: 'FORBIDDEN' });
        expect(snapshot()).toEqual(before);
      }
      await denied();
      await services.crew.retryTask(
        operator,
        run.id,
        task.id,
        body.guidance,
        body.description,
        command,
      );
      await denied();
    },
  );
  it('rolls back caught inner writes, revision, records and callbacks while committing outer work', async () => {
    const { store, run } = await setup(backend);
    const before = store.getCrewRevision('default', run.id);
    const events: string[] = [];
    store.transaction(() => {
      store.updateCrewRun({ ...store.getCrewRun('default', run.id)!, brief: 'outer' });
      store.afterCommit(() => events.push('first'));
      try {
        store.transaction(() => {
          store.updateCrewRun({ ...store.getCrewRun('default', run.id)!, brief: 'inner' });
          store.putCrewRecord({
            tenantId: 'default',
            crewRunId: run.id,
            kind: 'request',
            key: 'inner',
            payload: {},
            result: {},
          });
          store.afterCommit(() => events.push('rolled back'));
          throw new Error('inner failure');
        });
      } catch {
        /* outer work intentionally continues after a savepoint failure */
      }
      expect(store.getCrewRun('default', run.id)!.brief).toBe('outer');
      expect(store.listCrewRecords('default', run.id)).toEqual([]);
      expect(store.getCrewRevision('default', run.id)).toBe(before + 1);
      store.afterCommit(() => events.push('second'));
      expect(events).toEqual([]);
    });
    expect(events).toEqual(['first', 'second']);
  });

  it('delivers FIFO post-commit observers with reentrant commits and isolates observer exceptions', async () => {
    const { store, run } = await setup(backend);
    const events: string[] = [];
    const observed: string[] = [];
    store.transaction(() => {
      store.updateCrewRun({ ...store.getCrewRun('default', run.id)!, brief: 'committed' });
      store.afterCommit(() => {
        observed.push(store.getCrewRun('default', run.id)!.brief);
        events.push('one');
        store.transaction(() => store.afterCommit(() => events.push('reentrant')));
        throw new Error('observer failure must not become transaction failure');
      });
      store.afterCommit(() => events.push('two'));
    });
    expect(events).toEqual(['one', 'two', 'reentrant']);
    expect(observed).toEqual(['committed']);
    expect(store.getCrewRun('default', run.id)!.brief).toBe('committed');
  });

  it('discards outer callbacks and prevents delayed thenable mutation after rollback', async () => {
    const { store, run } = await setup(backend);
    const original = store.getCrewRun('default', run.id)!;
    const revision = store.getCrewRevision('default', run.id);
    const listener = vi.fn();
    let delayed: Promise<unknown> = Promise.resolve();
    const invalid = (() => {
      store.updateCrewRun({ ...original, brief: 'invalid' });
      store.afterCommit(listener);
      delayed = Promise.resolve().then(() =>
        store.updateCrewRun({ ...original, brief: 'escaped' }),
      );
      void delayed.catch(() => undefined);
      return delayed;
    }) as unknown as () => void;
    expect(() => store.transaction(invalid)).toThrow();
    await expect(delayed).rejects.toThrow();
    expect(listener).not.toHaveBeenCalled();
    expect(store.getCrewRun('default', run.id)).toEqual(original);
    expect(store.getCrewRevision('default', run.id)).toBe(revision);
  });

  it('signals service activity only after commit and never after rolled-back activity', async () => {
    const { store, services, run } = await setup(backend);
    const revisions: number[] = [];
    const off = services.crew.onActivity(() =>
      revisions.push(store.getCrewRevision('default', run.id)),
    );
    close.push(off);
    const initial = store.getCrewRevision('default', run.id);
    expect(() =>
      store.transaction(() => {
        services.crew.steer(operator, run.id, 'must roll back');
        expect(revisions).toEqual([]);
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(revisions).toEqual([]);
    expect(store.getCrewRevision('default', run.id)).toBe(initial);
    services.crew.steer(operator, run.id, 'committed guidance');
    expect(revisions.length).toBeGreaterThan(0);
  });

  it('replays an unknown retry result before CAS and rejects stale graph requests after retry/territory', async () => {
    const { store, services, app, run, member } = await setup(backend);
    const task = services.crew.claimTask(caller(member('worker').id), run.id)!;
    await services.crew.reportOutcome(caller(member('worker').id), run.id, task.id, 'failed');
    await services.crew.requestChange(operator, run.id, {
      key: 'prereq',
      affectedTaskIds: [`${run.id}:c`],
      scopeRationale: 'same scope',
      reason: 'new dependency',
      references: [],
      evidence: [],
      requiresDecision: false,
    });
    const revision = store.getCrewRevision('default', run.id);
    const input = {
      guidance: 'Retry unchanged accepted scope',
      key: 'retry-one',
      expectedRevision: revision,
    };
    const url = `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/retry`;
    const first = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-postbox-actor': 'operator' },
      payload: input,
    });
    expect(first.statusCode).toBe(200);
    const after = store.getCrewRevision('default', run.id);
    const replay = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-postbox-actor': 'operator' },
      payload: input,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(store.getCrewRevision('default', run.id)).toBe(after);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { 'x-postbox-actor': 'operator' },
          payload: { ...input, guidance: 'changed' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { 'x-postbox-actor': 'operator' },
          payload: { guidance: 'incomplete', key: 'unpaired' },
        })
      ).statusCode,
    ).toBe(400);
    const patch = {
      key: 'stale',
      expectedRevision: revision,
      requestId: 'prereq',
      assessment: { inScope: true as const, rationale: 'same scope' },
      tasks: [{ id: `${run.id}:design`, description: 'design' }],
      edges: [{ taskId: `${run.id}:c`, dependsOn: `${run.id}:design` }],
    };
    await expect(
      services.crew.amendGraph(caller(member('planner').id), run.id, patch),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    services.crew.setTerritory(caller(member('planner').id), run.id, ['src/']);
    await expect(
      services.crew.amendGraph(caller(member('planner').id), run.id, {
        ...patch,
        key: 'stale-territory',
        expectedRevision: after,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rejects explicit earlier-attempt completion/review after a fresh claim and completion', async () => {
    const { store, services, app, run, member } = await setup(backend);
    const worker = member('worker');
    const task = services.crew.claimTask(caller(worker.id), run.id)!;
    await services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'failed');
    await app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/retry`,
      headers: { 'x-postbox-actor': 'operator' },
      payload: { guidance: 'Retry' },
    });
    await services.crew.resume(operator, run.id);
    const liveWorker = store
      .listCrewMembers(run.id)
      .find((m) => m.role === 'worker' && m.state !== 'finished' && m.state !== 'dead')!;
    const fresh = services.crew.claimTask(caller(liveWorker.id), run.id)!;
    expect(fresh.id).toBe(task.id);
    const path = `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}`;
    const outcome = (attempt: number) =>
      app.inject({
        method: 'POST',
        url: `${path}/outcome`,
        headers: { 'x-postbox-actor': liveWorker.id },
        payload: { outcome: 'completed', expectedAttempt: attempt },
      });
    expect((await outcome(task.attempt)).statusCode).toBe(409);
    expect(store.getTask('default', task.id)!.state).toBe('claimed');
    expect((await outcome(fresh.attempt)).statusCode).toBe(200);
    const reviewer = store
      .listCrewMembers(run.id)
      .find((m) => m.role === 'reviewer' && m.state !== 'finished' && m.state !== 'dead')!;
    const review = (attempt: number) =>
      app.inject({
        method: 'POST',
        url: `${path}/reviews`,
        headers: { 'x-postbox-actor': reviewer.id },
        payload: { decision: 'SHIP', feedback: 'independent', expectedAttempt: attempt },
      });
    expect((await review(task.attempt)).statusCode).toBe(409);
    expect(store.listReviewsForTask(task.id)).toHaveLength(0);
    expect(store.getTask('default', `${run.id}:b`)!.state).toBe('blocked');
    expect((await review(fresh.attempt)).statusCode).toBe(200);
    expect(store.getTask('default', `${run.id}:b`)!.state).toBe('ready');
  });

  it('does not let a manual retry bypass an unresolved owner decision', async () => {
    const { services, store, run, member } = await setup(backend);
    const worker = member('worker');
    const task = services.crew.claimTask(caller(worker.id), run.id)!;
    await services.crew.reportOutcome(caller(worker.id), run.id, task.id, 'failed', {
      kind: 'owner_decision',
      reason: 'Budget authority needed',
      references: ['synthetic-issue'],
      evidence: ['estimate'],
    });
    const before = store.getCrewRevision('default', run.id);
    await expect(
      services.crew.retryTask(operator, run.id, task.id, 'Settled?'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(store.getTask('default', task.id)).toMatchObject({
      state: 'needs_human',
      attempt: task.attempt,
    });
    expect(store.getCrewRevision('default', run.id)).toBe(before);
    expect(services.crew.getRunDetail(operator, run.id).requests[0]?.result.status).toBe(
      'needs_decision',
    );
  });

  it('keeps same-checkout absolute reservations global and distinct worktrees separate', async () => {
    const { services, run, member } = await setup(backend);
    const shared = '/tmp/postbox-024-synthetic/src/same.ts';
    services.reservations.reserve(caller(member('worker').id), shared, run.id);
    expect(() =>
      services.reservations.reserve(caller('other-crew'), shared, 'other-run'),
    ).toThrow();
    expect(
      services.reservations.reserve(
        caller('other-crew'),
        '/tmp/postbox-024-other-worktree/src/same.ts',
        'other-run',
      ).path,
    ).toContain('other-worktree');
  });
});

it('discards post-commit activity on a genuine SQLite deferred-constraint commit failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-024-commit-'));
  close.push(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'synthetic.sqlite');
  const { store, run, services } = await setup('sqlite', file);
  const raw = new Database(file);
  close.push(() => {
    raw.close();
  });
  raw.exec(`CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);
    CREATE TABLE commit_child(parent_id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_at_commit AFTER UPDATE ON crew_run BEGIN INSERT INTO commit_child(parent_id) VALUES (42); END;`);
  const before = store.getCrewRun('default', run.id)!;
  const revision = store.getCrewRevision('default', run.id);
  const notified = vi.fn();
  services.crew.onActivity(notified);
  expect(() =>
    store.transaction(() => {
      store.updateCrewRun({ ...before, brief: 'must roll back at COMMIT' });
      services.crew.steer(operator, run.id, 'must not signal');
      expect(notified).not.toHaveBeenCalled();
    }),
  ).toThrow(/FOREIGN KEY constraint failed/i);
  expect(store.getCrewRun('default', run.id)).toEqual(before);
  expect(store.getCrewRevision('default', run.id)).toBe(revision);
  expect(notified).not.toHaveBeenCalled();
  expect(raw.prepare('SELECT count(*) AS n FROM commit_child').get()).toEqual({ n: 0 });
});

it('adds territory columns to a synthetic pre-015 database and preserves them on reopening', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-024-old-schema-'));
  close.push(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'old-synthetic.sqlite');
  const { run } = await setup('memory');
  const raw = new Database(file);
  raw.exec(`CREATE TABLE crew_run (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, brief TEXT NOT NULL,
    working_context TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
    summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  raw
    .prepare('INSERT INTO crew_run VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      run.id,
      run.tenantId,
      run.brief,
      JSON.stringify(run.workingContext),
      JSON.stringify(run.config),
      run.state,
      null,
      run.createdAt,
      run.updatedAt,
    );
  raw.close();
  const upgraded = new SqliteStore(file);
  try {
    const loaded = upgraded.getCrewRun('default', run.id)!;
    expect(loaded.territory).toEqual([]);
    expect(loaded.territoryUpdated).toBe(false);
    upgraded.updateCrewRun({ ...loaded, territory: ['src/'], territoryUpdated: true });
  } finally {
    upgraded.close();
  }
  const reopened = new SqliteStore(file);
  try {
    expect(reopened.getCrewRun('default', run.id)).toMatchObject({
      territory: ['src/'],
      territoryUpdated: true,
    });
  } finally {
    reopened.close();
  }
});
