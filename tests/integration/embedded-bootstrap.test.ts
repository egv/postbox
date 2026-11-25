import { afterEach, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { BusService } from '../../src/services/bus';
import { startEmbeddedEngine } from '../../src/embed';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { OrdinaryConsultationRuntime } from '../../src/domain/ordinary-consultation';
import { BbCliProjectResolver } from '../../src/services/project-resolver';
import { BbCliThreadResolver } from '../../src/services/thread-resolver';
import { SupervisionService } from '../../src/services/supervision';
import { CrewRolesService } from '../../src/services/crew-roles';
import { FakeSpawner } from '../../src/services/spawner';
import { DEFAULT_TENANT } from '../../src/domain/types';
import { WakeupRegistry } from '../../src/services/wakeup';

it.each(['project', 'thread'] as const)(
  'fences late %s resolution before any old-engine Start touches SQLite',
  async (source) => {
    vi.stubEnv('POSTBOX_SPAWNER', 'none');
    const dir = mkdtempSync(join(tmpdir(), 'postbox-crew-resolution-fence-'));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'postbox.db');
    const epoch = new AbortController();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const project = vi
      .spyOn(BbCliProjectResolver.prototype, 'resolve')
      .mockImplementation(async () => {
        enter();
        await hold;
        return 'proj_fixture';
      });
    const thread = vi
      .spyOn(BbCliThreadResolver.prototype, 'resolve')
      .mockImplementation(async () => {
        enter();
        await hold;
        return { repoPath: dir, projectId: 'proj_fixture' };
      });
    const roles = vi.spyOn(CrewRolesService.prototype, 'list');
    const close = vi.spyOn(SqliteStore.prototype, 'close');
    const origin = vi.spyOn(SupervisionService.prototype, 'startOrigin');
    const spawn = vi.spyOn(FakeSpawner.prototype, 'spawn');
    try {
      const engine = await startEmbeddedEngine(path, undefined, undefined, {
        signal: epoch.signal,
      });
      cleanup.push(engine.dispose);
      const fromThread = source === 'thread';
      const pending = fetch(`${engine.baseUrl}/v1/crew/runs${fromThread ? '/from-thread' : ''}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-postbox-actor': 'fixture' },
        signal: epoch.signal,
        body: JSON.stringify({
          brief: 'synthetic',
          ...(fromThread ? { threadId: 'thr_fixture' } : { workingContext: { repoPath: dir } }),
        }),
      }).then(
        async (res) => ({ status: res.status, body: await res.text() }),
        () => null,
      );
      await Promise.race([
        entered,
        pending.then((res) => {
          throw new Error(`resolver not reached: ${JSON.stringify(res)}`);
        }),
      ]);
      epoch.abort();
      expect(await pending).toBeNull();
      await engine.dispose();
      expect(close).toHaveBeenCalledOnce();
      roles.mockClear();
      origin.mockClear();
      spawn.mockClear();
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(origin).not.toHaveBeenCalled();
      expect(roles).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      const check = new SqliteStore(path);
      try {
        expect(check.listCrewRuns(DEFAULT_TENANT)).toEqual([]);
      } finally {
        check.close();
      }
    } finally {
      release();
      for (const spy of [project, thread, roles, origin, spawn, close]) spy.mockRestore();
    }
  },
);

it.each(['inbox', 'requests'] as const)(
  'fences detached %s waits after SQLite closes',
  async (kind) => {
    vi.stubEnv('POSTBOX_SPAWNER', 'none');
    const dir = mkdtempSync(join(tmpdir(), 'postbox-bus-wait-fence-'));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'postbox.db'),
      epoch = new AbortController();
    const store = new SqliteStore(path);
    try {
      store.insertActor({
        id: 'recipient',
        tenantId: DEFAULT_TENANT,
        displayName: 'private fixture',
        kind: 'agent',
        createdAt: new Date().toISOString(),
      });
    } finally {
      store.close();
    }
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wait = vi.spyOn(WakeupRegistry.prototype, 'wait').mockImplementation(async () => {
      enter();
      await hold;
    });
    const inbox = vi.spyOn(SqliteStore.prototype, 'listPendingInbox');
    const ack = vi.spyOn(SqliteStore.prototype, 'setDeliveryState');
    const close = vi.spyOn(SqliteStore.prototype, 'close');
    try {
      const engine = await startEmbeddedEngine(path, undefined, undefined, {
        signal: epoch.signal,
      });
      cleanup.push(engine.dispose);
      const pending = fetch(
        `${engine.baseUrl}/v1/${kind === 'inbox' ? 'inbox?wait=30' : 'requests'}`,
        {
          signal: epoch.signal,
          headers: { 'x-postbox-actor': 'sender', 'content-type': 'application/json' },
          ...(kind === 'requests'
            ? {
                method: 'POST',
                body: JSON.stringify({
                  dest: 'recipient',
                  body: { fixture: true },
                  deadlineSeconds: 30,
                }),
              }
            : {}),
        },
      ).then(
        async (res) => ({ status: res.status, body: await res.text() }),
        () => null,
      );
      await Promise.race([
        entered,
        pending.then((res) => {
          throw new Error(`wait not reached: ${JSON.stringify(res)}`);
        }),
      ]);
      epoch.abort();
      expect(await pending).toBeNull();
      await engine.dispose();
      expect(close).toHaveBeenCalledOnce();
      inbox.mockClear();
      ack.mockClear();
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(inbox).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    } finally {
      release();
      for (const spy of [wait, inbox, ack, close]) spy.mockRestore();
    }
  },
);

it('wakes actual embedded inbox timers on epoch revocation without waiting for their deadline', async () => {
  vi.stubEnv('POSTBOX_SPAWNER', 'none');
  const epoch = new AbortController();
  const engine = await startEmbeddedEngine(':memory:', undefined, undefined, {
    signal: epoch.signal,
  });
  cleanup.push(engine.dispose);
  const wait = vi.spyOn(WakeupRegistry.prototype, 'wait');
  try {
    const pending = fetch(`${engine.baseUrl}/v1/inbox?wait=30`, {
      headers: { 'x-postbox-actor': 'fixture' },
      signal: AbortSignal.timeout(1800),
    }).then(
      async (res) => ({ status: res.status, body: await res.json() }),
      () => null,
    );
    await expect.poll(() => wait.mock.calls.length).toBe(1);
    epoch.abort();
    expect(await pending).toMatchObject({ status: 409, body: { code: 'CONFLICT' } });
  } finally {
    wait.mockRestore();
  }
});

it.each(['pre-transaction', 'per-intent'] as const)(
  'fences ordinary Start at %s verification on epoch revocation',
  async (stage) => {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-ordinary-epoch-fence-'));
    cleanup.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });
    const path = join(dir, 'postbox.db');
    const epoch = new AbortController();
    let entered!: () => void;
    const verifying = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const spawn = vi.fn(async () => ({ threadId: 'never-real' }));
    const runtime = {
      hostId: 'test-host',
      async verifyTarget() {
        if (++calls === (stage === 'pre-transaction' ? 2 : 3)) {
          entered();
          await held;
        }
      },
      async catalog() {
        return {
          defaults: { provider: 'fake', model: 'local-fake', reasoningLevel: 'low' },
          providers: [],
        };
      },
      spawn,
      async send() {
        throw new Error('unexpected send');
      },
      async get() {
        throw new Error('unexpected get');
      },
      async output() {
        throw new Error('unexpected output');
      },
      async deleteQueued() {
        throw new Error('unexpected delete');
      },
      async stop() {
        throw new Error('unexpected stop');
      },
    } satisfies OrdinaryConsultationRuntime;
    vi.stubEnv('POSTBOX_SPAWNER', undefined); // no crew operation in this fixture
    const old = await startEmbeddedEngine(path, undefined, runtime, { signal: epoch.signal });
    cleanup.push(old.dispose);
    // The production adapter is separately epoch-fenced; this fixture intentionally doesn't self-fence.
    const raw = (base: string, operation: string, body: unknown, signal?: AbortSignal) =>
      fetch(`${base}/v1/consultations/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-postbox-actor': 'owner' },
        body: JSON.stringify(body),
        signal,
      });
    const call = async (base: string, operation: string, body: unknown) => {
      const result = await raw(base, operation, body);
      expect(result.status).toBe(200);
      return (await result.json()) as { id: string; roster: { status: string }[] };
    };
    const { id } = await call(old.baseUrl, 'prepare', {
      key: 'fixture',
      repoPath: dir,
      mode: 'advisor',
      question: 'bounded question',
      scope: 'fixture',
      options: [],
      ruleOuts: [],
      sources: [{ path: 'brief', identity: 'pinned' }],
    });
    const data = { id, projectId: 'fixture-project', environmentId: 'fixture-env' };
    const pending = raw(
      old.baseUrl,
      'start',
      data,
      stage === 'pre-transaction' ? epoch.signal : undefined,
    );
    await Promise.race([
      verifying,
      pending.then(async (response) => {
        throw new Error(
          `did not hold a reserved intent (${calls} checks): ${response.status} ${await response.clone().text()}`,
        );
      }),
    ]);
    const sql = new SqliteStore(path);
    try {
      if (stage === 'pre-transaction') {
        const transactions = vi.spyOn(SqliteStore.prototype, 'transaction');
        const close = vi.spyOn(SqliteStore.prototype, 'close');
        try {
          const detached = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
          epoch.abort();
          await detached;
          await old.dispose();
          expect(close).toHaveBeenCalledOnce();
          transactions.mockClear();
          release();
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(transactions).not.toHaveBeenCalled();
          expect(sql.getOrdinary(id)).toBeUndefined();
          expect(spawn).not.toHaveBeenCalled();
        } finally {
          transactions.mockRestore();
          close.mockRestore();
        }
        return;
      }
      expect(sql.getOrdinary(id)?.intents.map((i) => i.phase)).toEqual(['reserved']);
      release();
      epoch.abort();
      const response = await pending;
      await response.text();
      expect(spawn).not.toHaveBeenCalled();
      expect(response.status).toBe(409);
      await old.dispose();
      expect(sql.getOrdinary(id)?.intents.map((i) => i.phase)).toEqual(['not_started']);
      expect(sql.getOrdinary(id)?.controller).toBeNull();
      const successor = await startEmbeddedEngine(path, undefined, runtime);
      cleanup.push(successor.dispose);
      expect((await call(successor.baseUrl, 'start', data)).roster.map((s) => s.status)).toEqual([
        'not_started',
      ]);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      sql.close();
      release();
    }
  },
);

it.each(['never completed', 'completed after revocation'] as const)(
  'bounds old HTTP teardown with a POST body %s',
  async (mode) => {
    vi.stubEnv('POSTBOX_SPAWNER', 'none');
    const dir = mkdtempSync(join(tmpdir(), 'postbox-body-fence-'));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'postbox.db');
    const seed = new SqliteStore(path);
    try {
      seed.insertActor({
        id: 'recipient',
        tenantId: DEFAULT_TENANT,
        displayName: 'private fixture',
        kind: 'agent',
        createdAt: new Date().toISOString(),
      });
    } finally {
      seed.close();
    }
    const epoch = new AbortController();
    const old = await startEmbeddedEngine(path, undefined, undefined, { signal: epoch.signal });
    cleanup.push(old.dispose);
    const body = JSON.stringify({ destKind: 'actor', dest: 'recipient', body: { fixture: true } });
    const url = new URL('/v1/messages', old.baseUrl);
    const req = httpRequest(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-postbox-actor': 'sender',
        expect: '100-continue',
        connection: 'close',
      },
    });
    const result = new Promise<number | null>((resolve) => {
      req.on('error', () => resolve(null));
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? null);
      });
    });
    const accepted = once(req, 'continue');
    req.flushHeaders();
    const send = vi.spyOn(BusService.prototype, 'send');
    let disposed = false,
      deadline: NodeJS.Timeout | undefined;
    try {
      await accepted;
      await new Promise<void>((resolve, reject) =>
        req.write(body.slice(0, 5), (error) => (error ? reject(error) : resolve())),
      );
      // Give the server a turn to enter its parser with the incomplete body.
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      epoch.abort();
      if (mode === 'completed after revocation') {
        req.end(body.slice(5));
        expect(await result).toBe(503);
      }
      const disposal = old.dispose().then(() => {
        disposed = true;
      });
      await Promise.race([
        disposal,
        new Promise<void>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error('held body prevented bounded teardown')),
            1100,
          );
        }),
      ]);
      if (mode === 'never completed') expect(await result).toBeNull();
      expect(send).not.toHaveBeenCalled();
      const successor = await startEmbeddedEngine(path);
      cleanup.push(successor.dispose);
      const inbox = await fetch(`${successor.baseUrl}/v1/inbox`, {
        headers: { 'x-postbox-actor': 'recipient' },
      });
      expect(inbox.status).toBe(200);
      expect(await inbox.json()).toEqual({ deliveries: [] });
    } finally {
      clearTimeout(deadline);
      req.destroy();
      if (!disposed) await old.dispose();
      send.mockRestore();
    }
  },
);

it('fences a committed approval in the same turn as service abort', async () => {
  vi.stubEnv('POSTBOX_SPAWNER', 'none');
  const dir = mkdtempSync(join(tmpdir(), 'postbox-approval-fence-'));
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'postbox.db');
  const epoch = new AbortController();
  const engine = await startEmbeddedEngine(path, undefined, undefined, { signal: epoch.signal });
  cleanup.push(engine.dispose);
  const store = new SqliteStore(path);
  cleanup.push(async () => store.close());
  const projectId = 'proj_fixture';
  const threadId = 'thr_owner';
  const request = async (
    url: string,
    status: number,
    body?: unknown,
    actor = threadId,
    method = body ? 'POST' : 'GET',
  ) => {
    const response = await fetch(`${engine.baseUrl}/v1${url}`, {
      method,
      headers: {
        'x-postbox-actor': actor,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    expect(response.status).toBe(status);
    return (await response.json()) as { id: string };
  };
  const { id: runId } = await request('/crew/runs', 201, {
    brief: 'fixture',
    workingContext: { repoPath: dir, bbProject: projectId },
  });
  const run = `/crew/runs/${runId}`;
  const actor = (role: string) => store.listCrewMembers(runId).find((m) => m.role === role)!.id;
  await request(
    `${run}/plan`,
    200,
    { tasks: [{ id: 'work', description: 'synthetic' }] },
    actor('planner'),
    'PUT',
  );
  const { id } = await request(`${run}/tasks/claim`, 200, undefined, actor('worker'), 'POST');
  await request(
    `${run}/tasks/${encodeURIComponent(id)}/outcome`,
    200,
    { outcome: 'failed', expectedAttempt: 0 },
    actor('worker'),
  );
  const failureId = store.listCrewActivity(runId).find((e) => e.kind === 'task_failed')!.id;
  const command = {
    projectId,
    threadId,
    runId,
    taskKey: 'work',
    attempt: 0,
    failureId,
    reason: 'fixture scope',
  };
  const members = store.listCrewMembers(runId);
  expect(engine.continueApproval(command)).toBe('recorded');
  epoch.abort();
  await Promise.resolve();
  await engine.dispose();
  expect(store.listCrewMembers(runId)).toEqual(members);
  const successor = await startEmbeddedEngine(path);
  cleanup.push(successor.dispose);
  expect(successor.continueApproval(command)).toBe('alreadyConsumed');
  expect(store.listCrewActivity(runId).filter((e) => e.kind === 'task_reopened')).toHaveLength(1);
  expect(store.listCrewMembers(runId)).toEqual(members);
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  [' 32 ', 32],
  ['256', 256],
  ['32junk', 16],
  ['257', 16],
  ['-1', 16],
])('inherits a verified immutable embedded baseline from %j', async (env, expected) => {
  vi.stubEnv('POSTBOX_SPAWNER', 'none');
  vi.stubEnv('POSTBOX_MAX_WORKERS', env);
  const engine = await startEmbeddedEngine(':memory:', undefined, undefined, {
    memberLimit: 40,
    deferActivation: true,
  });
  cleanup.push(engine.dispose);
  const runs = () =>
    fetch(`${engine.baseUrl}/v1/crew/runs`, { headers: { 'x-postbox-actor': 'fixture' } });
  expect((await runs()).status).toBe(503);
  expect(engine.getGlobalMemberLimit()).toBe(40);
  engine.activate(0);
  expect(engine.getGlobalMemberLimit()).toBe(expected);
  expect((await runs()).status).toBe(200);
  vi.stubEnv('POSTBOX_MAX_WORKERS', '64');
  await engine.setGlobalMemberLimit(40);
  await engine.setGlobalMemberLimit(0);
  expect(engine.getGlobalMemberLimit()).toBe(expected);
});
