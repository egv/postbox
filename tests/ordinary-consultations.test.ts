import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import type {
  OrdinaryConsultationRuntime,
  OrdinarySnapshot,
} from '../src/domain/ordinary-consultation';
import { buildServices } from '../src/services/container';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import type { Store } from '../src/store/store';

const owner = { tenantId: 'default', actorId: 'owner' };
const context = { projectId: 'project', environmentId: 'env' };
const defaults = { provider: 'adapter', model: 'model', reasoningLevel: 'low' };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});
function fixture(kind: 'memory' | 'sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'pb031-ordinary-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'private.sqlite');
  const store: Store = kind === 'memory' ? new MemoryStore() : new SqliteStore(path);
  cleanups.push(() => store.close());
  const clock = new FakeClock();
  const snapshot: OrdinarySnapshot = {
    ...context,
    threadId: 'managed',
    providerId: 'adapter',
    updatedAt: 'instant',
    state: 'idle',
    runtimeState: 'idle',
    queuedCount: 0,
    backgroundAgentCount: 0,
    reportedSettings: null,
  };
  const runtime = {
    hostId: 'engine',
    verifyTarget: vi.fn<OrdinaryConsultationRuntime['verifyTarget']>(async () => {}),
    catalog: vi.fn<OrdinaryConsultationRuntime['catalog']>(async () => ({
      defaults,
      providers: [],
    })),
    spawn: vi.fn<OrdinaryConsultationRuntime['spawn']>(async () => ({ threadId: 'managed' })),
    send: vi.fn<OrdinaryConsultationRuntime['send']>(async () => ({ kind: 'sent' })),
    get: vi.fn<OrdinaryConsultationRuntime['get']>(async () => snapshot),
    output: vi.fn<OrdinaryConsultationRuntime['output']>(async () => null),
    deleteQueued: vi.fn<OrdinaryConsultationRuntime['deleteQueued']>(async () => {}),
    stop: vi.fn<OrdinaryConsultationRuntime['stop']>(async () => {}),
  } satisfies OrdinaryConsultationRuntime;
  const build = (db: Store = store) =>
    buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      db,
      clock,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runtime,
    ).consultations;
  const service = build();
  const body = {
    key: 'p',
    repoPath: dir,
    mode: 'advisor',
    question: 'Q',
    scope: 'S',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'brief', identity: 'pinned' }],
  };
  const prep = service.prepare(owner, body);
  const start = { id: prep.id, ...context };
  return { clock, store, path, dir, runtime, service, body, prep, start, build, snapshot };
}
for (const kind of ['memory', 'sqlite'] as const) {
  it(
    kind +
      ' admits the configured ordinary adapter, binds destination, and replays without resolving or launching again',
    async () => {
      const { service, start, runtime, prep } = fixture(kind);
      expect(prep.execution.supported).toBe(true);
      const view = await service.start(owner, start);
      expect(view.roster[0]).toMatchObject({
        threadId: 'managed',
        profile: defaults,
        status: 'running',
      });
      expect(await service.start(owner, start)).toEqual(view);
      expect(runtime.catalog).toHaveBeenCalledTimes(1);
      expect(runtime.spawn).toHaveBeenCalledTimes(1);
      expect(() =>
        service.cancel(owner, { id: view.id, expectedVersion: 1, key: 'c', reason: 'x' }),
      ).toThrow();
    },
  );
}

const analysis = {
  recommendation: 'private essay',
  evidence: [],
  assumptions: [],
  risks: [],
  confidence: { level: 'low', reason: 'brief' },
  challengeClaims: [],
  ownerDecisions: [],
  changeMyMind: [],
};
const claims = [
  {
    claimId: 'c1',
    claim: 'disputed',
    conflictingSources: ['brief'],
    missingProof: '',
    highImpactRisk: '',
  },
];
const synthesis = {
  scope: 's',
  question: 'q',
  recommendation: 'r',
  rationale: 'e',
  acceptedClaims: [],
  rejectedClaims: [],
  ownerDecisions: [],
  confidence: analysis.confidence,
  changeMyMind: [],
  suppliedRoster: [],
};
const challenge = (id: string, expectedRevision: number) => ({
  id,
  key: 'challenge',
  expectedRevision,
  claims,
  reason: 'dispute',
  sources: ['brief'],
});
type Fixture = ReturnType<typeof fixture>;
async function answered(f: Fixture) {
  const view = await f.service.start(owner, f.start);
  f.runtime.output.mockResolvedValue(JSON.stringify({ token: view.roster[0]!.token, analysis }));
  return f.service.progress(owner, { id: view.id });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function profiles(f: Fixture, count: number) {
  const keys = Array.from({ length: count }, (_, index) => 'named' + index);
  mkdirSync(join(f.dir, '.postbox'), { recursive: true });
  writeFileSync(
    join(f.dir, '.postbox', 'crew.yaml'),
    JSON.stringify({
      consultations: {
        advisors: Object.fromEntries(keys.map((key) => [key, { ...defaults, label: key }])),
        council: keys,
      },
    }),
  );
  return { ...f.body, mode: 'council', key: 'named' };
}
for (const kind of ['memory', 'sqlite'] as const) {
  it(
    kind +
      ' checks cancelled and changed host bindings before resolving, with explicit context required',
    async () => {
      const f = fixture(kind);
      await expect(f.service.start(owner, { id: f.prep.id })).rejects.toMatchObject({
        code: 'INVALID_BODY',
      });
      f.runtime.hostId = 'other';
      await expect(f.service.start(owner, f.start)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      f.runtime.hostId = 'engine';
      f.service.cancel(owner, { id: f.prep.id, key: 'cancel', reason: 'test', expectedVersion: 1 });
      await expect(f.service.start(owner, f.start)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.runtime.catalog).toHaveBeenCalledTimes(0);
      expect(f.runtime.spawn).toHaveBeenCalledTimes(0);
    },
  );
  it(
    kind +
      ' admits exactly one real default for a council and rejects missing defaults or all unavailable named seats',
    async () => {
      const f = fixture(kind);
      const council = f.service.prepare(owner, { ...f.body, mode: 'council', key: 'council' });
      f.runtime.catalog.mockResolvedValueOnce({ providers: [], defaults: null });
      await expect(f.service.start(owner, { ...context, id: council.id })).rejects.toMatchObject({
        code: 'INVALID_BODY',
      });
      const named = f.service.prepare(owner, profiles(f, 2));
      f.runtime.catalog.mockResolvedValueOnce({
        providers: [{ providerId: 'adapter', availability: 'unavailable', models: [] }],
        defaults,
      });
      await expect(f.service.start(owner, { ...context, id: named.id })).rejects.toMatchObject({
        code: 'INVALID_BODY',
      });
      expect(f.runtime.spawn).not.toHaveBeenCalled();
      const view = await f.service.start(owner, { ...context, id: council.id });
      expect(view.roster).toHaveLength(1);
      expect(view.diagnostics.join(' ')).toContain('fewer seats');
    },
  );
  it(
    kind + ' retains per-pass defaults and accepts only blind followups covering every challenge',
    async () => {
      const f = fixture(kind);
      f.snapshot.reportedSettings = { model: 'first', reasoningLevel: 'low' };
      const first = await answered(f);
      expect(first.status).toBe('awaiting_mediator');
      const command = challenge(first.id, first.revision);
      const second = await f.service.challenge(owner, command);
      expect(second.roster[0]?.model).toBeNull();
      expect(second.history[0]?.answers[0]?.reportedSettings?.model).toBe('first');
      expect(f.runtime.send.mock.calls[0]?.[0]).toMatchObject({ threadId: 'managed' });
      expect(f.runtime.send.mock.calls[0]?.[0].prompt).not.toContain('private essay');
      expect(await f.service.challenge(owner, command)).toEqual(second);
      expect(f.runtime.send).toHaveBeenCalledTimes(1);
      f.snapshot.reportedSettings.model = 'second';
      f.snapshot.queuedCount = 1;
      expect((await f.service.progress(owner, { id: first.id })).roster[0]?.status).toBe('running');
      f.snapshot.queuedCount = 0;
      f.runtime.output.mockResolvedValue(
        JSON.stringify({
          token: second.roster[0]?.token,
          analysis: {
            responses: [{ claimId: 'c1', disposition: 'accept', reason: 'shown', sources: [] }],
            recommendationChanged: { changed: false, reason: 'same' },
            outOfScopeFindings: [],
          },
        }),
      );
      const ready = await f.service.progress(owner, { id: first.id });
      expect(ready.roster[0]?.reportedSettings?.model).toBe('second');
      await expect(
        f.service.challenge(owner, { ...command, key: 'third', expectedRevision: ready.revision }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const finished = { id: first.id, key: 'finish', expectedRevision: ready.revision, synthesis };
      const final = await f.service.finish(owner, finished);
      expect(final.status).toBe('completed');
      expect(await f.service.finish(owner, finished)).toEqual(final);
      await expect(
        f.service.finish(owner, { ...finished, synthesis: { ...synthesis, rationale: 'changed' } }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    },
  );
  for (const delivery of ['sent', 'queued'] as const) {
    it(
      kind +
        ' retains an unknown send across stop/idle until late ' +
        delivery +
        ' ACK and a fresh stop',
      async () => {
        const f = fixture(kind);
        const first = await answered(f);
        const ack = deferred<Awaited<ReturnType<OrdinaryConsultationRuntime['send']>>>();
        f.runtime.send.mockReturnValue(ack.promise);
        vi.useFakeTimers();
        const command = challenge(first.id, first.revision);
        const challenged = f.service.challenge(owner, command);
        await vi.advanceTimersByTimeAsync(10001);
        const uncertain = await challenged;
        expect(uncertain.status).toBe('uncertain');
        const stopped = await f.service.stop(owner, {
          id: first.id,
          key: 'stop',
          reason: 'requested',
          expectedRevision: uncertain.revision,
        });
        expect(stopped.status).toBe('uncertain');
        expect(stopped.stopRequested).toBe(true);
        expect(f.runtime.stop).toHaveBeenCalledTimes(1);
        const another = f.service.prepare(owner, { ...f.body, key: 'another' });
        await expect(f.service.start(owner, { ...context, id: another.id })).rejects.toMatchObject({
          code: 'CONFLICT',
        });
        expect((await f.service.challenge(owner, command)).status).toBe('uncertain');
        ack.resolve(
          delivery === 'queued'
            ? { kind: 'queued', queuedMessageId: 'owned-row' }
            : { kind: 'sent' },
        );
        await vi.advanceTimersByTimeAsync(1);
        const final = await f.service.progress(owner, { id: first.id });
        expect(final.status).toBe('stopped');
        expect(f.runtime.send).toHaveBeenCalledTimes(1);
        expect(f.runtime.stop).toHaveBeenCalledTimes(2);
        if (delivery === 'queued')
          expect(f.runtime.deleteQueued.mock.calls).toEqual([['managed', 'owned-row']]);
        else expect(f.runtime.deleteQueued).not.toHaveBeenCalled();
      },
    );
  }
  it(kind + ' never controls an asserted candidate or binds an authentic ID twice', async () => {
    const f = fixture(kind);
    const first = await f.service.start(owner, f.start);
    const other = { ...owner, actorId: 'other' };
    const second = f.service.prepare(other, f.body);
    const collided = await f.service.start(other, { ...context, id: second.id });
    expect(collided.status).toBe('uncertain');
    const assertion = {
      id: second.id,
      key: 'audit',
      expectedRevision: collided.revision,
      seatKey: collided.roster[0]!.key,
      threadId: first.roster[0]!.threadId,
      reason: 'both in same project',
    };
    const audited = await f.service.reconcile(other, assertion);
    expect(audited.roster[0]).toMatchObject({
      threadId: null,
      candidate: { controlGranted: false },
    });
    const stopped = await f.service.stop(other, {
      id: second.id,
      key: 'stop',
      reason: 'test',
      expectedRevision: audited.revision,
    });
    expect(stopped.status).toBe('uncertain');
    expect(f.runtime.get).not.toHaveBeenCalled();
    expect(f.runtime.stop).not.toHaveBeenCalled();
    expect(f.runtime.send).not.toHaveBeenCalled();
  });
  it(
    kind +
      ' interrupts on deadline before another pass and rejects host errors hiding behind saved output',
    async () => {
      const f = fixture(kind);
      const first = await answered(f);
      f.clock.advanceMs(1800001);
      await expect(
        f.service.challenge(owner, challenge(first.id, first.revision)),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.runtime.send).not.toHaveBeenCalled();
      expect((await f.service.progress(owner, { id: first.id })).status).toBe('stopped');
      const next = f.service.prepare(owner, { ...f.body, key: 'next' });
      f.runtime.spawn.mockResolvedValue({ threadId: 'other' });
      f.snapshot.threadId = 'other';
      f.snapshot.state = 'error';
      await f.service.start(owner, { ...context, id: next.id });
      f.runtime.output.mockClear();
      expect((await f.service.progress(owner, { id: next.id })).status).toBe('failed');
      expect(f.runtime.output).not.toHaveBeenCalled();
    },
  );
}
it('SQLite reopen retains a disposed send as unknown and fences its late acknowledgement', async () => {
  const f = fixture('sqlite');
  const first = await answered(f);
  const ack = deferred<{ kind: 'sent' }>();
  f.runtime.send.mockReturnValue(ack.promise);
  vi.useFakeTimers();
  const command = challenge(first.id, first.revision);
  const launch = f.service.challenge(owner, command).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.runtime.send).toHaveBeenCalledTimes(1);
  f.service.dispose();
  const db = new SqliteStore(f.path);
  cleanups.push(() => db.close());
  const reopened = f.build(db);
  const interrupted = await reopened.challenge(owner, command);
  expect(interrupted.status).toBe('uncertain');
  expect(f.runtime.send).toHaveBeenCalledTimes(1);
  ack.resolve({ kind: 'sent' });
  await launch;
  expect((await reopened.progress(owner, { id: first.id })).status).toBe('uncertain');
});
it('SQLite recovers unlaunched reservations without spawning and preserves atomic admission across two connections', async () => {
  const f = fixture('sqlite');
  const db = new SqliteStore(f.path);
  cleanups.push(() => db.close());
  const second = f.build(db);
  const other = f.service.prepare(owner, { ...f.body, key: 'two' });
  const attempts = await Promise.allSettled([
    f.service.start(owner, f.start),
    second.start(owner, { ...context, id: other.id }),
  ]);
  expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const record = f.store.activeOrdinary()[0]!;
  record.intents[0]!.phase = 'reserved';
  record.view.roster[0]!.status = 'pending';
  record.view.roster[0]!.threadId = null;
  db.transaction(() => db.saveOrdinary(record));
  const recovered = f.build(db);
  f.clock.advanceMs(60001);
  const view = await recovered.progress(owner, { id: record.view.id });
  expect(view.status).toBe('failed');
  expect(view.roster[0]?.status).toBe('not_started');
  expect(f.runtime.spawn).toHaveBeenCalledTimes(1);
});

it('coalesces progress, holds a timed-out SDK read until settlement and still issues stop while the read hangs', async () => {
  const f = fixture('memory');
  const running = await f.service.start(owner, f.start);
  const pending = deferred<string | null>();
  f.runtime.output.mockReturnValueOnce(pending.promise);
  vi.useFakeTimers();
  const first = f.service.progress(owner, { id: running.id });
  const second = f.service.progress(owner, { id: running.id });
  await vi.advanceTimersByTimeAsync(5001);
  await Promise.all([first, second]);
  const observed = await f.service.progress(owner, { id: running.id });
  expect(f.runtime.get).toHaveBeenCalledTimes(1);
  expect(f.runtime.output).toHaveBeenCalledTimes(1);
  const stopping = await f.service.stop(owner, {
    id: running.id,
    key: 's',
    expectedRevision: observed.revision,
    reason: 'owner',
  });
  expect(stopping.stopRequested).toBe(true);
  expect(f.runtime.stop).toHaveBeenCalledTimes(1);
  pending.resolve(JSON.stringify({ token: running.roster[0]?.token, analysis }));
  await vi.advanceTimersByTimeAsync(1);
  const stopped = await f.service.progress(owner, { id: running.id });
  expect(stopped.status).toBe('stopped');
  expect(stopped.roster[0]?.analysis).toBeUndefined();
});
it('a stable observation error stays visible and retryable without revision churn or raw SDK text', async () => {
  const f = fixture('memory');
  const view = await f.service.start(owner, f.start);
  f.runtime.get.mockRejectedValue(new Error('sensitive data'));
  const observed = await f.service.progress(owner, { id: view.id });
  expect(observed.status).toBe('running');
  expect(observed.diagnostics.join(' ')).toMatch(/observation unavailable/i);
  expect(JSON.stringify(observed)).not.toContain('sensitive data');
  expect((await f.service.progress(owner, { id: view.id })).revision).toBe(observed.revision);
});
it('late stale output cannot consume a token or overwrite a newer stop revision', async () => {
  const f = fixture('sqlite');
  const running = await f.service.start(owner, f.start);
  const gate = deferred<string | null>();
  f.runtime.output.mockReturnValueOnce(gate.promise);
  vi.useFakeTimers();
  const pending = f.service.progress(owner, { id: running.id });
  await vi.advanceTimersByTimeAsync(1);
  await f.service.stop(owner, {
    id: running.id,
    key: 'stop',
    expectedRevision: running.revision,
    reason: 'requested',
  });
  gate.resolve(JSON.stringify({ token: running.roster[0]?.token, analysis }));
  await pending;
  expect((await f.service.progress(owner, { id: running.id })).roster[0]).toMatchObject({
    status: 'stopped',
  });
  expect(f.store.getOrdinary(running.id)?.view.roster[0]?.analysis).toBeUndefined();
});
it('partial fan-out retains dispatched seats, does not replay skipped seats, and can finish a settled degraded result', async () => {
  const f = fixture('memory');
  const prepared = f.service.prepare(owner, profiles(f, 2));
  let verified = 0;
  f.runtime.verifyTarget.mockImplementation(async () => {
    if (++verified === 4) throw Error('destination changed');
  });
  const request = { ...context, id: prepared.id };
  const partial = await f.service.start(owner, request);
  expect(partial.roster.map((seat) => seat.status)).toEqual(['running', 'not_started']);
  expect(await f.service.start(owner, request)).toEqual(partial);
  expect(f.runtime.spawn).toHaveBeenCalledTimes(1);
  f.runtime.output.mockResolvedValue(JSON.stringify({ token: partial.roster[0]?.token, analysis }));
  const ready = await f.service.progress(owner, { id: prepared.id });
  expect(ready.status).toBe('awaiting_mediator');
  expect(ready.diagnostics.join(' ')).toContain('Degraded');
  const result = await f.service.finish(owner, {
    id: prepared.id,
    key: 'f',
    expectedRevision: ready.revision,
    synthesis,
  });
  expect(result.status).toBe('completed');
});
it('global eight-seat admission and reserved final stop receipt remain available across two SQLite connections', async () => {
  const f = fixture('sqlite');
  const db = new SqliteStore(f.path);
  cleanups.push(() => db.close());
  const another = f.build(db);
  const body = profiles(f, 4);
  let count = 0;
  f.runtime.spawn.mockImplementation(async () => ({ threadId: 'id-' + ++count }));
  const owners = [owner, { ...owner, actorId: 'b' }, { ...owner, actorId: 'c' }];
  const requests = owners.map((actor) => ({ ...context, id: f.service.prepare(actor, body).id }));
  const a = await f.service.start(owner, requests[0]!);
  await another.start(owners[1]!, requests[1]!);
  await expect(f.service.start(owners[2]!, requests[2]!)).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  expect(count).toBe(8);
  const record = f.store.getOrdinary(a.id)!;
  record.receipts.push(
    ...Array.from({ length: 14 }, (_, index) => ({ key: 'seed' + index, hash: 'h' })),
  );
  f.store.transaction(() => f.store.saveOrdinary(record));
  await expect(f.service.challenge(owner, challenge(a.id, a.revision))).rejects.toThrow(/receipts/);
  f.runtime.get.mockImplementation(async (threadId) => ({ ...f.snapshot, threadId }));
  const stopped = await f.service.stop(owner, {
    id: a.id,
    key: 's',
    expectedRevision: a.revision,
    reason: 'done',
  });
  expect(stopped.status).toBe('stopped');
  expect((await another.start(owners[2]!, requests[2]!)).roster).toHaveLength(4);
});
it('rejects follow-up answers with repeated or wrong claim IDs and never consumes stale output during host activity', async () => {
  const f = fixture('memory');
  const first = await answered(f);
  const pass = await f.service.challenge(owner, challenge(first.id, first.revision));
  f.snapshot.backgroundAgentCount = 1;
  expect((await f.service.progress(owner, { id: first.id })).status).toBe('running');
  f.snapshot.backgroundAgentCount = 0;
  f.runtime.output.mockResolvedValue(
    JSON.stringify({
      token: pass.roster[0]?.token,
      analysis: {
        responses: [{ claimId: 'wrong', disposition: 'accept', reason: 'x', sources: [] }],
        recommendationChanged: { changed: false, reason: 'same' },
        outOfScopeFindings: [],
      },
    }),
  );
  const failed = await f.service.progress(owner, { id: first.id });
  expect(failed.status).toBe('failed');
  expect(failed.roster[0]?.analysis).toBeUndefined();
  expect(failed.history[0]?.answers[0]?.analysis).toEqual(analysis);
});

it('rejects an individual oversized reply and a third-pass aggregate beyond 128 KiB, keeping all accepted passes readable', async () => {
  const f = fixture('sqlite');
  const prep = f.service.prepare(owner, profiles(f, 4));
  f.runtime.spawn.mockImplementation(async ({ seatKey }) => ({ threadId: seatKey }));
  f.runtime.get.mockImplementation(async (threadId) => ({ ...f.snapshot, threadId }));
  let view = await f.service.start(owner, { id: prep.id, ...context, maxPasses: 3 });
  const long = 'x'.repeat(3700);
  f.runtime.output.mockImplementation(async (threadId) =>
    JSON.stringify({
      token: view.roster.find((seat) => seat.threadId === threadId)?.token,
      analysis:
        view.pass === 1
          ? { ...analysis, risks: [long, long, long, long] }
          : {
              responses: [{ claimId: 'c1', disposition: 'accept', reason: 'yes', sources: [] }],
              recommendationChanged: { changed: false, reason: 'same' },
              outOfScopeFindings: [long, long, long, long],
            },
    }),
  );
  for (let pass = 1; pass <= 2; pass++) {
    view = await f.service.progress(owner, { id: prep.id });
    expect(view.roster.every((seat) => seat.status === 'answered')).toBe(true);
    view = await f.service.challenge(owner, {
      ...challenge(prep.id, view.revision),
      key: 'challenge' + pass,
    });
  }
  f.runtime.output.mockResolvedValueOnce('x'.repeat(16385));
  view = await f.service.progress(owner, { id: prep.id });
  expect(view.history).toHaveLength(2);
  expect(view.roster.every((seat) => seat.status === 'failed')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(512 * 1024);
  expect(await f.build().progress(owner, { id: prep.id })).toEqual(view);
});
it('requires matching post-output host observations, and blocks first start after a cancellation during catalog resolution', async () => {
  const f = fixture('memory');
  const wait = deferred<Awaited<ReturnType<OrdinaryConsultationRuntime['catalog']>>>();
  const entered = deferred<void>();
  f.runtime.catalog.mockImplementationOnce(() => {
    entered.resolve();
    return wait.promise;
  });
  const starting = f.service.start(owner, f.start);
  await entered.promise;
  f.service.cancel(owner, { id: f.prep.id, key: 'cancel', expectedVersion: 1, reason: 'user' });
  wait.resolve({ defaults, providers: [] });
  await expect(starting).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.runtime.spawn).not.toHaveBeenCalled();
  const next = f.service.prepare(owner, { ...f.body, key: 'next' });
  const view = await f.service.start(owner, { id: next.id, ...context });
  f.runtime.output.mockResolvedValue(JSON.stringify({ token: view.roster[0]?.token, analysis }));
  f.runtime.get
    .mockResolvedValueOnce(f.snapshot)
    .mockResolvedValueOnce({ ...f.snapshot, updatedAt: 'different' });
  expect((await f.service.progress(owner, { id: next.id })).status).toBe('running');
  expect((await f.service.progress(owner, { id: next.id })).status).toBe('awaiting_mediator');
});
it('a legacy preparation binds once at start, replays without reading config or runtime, and retains requested pins beside dispatch settings', async () => {
  const f = fixture('sqlite');
  const unbound = buildServices(loadConfig({ AUTH_MODE: 'local' }), f.store).consultations;
  const prepared = unbound.prepare(owner, { ...f.body, key: 'legacy' });
  const original = f.store.getConsultation(owner.tenantId, owner.actorId, prepared.id)!;
  expect(original.engineHostId).toBeUndefined();
  f.runtime.catalog.mockResolvedValue({
    defaults,
    providers: [
      {
        providerId: 'adapter',
        availability: 'available',
        models: [{ model: 'model', reasoningLevels: ['high', 'xhigh'] }],
      },
    ],
  });
  const start = { id: prepared.id, ...context };
  const view = await f.service.start(owner, start);
  expect(view.diagnostics.join(' ')).toContain('legacy');
  expect(view.roster[0]?.profile.reasoningLevel).toBe('xhigh');
  expect(view.diagnostics.join(' ')).toContain('remembered default low');
  expect(f.runtime.spawn.mock.calls[0]?.[0].profile.reasoningLevel).toBe('xhigh');
  const bound = f.store.getConsultation(owner.tenantId, owner.actorId, prepared.id)!;
  expect(bound.view).toEqual(original.view);
  expect(bound.engineHostId).toBe('engine');
  expect(await unbound.start(owner, start)).toEqual(view);
  expect(f.runtime.catalog).toHaveBeenCalledTimes(1);
});

it('dispatches named profile pins unchanged and ignores contrast-only preparation candidates', async () => {
  const f = fixture('memory');
  const body = profiles(f, 2);
  f.runtime.catalog.mockResolvedValue({
    defaults,
    providers: [
      {
        providerId: 'adapter',
        availability: 'available',
        models: [{ model: 'model', reasoningLevels: ['max'] }],
      },
    ],
  });
  const named = f.service.prepare(owner, body);
  await f.service.start(owner, { id: named.id, ...context });
  expect(f.runtime.spawn.mock.calls.map(([call]) => call.profile.reasoningLevel)).toEqual([
    'low',
    'low',
  ]);
  const other = { ...owner, actorId: 'other' };
  const unnamed = f.service.prepare(other, f.body);
  expect(unnamed.selection.profiles[0]?.provenance).toBe('contrast');
  const view = await f.service.start(other, { id: unnamed.id, ...context });
  expect(view.roster.map((seat) => seat.key)).toEqual(['default']);
});
it.each(['thread', 'project', 'environment', 'unavailable'])(
  'blocks followup before dispatch on managed thread mismatch: %s',
  async (mismatch) => {
    const f = fixture('sqlite');
    const view = await answered(f);
    if (mismatch === 'unavailable') f.runtime.get.mockRejectedValueOnce(Error('unavailable'));
    else f.runtime.get.mockResolvedValueOnce({ ...f.snapshot, [mismatch + 'Id']: 'changed' });
    const command = challenge(view.id, view.revision);
    const next = await f.service.challenge(owner, command);
    expect(f.runtime.send).not.toHaveBeenCalled();
    expect(next.roster[0]?.status).toBe('not_started');
    expect(await f.service.challenge(owner, command)).toEqual(next);
  },
);
it('adapterless progress and committed stop after dispose return the owned durable snapshot', async () => {
  const f = fixture('sqlite');
  const view = await f.service.start(owner, f.start);
  f.service.dispose();
  const service = buildServices(loadConfig({ AUTH_MODE: 'local' }), f.store, f.clock).consultations;
  const snapshot = await service.progress(owner, { id: view.id });
  expect(snapshot.status).toBe('running');
  expect(snapshot.diagnostics.join(' ')).toMatch(/observation unavailable/i);
  const input = { id: view.id, key: 'stop', expectedRevision: snapshot.revision, reason: 'owner' };
  const stopped = await service.stop(owner, input);
  expect(stopped).toMatchObject({ status: 'stopping', stopRequested: true });
  expect(await service.stop(owner, input)).toEqual(stopped);
  expect(f.runtime.stop).not.toHaveBeenCalled();
  expect(f.store.activeOrdinary()).toHaveLength(1);
});

it('an independent observer does not interrupt healthy fan-out, and lease renewal leaves revision unchanged', async () => {
  const f = fixture('memory');
  const gate = deferred<void>();
  const entered = deferred<void>();
  f.runtime.verifyTarget
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => {
      entered.resolve();
      return gate.promise;
    });
  const pending = f.service.start(owner, f.start);
  await entered.promise;
  try {
    const observer = await independent(f, false);
    const original = f.store.getOrdinary(f.start.id)!;
    expect(original.generation).toBe(1);
    await observer.progress(owner, { id: f.start.id });
    expect(f.store.getOrdinary(f.start.id)).toEqual(original);
    f.clock.advanceMs(1000);
    expect((await f.service.progress(owner, { id: f.start.id })).revision).toBe(
      original.view.revision,
    );
    expect(f.store.getOrdinary(f.start.id)?.leaseUntilMs).toBe(original.leaseUntilMs + 1000);
  } finally {
    gate.resolve();
    await pending;
  }
  expect(f.runtime.spawn).toHaveBeenCalledTimes(1);
});
it('a valid answer from an old generation cannot overwrite a takeover with the same public revision', async () => {
  const f = fixture('sqlite');
  const view = await f.service.start(owner, f.start);
  const gate = deferred<string>();
  const entered = deferred<void>();
  f.runtime.output.mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  const pending = f.service.progress(owner, { id: view.id });
  await entered.promise;
  try {
    const next = await independent(f);
    f.runtime.get.mockResolvedValueOnce({ ...f.snapshot, queuedCount: 1 });
    f.clock.advanceMs(60001);
    expect((await next.progress(owner, { id: view.id })).revision).toBe(view.revision);
  } finally {
    gate.resolve(JSON.stringify({ token: view.roster[0]!.token, analysis }));
    await pending;
  }
  const latest = f.store.getOrdinary(view.id)!;
  expect(latest.generation).toBe(2);
  expect(latest.view.revision).toBe(view.revision);
  expect(latest.view.roster[0]?.analysis).toBeUndefined();
  expect(f.runtime.get).toHaveBeenCalledTimes(2);
});

async function independent(f: Fixture, withAdapter = true) {
  vi.resetModules();
  const { buildServices: build } = await import('../src/services/container');
  const store = f.store instanceof SqliteStore ? new SqliteStore(f.path) : f.store;
  if (store !== f.store) cleanups.push(() => store.close());
  return build(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    f.clock,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    withAdapter ? f.runtime : undefined,
  ).consultations;
}
it.each(['memory', 'sqlite'] as const)(
  '%s preserves a paused reservation when a separate module observes it, then fences it after explicit takeover',
  async (kind) => {
    const f = fixture(kind);
    const gate = deferred<void>();
    const entered = deferred<void>();
    f.runtime.verifyTarget
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        entered.resolve();
        return gate.promise;
      });
    const pending = f.service.start(owner, f.start);
    await entered.promise;
    try {
      const before = f.store.getOrdinary(f.start.id)!;
      const other = await independent(f);
      expect(f.store.getOrdinary(f.start.id)).toEqual(before);
      const snapshot = await other.progress(owner, { id: f.start.id });
      expect(snapshot.roster[0]?.status).toBe('pending');
      expect(snapshot.revision).toBe(before.view.revision);
      expect(f.store.getOrdinary(f.start.id)).toEqual(before);
      f.clock.advanceMs(60001);
      const recovered = await other.progress(owner, { id: f.start.id });
      expect(recovered.roster[0]?.status).toBe('not_started');
      expect(f.store.getOrdinary(f.start.id)?.generation).toBe(2);
    } finally {
      gate.resolve();
      await pending;
    }
    expect(f.runtime.spawn).not.toHaveBeenCalled();
  },
);
it('foreign stop during an authentic spawn records intent and replay while only the holder can apply its late ACK', async () => {
  const f = fixture('sqlite');
  const ack = deferred<{ threadId: string }>();
  const entered = deferred<void>();
  f.runtime.spawn.mockImplementationOnce(() => {
    entered.resolve();
    return ack.promise;
  });
  const pending = f.service.start(owner, f.start);
  await entered.promise;
  try {
    const other = await independent(f, false);
    const before = f.store.getOrdinary(f.start.id)!;
    const command = {
      id: f.start.id,
      key: 'foreign-stop',
      expectedRevision: before.view.revision,
      reason: 'owner stop',
    };
    const stopped = await other.stop(owner, command);
    expect(stopped.stopRequested).toBe(true);
    expect(await other.stop(owner, command)).toEqual(stopped);
    expect(f.store.getOrdinary(f.start.id)?.controller).toBe(before.controller);
    expect(f.store.getOrdinary(f.start.id)?.intents[0]?.phase).toBe('dispatching');
    expect(f.runtime.stop).not.toHaveBeenCalled();
  } finally {
    ack.resolve({ threadId: 'managed' });
    await pending;
  }
  expect(f.runtime.stop).toHaveBeenCalledTimes(1);
  expect(f.store.getOrdinary(f.start.id)?.view.status).toBe('stopped');
});
it('a foreign live controller cannot challenge or finish, and expired takeover fences a stale ACK and dispose', async () => {
  const f = fixture('sqlite');
  const view = await answered(f);
  const foreign = await independent(f);
  const command = challenge(view.id, view.revision);
  await expect(foreign.challenge(owner, command)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(
    foreign.finish(owner, { id: view.id, key: 'f', expectedRevision: view.revision, synthesis }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.store.getOrdinary(view.id)?.receipts).toHaveLength(1);
  expect(f.runtime.send).not.toHaveBeenCalled();
  const ack = deferred<{ kind: 'queued'; queuedMessageId: string }>();
  const entered = deferred<void>();
  f.runtime.send.mockImplementationOnce(() => {
    entered.resolve();
    return ack.promise;
  });
  const pending = f.service.challenge(owner, command);
  await entered.promise;
  try {
    f.clock.advanceMs(60001);
    expect((await foreign.progress(owner, { id: view.id })).status).toBe('uncertain');
  } finally {
    ack.resolve({ kind: 'queued', queuedMessageId: 'late' });
    await pending;
  }
  const current = f.store.getOrdinary(view.id)!;
  expect(current.intents.at(-1)).toMatchObject({ phase: 'unknown', queueId: null });
  f.service.dispose();
  expect(f.store.getOrdinary(view.id)).toEqual(current);
  expect(f.store.activeOrdinary()).toHaveLength(1);
});

it.each(['absent', 'wrong host'])(
  'bridge %s: passive stop does not acquire or renew through 295 seconds of observation',
  async (mode) => {
    const f = fixture('sqlite');
    const running = await f.service.start(owner, f.start);
    f.service.dispose();
    const observer = buildServices(
      loadConfig({ AUTH_MODE: 'local' }),
      f.store,
      f.clock,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mode === 'absent' ? undefined : { ...f.runtime, hostId: 'elsewhere' },
    ).consultations;
    const capable = await independent(f);
    const initial = f.store.getOrdinary(running.id)!;
    const stop = {
      id: running.id,
      expectedRevision: running.revision,
      key: 'observer-stop',
      reason: 'stop',
    };
    const stopping = await observer.stop(owner, stop);
    expect(stopping.stopRequested).toBe(true);
    for (let turn = 0; turn < 5; turn++) {
      f.clock.advanceMs(59000);
      expect(await observer.progress(owner, { id: running.id })).toEqual(stopping);
      expect(await observer.stop(owner, stop)).toEqual(stopping);
    }
    expect(f.store.getOrdinary(running.id)).toMatchObject({
      controller: initial.controller,
      generation: initial.generation,
      leaseUntilMs: initial.leaseUntilMs,
    });
    await expect(
      observer.finish(owner, {
        id: running.id,
        expectedRevision: stopping.revision,
        key: 'finish',
        synthesis,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.store.getOrdinary(running.id)?.receipts).toHaveLength(2);
    expect((await capable.progress(owner, { id: running.id })).status).toBe('stopped');
    expect(f.runtime.stop).toHaveBeenCalledTimes(1);
  },
);
it('consults project defaults only for an unnamed start', async () => {
  const f = fixture('memory');
  const prep = f.service.prepare(owner, profiles(f, 2));
  f.runtime.spawn.mockImplementation(async ({ seatKey }) => ({ threadId: seatKey }));
  const gate = deferred<typeof defaults>();
  const slowDefaults = vi.fn(() => gate.promise);
  f.runtime.catalog.mockImplementation(async (_target, _signal, options) => {
    return {
      defaults: options?.includeDefaults === false ? null : await slowDefaults(),
      providers: [],
    };
  });
  vi.useFakeTimers();
  const starting = f.service.start(owner, { ...context, id: prep.id });
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(slowDefaults).not.toHaveBeenCalled();
    expect(f.runtime.spawn).toHaveBeenCalledTimes(2);
  } finally {
    gate.resolve(defaults);
  }
  const named = await starting;
  expect(named.roster.map((seat) => seat.key)).toEqual(['named0', 'named1']);
  const other = { ...owner, actorId: 'other' };
  const fallback = f.service.prepare(other, f.body);
  await f.service.start(other, { ...context, id: fallback.id });
  expect(slowDefaults).toHaveBeenCalledTimes(1);
  expect(f.runtime.catalog.mock.calls.map((call) => call[2]?.includeDefaults)).toEqual([
    false,
    true,
  ]);
});
it('passive polling across lease expiry leaves pending stop available to a matching bridge on its first progress', async () => {
  const f = fixture('memory');
  const ready = await answered(f);
  const observer = await independent(f, false);
  const replacement = await independent(f);
  const cmd = { id: ready.id, key: 'passive', expectedRevision: ready.revision, reason: 'done' };
  f.clock.advanceMs(60001);
  const before = f.store.getOrdinary(ready.id)!;
  await expect(
    observer.finish(owner, { id: ready.id, key: 'f', expectedRevision: ready.revision, synthesis }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.store.getOrdinary(ready.id)).toEqual(before);
  await observer.stop(owner, cmd);
  expect((await replacement.progress(owner, { id: ready.id })).status).toBe('stopped');
  expect(f.runtime.stop).toHaveBeenCalledTimes(1);
});
