import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { createOrdinaryConsultationRuntime } from '../ordinary-consultation-runtime';
const dirs: string[] = [];
const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((h) => h.harness.lifecycle.dispose()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-031-runtime-'));
  dirs.push(dir);
  const host = createFakePluginHost({ pluginId: 'postbox' });
  hosts.push(host);
  const target = {
    projectId: 'p',
    environmentId: 'e',
    engineHostId: 'engine-host',
    canonicalRepoPath: realpathSync(dir),
  };
  host.harness.sdk.stub('environments.get', async () => ({
    id: 'e',
    projectId: 'p',
    hostId: 'engine-host',
    path: dir,
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  return { host, target, runtime: createOrdinaryConsultationRuntime(host.bb, 'engine-host') };
}
it('rejects another host with identical project/path before any catalog or spawn', async () => {
  const { host, target, runtime } = setup();
  host.harness.sdk.stub('environments.get', async () => ({
    id: 'e',
    projectId: 'p',
    hostId: 'other-host',
    path: target.canonicalRepoPath,
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  await expect(runtime.verifyTarget(target, new AbortController().signal)).rejects.toThrow(
    'destination',
  );
  expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toEqual([]);
  expect(host.harness.inspection.sdk.callsTo('providers.list')).toEqual([]);
});
it('refuses fresh SDK work after revocation including when the preceding SDK read ignored abort', async () => {
  const { host, target } = setup();
  const epoch = new AbortController();
  const runtime = createOrdinaryConsultationRuntime(host.bb,'engine-host',epoch.signal);
  let finish!: () => void;
  host.harness.sdk.stub('environments.get', async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { id:'e',projectId:'p',hostId:'engine-host',path:target.canonicalRepoPath,status:'ready',lifecycle:{phase:'active'} };
  });
  const catalog = runtime.catalog(target,new AbortController().signal);
  const catalogRejected = expect(catalog).rejects.toThrow();
  await expect.poll(() => Boolean(finish)).toBe(true);
  finish(); epoch.abort();
  await catalogRejected;
  const spawn = { target,intentId:'intent',seatKey:'a',profile:{provider:'private-fake',model:'stub',reasoningLevel:'low'},prompt:'fixture' };
  for (const attempt of [runtime.spawn(spawn),runtime.send({ target,intentId:'send',threadId:'advisor',prompt:'fixture' }),runtime.stop('advisor'),runtime.deleteQueued('advisor','old-queue')]) await expect(attempt).rejects.toThrow();
  for (const call of ['providers.list','threads.spawn','threads.send','threads.stop','threads.queuedMessages.delete'] as const) expect(host.harness.inspection.sdk.callsTo(call)).toHaveLength(0);
});

it('spawns a fresh visible normal-capability thread into exact environment with pins and no fork', async () => {
  const { host, target, runtime } = setup();
  host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
  await runtime.verifyTarget(target, new AbortController().signal);
  expect(
    await runtime.spawn({
      target,
      intentId: 'intent',
      seatKey: 'a',
      profile: { provider: 'fake-a', model: 'm', reasoningLevel: 'high' },
      prompt: 'same blind problem',
    }),
  ).toEqual({ threadId: 'advisor' });
  expect(host.harness.inspection.sdk.callsTo('threads.spawn')[0]?.[0]).toEqual(
    expect.objectContaining({
      projectId: 'p',
      environment: { type: 'reuse', environmentId: 'e' },
      providerId: 'fake-a',
      model: 'm',
      reasoningLevel: 'high',
      visibility: 'visible',
      parentNotifications: 'off',
      input: [{ type: 'text', text: 'same blind problem', mentions: [] }],
    }),
  );
  expect(host.harness.inspection.sdk.callsTo('threads.fork')).toEqual([]);
});
it('preserves queued identity, deletes only owned row and labels defaults as settings', async () => {
  const { host, target, runtime } = setup();
  host.harness.sdk.stub('threads.send', async () => ({
    ok: true,
    delivery: 'queued',
    queuedMessage: { id: 'owned-queue' },
  }));
  host.harness.sdk.stub('threads.queuedMessages.delete', async () => ({ ok: true }));
  host.harness.sdk.stub('threads.get', async () =>
    makeThreadResponse({
      id: 'advisor',
      projectId: 'p',
      environmentId: 'e',
      status: 'idle',
      runtime: { displayStatus: 'idle' },
      updatedAt: 42,
    }),
  );
  host.harness.sdk.stub('threads.defaultExecutionOptions', async () => ({
    model: 'changed-default',
    reasoningLevel: 'max',
  }));
  expect(
    await runtime.send({
      target,
      threadId: 'advisor',
      intentId: 'pass2',
      prompt: 'only curated claims',
    }),
  ).toEqual({ kind: 'queued', queuedMessageId: 'owned-queue' });
  await runtime.deleteQueued('advisor', 'owned-queue');
  expect(host.harness.inspection.sdk.callsTo('threads.send')[0]?.[0]).toEqual(
    expect.objectContaining({ threadId: 'advisor', mode: 'queue-if-active' }),
  );
  expect(host.harness.inspection.sdk.callsTo('threads.queuedMessages.delete')[0]?.[0]).toEqual({
    threadId: 'advisor',
    queuedMessageId: 'owned-queue',
  });
  expect(await runtime.get('advisor', new AbortController().signal)).toMatchObject({
    state: 'idle',
    updatedAt: '42',
    reportedSettings: { model: 'changed-default', reasoningLevel: 'max' },
  });
});

it('keeps actual SDK discovery reads bounded when another discovery branch rejects', async () => {
  const { host, target, runtime } = setup();
  const release: Array<() => void> = [];
  let pending = 0,
    max = 0,
    entered: (() => void) | undefined;
  host.harness.sdk.stub(
    'providers.list',
    () =>
      new Promise((resolve) => {
        pending++;
        max = Math.max(max, pending);
        release.push(() => {
          pending--;
          resolve([]);
        });
        entered?.();
      }),
  );
  host.harness.sdk.stub('projects.defaultExecutionOptions', async () => {
    throw Error('unavailable defaults');
  });
  const calls: Promise<unknown>[] = [];
  try {
    for (let i = 0; i < 9; i++) {
      const observed = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const call = runtime.catalog(target, new AbortController().signal).catch(() => null);
      calls.push(call);
      await Promise.race([observed, call]);
    }
    expect(max).toBeLessThanOrEqual(8);
  } finally {
    for (const done of release) done();
    await Promise.allSettled(calls);
  }
});
it('treats rejected or empty optional settings as unknown without losing settled host facts', async () => {
  const { host, runtime } = setup();
  host.harness.sdk.stub('threads.get', async () =>
    makeThreadResponse({
      id: 'advisor',
      projectId: 'p',
      environmentId: 'e',
      status: 'idle',
      runtime: { displayStatus: 'idle' },
    }),
  );
  host.harness.sdk.stub('threads.defaultExecutionOptions', async () => ({
    model: '',
    reasoningLevel: '',
  }));
  expect((await runtime.get('advisor', new AbortController().signal)).reportedSettings).toBeNull();
  host.harness.sdk.stub('threads.defaultExecutionOptions', async () => {
    throw Error('optional lookup unavailable');
  });
  expect(await runtime.get('advisor', new AbortController().signal)).toMatchObject({
    state: 'idle',
    reportedSettings: null,
  });
});
it('retains named-roster catalog availability when project defaults are unavailable', async () => {
  const { host, target, runtime } = setup();
  host.harness.sdk.stub('providers.list', async () => [{ id: 'named', available: true }]);
  host.harness.sdk.stub('providers.models', async () => ({ models: [] }));
  host.harness.sdk.stub('projects.defaultExecutionOptions', async () => {
    throw Error('optional defaults unavailable');
  });
  expect(await runtime.catalog(target, new AbortController().signal)).toMatchObject({
    defaults: null,
    providers: [{ providerId: 'named', availability: 'available' }],
  });
});

it('keeps optional hung settings counted and aborted without occupying required settlement slots', async () => {
  const { host, runtime } = setup();
  vi.useFakeTimers();
  const pending: Array<{ signal: AbortSignal; resolve: (value: null) => void }> = [];
  host.harness.sdk.stub('threads.get', async (args: never) =>
    makeThreadResponse({
      id: (args as { threadId: string }).threadId,
      projectId: 'p',
      environmentId: 'e',
      status: 'idle',
      runtime: { displayStatus: 'idle' },
    }),
  );
  host.harness.sdk.stub(
    'threads.defaultExecutionOptions',
    (args: never) =>
      new Promise<null>((resolve) =>
        pending.push({ signal: (args as { signal: AbortSignal }).signal, resolve }),
      ),
  );
  try {
    const pendingViews = [
      runtime.get('a', new AbortController().signal),
      runtime.get('b', new AbortController().signal),
    ];
    await vi.advanceTimersByTimeAsync(251);
    for (const snapshot of await Promise.all(pendingViews))
      expect(snapshot).toMatchObject({ state: 'idle', reportedSettings: null });
    for (const id of ['a', 'c', 'd'])
      expect(
        await runtime.get(id, new AbortController().signal, { includeSettings: false }),
      ).toMatchObject({ state: 'idle', reportedSettings: null });
    expect(pending).toHaveLength(2);
    expect(pending.every((p) => p.signal.aborted)).toBe(true);
    expect(host.harness.inspection.sdk.callsTo('threads.get')).toHaveLength(5);
  } finally {
    for (const p of pending) p.resolve(null);
    await Promise.resolve();
  }
});
it('bounds model discovery fanout and stops discovering after cancellation', async () => {
  const { host, target, runtime } = setup();
  const abort = new AbortController();
  host.harness.sdk.stub('providers.list', async () =>
    Array.from({ length: 20 }, (_, i) => ({ id: 'provider' + i, available: true })),
  );
  host.harness.sdk.stub('projects.defaultExecutionOptions', async () => ({
    providerId: 'provider0',
    model: 'm',
    reasoningLevel: 'low',
  }));
  let release: (value: { models: never[] }) => void = () => {};
  let entered: () => void = () => {};
  const start = new Promise<void>((resolve) => (entered = resolve));
  host.harness.sdk.stub(
    'providers.models',
    () =>
      new Promise<{ models: never[] }>((resolve) => {
        release = resolve;
        entered();
      }),
  );
  const job = runtime.catalog(target, abort.signal).catch(() => null);
  await start;
  expect(host.harness.inspection.sdk.callsTo('providers.models')).toHaveLength(1);
  abort.abort();
  release({ models: [] });
  await job;
  expect(host.harness.inspection.sdk.callsTo('providers.models')).toHaveLength(1);
});

it('drives real start through a different-host rejection then same-host exact environment reuse', async () => {
  const { host, target, runtime } = setup();
  const { buildServices } = await import('../../src/services/container');
  const { loadConfig } = await import('../../src/config/config');
  const { MemoryStore } = await import('../../src/store/memory');
  const { FakeClock } = await import('../../src/domain/clock');
  const { FakeSpawner } = await import('../../src/services/spawner');
  let actualHost = 'other-host';
  host.harness.sdk.stub('environments.get', async () => ({
    id: 'e',
    projectId: 'p',
    hostId: actualHost,
    path: target.canonicalRepoPath,
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  host.harness.sdk.stub('providers.list', async () => []);
  host.harness.sdk.stub('projects.defaultExecutionOptions', async () => ({
    providerId: 'fixture',
    model: 'm',
    reasoningLevel: 'high',
  }));
  host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
  const store = new MemoryStore();
  const service = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    undefined,
    undefined,
    runtime,
  ).consultations;
  try {
    const owner = { tenantId: 'default', actorId: 'owner' };
    const prepared = service.prepare(owner, {
      key: 'destination',
      repoPath: target.canonicalRepoPath,
      mode: 'advisor',
      question: 'q',
      scope: 's',
      options: [],
      ruleOuts: [],
      sources: [{ path: 'source', identity: 'pin' }],
    });
    const request = { id: prepared.id, projectId: 'p', environmentId: 'e' };
    await expect(service.start(owner, request)).rejects.toThrow('destination');
    expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(0);
    expect(host.harness.inspection.sdk.callsTo('providers.list')).toHaveLength(0);
    actualHost = 'engine-host';
    expect((await service.start(owner, request)).roster[0]?.threadId).toBe('advisor');
    expect(host.harness.inspection.sdk.callsTo('threads.spawn')[0]?.[0]).toMatchObject({
      environment: { type: 'reuse', environmentId: 'e' },
    });
  } finally {
    service.dispose();
    store.close();
  }
});

it('skips all unused default and effort lookups for a fully specified named roster', async () => {
  const { host, target, runtime } = setup();
  let release: (value: null) => void = () => {};
  let entered: () => void = () => {};
  const defaultsEntered = new Promise<void>((resolve) => (entered = resolve));
  host.harness.sdk.stub('providers.list', async () => [{ id: 'named', available: true }]);
  host.harness.sdk.stub('providers.models', async () => ({ models: [] }));
  host.harness.sdk.stub('projects.defaultExecutionOptions', () => {
    entered();
    return new Promise<null>((resolve) => (release = resolve));
  });
  const job = runtime.catalog(target, new AbortController().signal, { includeDefaults: false });
  try {
    await Promise.race([job, defaultsEntered]);
    expect(host.harness.inspection.sdk.callsTo('projects.defaultExecutionOptions')).toHaveLength(0);
    expect((await job).providers[0]?.availability).toBe('available');
    expect(host.harness.inspection.sdk.callsTo('providers.models')).toHaveLength(0);
  } finally {
    release(null);
    await job;
  }
});

it('starts an actual named roster without waiting for unrelated hanging project defaults', async () => {
  const { host, target, runtime } = setup();
  const { buildServices } = await import('../../src/services/container');
  const { loadConfig } = await import('../../src/config/config');
  const { MemoryStore } = await import('../../src/store/memory');
  const { FakeClock } = await import('../../src/domain/clock');
  const { FakeSpawner } = await import('../../src/services/spawner');
  mkdirSync(join(target.canonicalRepoPath, '.postbox'));
  writeFileSync(
    join(target.canonicalRepoPath, '.postbox', 'crew.yaml'),
    'consultations:\n  advisors:\n    named:\n      provider: fixture\n      model: m\n      reasoningLevel: low\n  advisor: named\n',
  );
  host.harness.sdk.stub('providers.list', async () => [{ id: 'fixture', available: true }]);
  let release: (value: null) => void = () => {};
  host.harness.sdk.stub(
    'projects.defaultExecutionOptions',
    () => new Promise<null>((resolve) => (release = resolve)),
  );
  host.harness.sdk.stub('providers.models', async () => {
    throw Error('unused effort lookup');
  });
  host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
  const store = new MemoryStore();
  const service = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    undefined,
    undefined,
    runtime,
  ).consultations;
  try {
    const owner = { tenantId: 'default', actorId: 'owner' };
    const prepared = service.prepare(owner, {
      key: 'named',
      repoPath: target.canonicalRepoPath,
      mode: 'advisor',
      question: 'q',
      scope: 's',
      options: [],
      ruleOuts: [],
      sources: [{ path: 'source', identity: 'pin' }],
    });
    const view = await service.start(owner, {
      id: prepared.id,
      projectId: 'p',
      environmentId: 'e',
    });
    expect(view.roster[0]?.profile.reasoningLevel).toBe('low');
    expect(host.harness.inspection.sdk.callsTo('projects.defaultExecutionOptions')).toHaveLength(0);
    expect(host.harness.inspection.sdk.callsTo('providers.models')).toHaveLength(0);
    expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);
  } finally {
    release(null);
    service.dispose();
    store.close();
  }
});

it('starts the remembered fallback when optional effort discovery hangs, aborting only discovery', async () => {
  const { host, target, runtime } = setup();
  vi.useFakeTimers();
  const { buildServices } = await import('../../src/services/container');
  const { loadConfig } = await import('../../src/config/config');
  const { MemoryStore } = await import('../../src/store/memory');
  const { FakeClock } = await import('../../src/domain/clock');
  const { FakeSpawner } = await import('../../src/services/spawner');
  host.harness.sdk.stub('providers.list', async () => [{ id: 'fixture', available: true }]);
  host.harness.sdk.stub('projects.defaultExecutionOptions', async () => ({
    providerId: 'fixture',
    model: 'm',
    reasoningLevel: 'low',
  }));
  let release: (value: { models: never[] }) => void = () => {};
  let entered: () => void = () => {};
  let signal: AbortSignal | undefined;
  let done = false;
  const discovering = new Promise<void>((resolve) => (entered = resolve));
  host.harness.sdk.stub('providers.models', (args: never) => {
    signal = (args as { signal: AbortSignal }).signal;
    entered();
    return new Promise<{ models: never[] }>((resolve) => (release = resolve));
  });
  host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
  const store = new MemoryStore();
  const service = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    undefined,
    undefined,
    runtime,
  ).consultations;
  const owner = { tenantId: 'default', actorId: 'owner' };
  const prepared = service.prepare(owner, {
    key: 'fallback',
    repoPath: target.canonicalRepoPath,
    mode: 'advisor',
    question: 'q',
    scope: 's',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'source', identity: 'pin' }],
  });
  const job = service
    .start(owner, { id: prepared.id, projectId: 'p', environmentId: 'e' })
    .then((view) => {
      done = true;
      return view;
    });
  try {
    await discovering;
    await vi.advanceTimersByTimeAsync(251);
    expect(signal?.aborted).toBe(true);
    const view = await job;
    expect(done).toBe(true);
    expect(view.roster[0]?.profile.reasoningLevel).toBe('low');
    expect(view.diagnostics.join(' ')).toContain('remembered default low');
    expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    release({ models: [] });
    await job;
    await Promise.resolve();
    expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);
    const replay = await service.start(owner, {
      id: prepared.id,
      projectId: 'p',
      environmentId: 'e',
    });
    expect(replay.roster[0]?.profile.reasoningLevel).toBe('low');
    service.dispose();
    store.close();
  }
});

for (const operation of ['start', 'progress'] as const)
  it(
    'preserves required ' +
      operation +
      ' facts with200msleft when optional metadata remains pending',
    async () => {
      const { host, target, runtime } = setup();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      const { buildServices } = await import('../../src/services/container');
      const { loadConfig } = await import('../../src/config/config');
      const { MemoryStore } = await import('../../src/store/memory');
      const { FakeClock } = await import('../../src/domain/clock');
      const { FakeSpawner } = await import('../../src/services/spawner');
      const source = target.canonicalRepoPath;
      if (operation === 'progress') {
        mkdirSync(join(source, '.postbox'));
        writeFileSync(
          join(source, '.postbox', 'crew.yaml'),
          'consultations:\n  advisors:\n    named:\n      provider: fixture\n      model: m\n      reasoningLevel: low\n  advisor: named\n',
        );
      }
      host.harness.sdk.stub('providers.list', async () => [{ id: 'fixture', available: true }]);
      let entered: () => void = () => {};
      const requiredStarted = new Promise<void>((resolve) => (entered = resolve));
      host.harness.sdk.stub(
        'projects.defaultExecutionOptions',
        () =>
          new Promise((resolve) => {
            entered();
            setTimeout(
              () => resolve({ providerId: 'fixture', model: 'm', reasoningLevel: 'low' }),
              4800,
            );
          }),
      );
      let release: (value: unknown) => void = () => {};
      host.harness.sdk.stub(
        'providers.models',
        () => new Promise((resolve) => (release = resolve)),
      );
      host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
      const store = new MemoryStore();
      const service = buildServices(
        loadConfig({ AUTH_MODE: 'local' }),
        store,
        new FakeClock(),
        new FakeSpawner(),
        undefined,
        undefined,
        undefined,
        undefined,
        runtime,
      ).consultations;
      const owner = { tenantId: 'default', actorId: 'owner' };
      const prep = service.prepare(owner, {
        key: operation,
        repoPath: source,
        mode: 'advisor',
        question: 'q',
        scope: 's',
        options: [],
        ruleOuts: [],
        sources: [{ path: 'source', identity: 'pin' }],
      });
      const start = { id: prep.id, projectId: 'p', environmentId: 'e' };
      let job: Promise<{
        view?: import('../../specs/031-advisor-council/ordinary-schemas').OrdinaryExecution;
        error?: unknown;
      }>;
      if (operation === 'start')
        job = service.start(owner, start).then(
          (view) => ({ view }),
          (error) => ({ error }),
        );
      else {
        const started = await service.start(owner, start);
        let gets = 0;
        const facts = () =>
          makeThreadResponse({
            id: 'advisor',
            projectId: 'p',
            environmentId: 'e',
            providerId: 'fixture',
            status: 'idle',
            runtime: { displayStatus: 'idle' },
            updatedAt: 1,
          });
        host.harness.sdk.stub('threads.get', () => {
          gets++;
          if (gets === 1) return facts();
          return new Promise((resolve) => {
            entered();
            setTimeout(() => resolve(facts()), 4800);
          });
        });
        host.harness.sdk.stub(
          'threads.defaultExecutionOptions',
          () => new Promise((resolve) => (release = resolve)),
        );
        host.harness.sdk.stub('threads.output', async () => ({
          output: JSON.stringify({
            token: started.roster[0]?.token,
            analysis: {
              recommendation: 'x',
              evidence: [],
              assumptions: [],
              risks: [],
              confidence: { level: 'high', reason: 'fixture' },
              challengeClaims: [],
              ownerDecisions: [],
              changeMyMind: [],
            },
          }),
        }));
        job = service.progress(owner, { id: prep.id }).then(
          (view) => ({ view }),
          (error) => ({ error }),
        );
      }
      try {
        await requiredStarted;
        await vi.advanceTimersByTimeAsync(5001);
        const result = await job;
        expect(result.error).toBeUndefined();
        expect(result.view?.status).toBe(operation === 'start' ? 'running' : 'awaiting_mediator');
        if (operation === 'start') {
          expect(result.view?.roster[0]?.profile.reasoningLevel).toBe('low');
          expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toHaveLength(1);
        }
      } finally {
        vi.useRealTimers();
        const before = await job;
        release(
          operation === 'start' ? { models: [] } : { model: 'late-model', reasoningLevel: 'max' },
        );
        await Promise.resolve();
        if (operation === 'progress' && before.view?.status === 'awaiting_mediator')
          expect(await service.progress(owner, { id: prep.id })).toEqual(before.view);
        service.dispose();
        store.close();
      }
    },
  );

it('retains asynchronously available final settings in the accepted answer and next-pass history', async () => {
  const { host, target, runtime } = setup();
  vi.useFakeTimers();
  const { buildServices } = await import('../../src/services/container');
  const { loadConfig } = await import('../../src/config/config');
  const { MemoryStore } = await import('../../src/store/memory');
  const { FakeClock } = await import('../../src/domain/clock');
  const { FakeSpawner } = await import('../../src/services/spawner');
  mkdirSync(join(target.canonicalRepoPath, '.postbox'));
  writeFileSync(
    join(target.canonicalRepoPath, '.postbox', 'crew.yaml'),
    'consultations:\n  advisors:\n    named:\n      provider: fixture\n      model: m\n      reasoningLevel: low\n  advisor: named\n',
  );
  host.harness.sdk.stub('providers.list', async () => [{ id: 'fixture', available: true }]);
  host.harness.sdk.stub('threads.spawn', async () => makeThreadResponse({ id: 'advisor' }));
  host.harness.sdk.stub('threads.get', async () =>
    makeThreadResponse({
      id: 'advisor',
      projectId: 'p',
      environmentId: 'e',
      providerId: 'fixture',
      status: 'idle',
      runtime: { displayStatus: 'idle' },
      updatedAt: 1,
    }),
  );
  host.harness.sdk.stub('threads.send', async () => ({ ok: true, delivery: 'sent' }));
  let entered: () => void = () => {};
  const collecting = new Promise<void>((resolve) => (entered = resolve));
  host.harness.sdk.stub(
    'threads.defaultExecutionOptions',
    () =>
      new Promise((resolve) => {
        entered();
        setTimeout(() => resolve({ model: 'async-model', reasoningLevel: 'max' }), 5);
      }),
  );
  const store = new MemoryStore();
  const service = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    undefined,
    undefined,
    runtime,
  ).consultations;
  try {
    const owner = { tenantId: 'default', actorId: 'owner' };
    const prep = service.prepare(owner, {
      key: 'asyncsettings',
      repoPath: target.canonicalRepoPath,
      mode: 'advisor',
      question: 'q',
      scope: 's',
      options: [],
      ruleOuts: [],
      sources: [{ path: 'source', identity: 'pin' }],
    });
    const started = await service.start(owner, { id: prep.id, projectId: 'p', environmentId: 'e' });
    host.harness.sdk.stub('threads.output', async () => ({
      output: JSON.stringify({
        token: started.roster[0]?.token,
        analysis: {
          recommendation: 'x',
          evidence: [],
          assumptions: [],
          risks: [],
          confidence: { level: 'high', reason: 'fixture' },
          challengeClaims: [],
          ownerDecisions: [],
          changeMyMind: [],
        },
      }),
    }));
    const progress = service.progress(owner, { id: prep.id });
    await collecting;
    await vi.advanceTimersByTimeAsync(6);
    const answered = await progress;
    expect(answered.roster[0]?.reportedSettings).toEqual({
      source: 'sdk.thread-default-settings',
      model: 'async-model',
      reasoningLevel: 'max',
    });
    const next = await service.challenge(owner, {
      id: prep.id,
      key: 'c',
      expectedRevision: answered.revision,
      reason: 'material',
      sources: ['source:1'],
      claims: [
        {
          claimId: 'c1',
          claim: 'q',
          conflictingSources: ['source:1'],
          missingProof: '',
          highImpactRisk: '',
        },
      ],
    });
    expect(next.history[0]?.answers[0]?.reportedSettings).toEqual(
      answered.roster[0]?.reportedSettings,
    );
  } finally {
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    service.dispose();
    store.close();
  }
});
