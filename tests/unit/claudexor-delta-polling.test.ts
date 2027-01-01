import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  ClaudexorDriver,
  ClaudexorRunActiveError,
  type ClaudexorDriverOptions,
} from '../../src/adapters/providers/claudexor';
import { InvalidProviderOutcome } from '../../src/adapters/providers/runtime';
import type { ProviderTurnRequest } from '../../src/adapters/providers/types';
import { FakeClock } from '../../src/domain/clock';
import { ClaudexorManager, type ClaudexorAccountStore } from '../../src/services/claudexor-manager';
import { SCHEMA_SQL } from '../../src/store/sqlite/schema';

const turn: ProviderTurnRequest = { cwd: process.cwd(), prompt: 'Do the task', role: 'worker' };
const completed = { status: 'completed', output: { outcome: 'completed' } };
const reset = '2027-01-01T01:00:00.000Z';
const event = (seq: number) => ({ seq, type: 'text' });
const tool = (seq: number) => ({ seq, type: 'tool_start', name: 'Edit', id: `step-${seq}` });

type Poll =
  | Record<string, unknown>
  | Response
  | Error
  | ((signal: AbortSignal) => unknown | Promise<unknown>);

function driverFixture(
  polls: Poll[],
  options: Partial<ClaudexorDriverOptions> = {},
  legacyRouting = false,
) {
  const requests: Array<{ path: string; method: string; signal: AbortSignal }> = [];
  let index = 0;
  let run = 0;
  let cancelled = false;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const method = init?.method ?? 'GET';
    const signal = init?.signal as AbortSignal;
    requests.push({ path, method, signal });
    if (path === '/v2/threads') {
      cancelled = false;
      return Response.json({ id: `thread-${++run}` });
    }
    if (path.endsWith('/turns')) return Response.json({ runId: `run-${run}` });
    if (path.endsWith('/cancel')) {
      cancelled = true;
      return Response.json({});
    }
    if (cancelled) return Response.json({ status: 'cancelled' });
    // Older routers match the raw request target, including its query string.
    if (legacyRouting && !/^\/v2\/runs\/[\w.-]+$/.test(path))
      return Response.json({ error: 'not found' }, { status: 404 });
    if (index >= polls.length) throw new Error('Unexpected extra poll');
    const next = polls[index++];
    const value = typeof next === 'function' ? await next(signal) : next;
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  });
  const driver = new ClaudexorDriver({
    daemonUrl: 'http://127.0.0.1:47321',
    harness: 'claude',
    pollIntervalMs: 1,
    cancelConfirmTimeoutMs: 100,
    fetch: fetcher,
    ...options,
  });
  const eventPolls = () => requests.filter(({ method }) => method === 'GET');
  return { driver, requests, fetcher, eventPolls };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (signal.aborted) reject(signal.reason);
  });
}

afterEach(() => vi.restoreAllMocks());

describe('ClaudexorDriver delta polling', () => {
  it('advances afterSeq across delta polls and reports each sequence once within a snapshot', async () => {
    const h = driverFixture([
      { status: 'running', events: [tool(2), tool(1), tool(2)] },
      {
        status: 'running',
        events: [
          { seq: 4, type: 'tool_end', id: 'step-2' },
          { seq: 3, type: 'usage', usage: { input_tokens: 10, output_tokens: 4 } },
        ],
      },
      { ...completed, events: [{ seq: 5, type: 'tool_end', id: 'step-1' }] },
    ]);
    const onPulse = vi.fn();
    const recordProcess = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, onPulse, recordProcess })).resolves.toMatchObject({
      kind: 'completed',
      tokenUsage: { inputTokens: 10, outputTokens: 4 },
    });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=2',
      '/v2/runs/run-1?afterSeq=4',
    ]);
    expect(onPulse.mock.calls.at(-1)?.[0]).toMatchObject({ phase: 'editing', stepCount: 2 });
    expect(onPulse.mock.calls.at(-1)?.[0].recentSteps).toEqual([
      expect.objectContaining({ durationMs: expect.any(Number) }),
      expect.objectContaining({ durationMs: expect.any(Number) }),
    ]);
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('accepts full histories, duplicate-only and empty responses without moving the cursor backwards', async () => {
    const h = driverFixture([
      { status: 'running', events: [event(10), event(2), event(10)] },
      { status: 'running', events: [event(2), event(2)] },
      { status: 'running', events: [] },
      { status: 'running', events: [event(2), event(10), event(12), event(12)] },
      { ...completed, events: [event(2), event(10), event(12)] },
    ]);
    const onPulse = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, onPulse })).resolves.toMatchObject({
      kind: 'completed',
    });
    expect(h.eventPolls().map(({ path }) => new URL(path, 'http://localhost').search)).toEqual([
      '',
      '?afterSeq=10',
      '?afterSeq=10',
      '?afterSeq=10',
      '?afterSeq=12',
    ]);
    // Initial pulse plus three unique events; terminal duplicate history is still honored.
    expect(onPulse).toHaveBeenCalledTimes(4);
  });

  it('retains full-history polling and the ordinal fallback until a sequence is observed', async () => {
    const text = { type: 'text' };
    const h = driverFixture([
      { status: 'running', events: [] },
      { status: 'running', events: [text] },
      { status: 'running', events: [text] },
      { ...completed, events: [text, text] },
    ]);
    const onPulse = vi.fn();
    await h.driver.executeTurn({ ...turn, onPulse });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
    ]);
    expect(onPulse).toHaveBeenCalledTimes(3);
  });

  it('starts the cursor when sequence zero arrives after an empty snapshot', async () => {
    const h = driverFixture([
      { status: 'running', events: [] },
      { status: 'running', events: [event(0), event(0)] },
      { status: 'running', events: [event(0), event(3)] },
      { ...completed, events: [event(0), event(3)] },
    ]);
    const onPulse = vi.fn();
    await h.driver.executeTurn({ ...turn, onPulse });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=0',
      '/v2/runs/run-1?afterSeq=3',
    ]);
    expect(onPulse).toHaveBeenCalledTimes(3);
  });

  it('falls back once for legacy raw-URL routes and deduplicates full histories', async () => {
    const h = driverFixture(
      [
        { status: 'running', events: [event(2)] },
        { status: 'running', events: [event(2), event(2)] },
        { status: 'running', events: [event(2), event(4)] },
        { ...completed, events: [event(2), event(4)] },
      ],
      { maxDaemonFailures: 1 },
      true,
    );
    const onPulse = vi.fn();
    const recordProcess = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, onPulse, recordProcess })).resolves.toMatchObject({
      kind: 'completed',
    });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=2',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
    ]);
    expect(onPulse).toHaveBeenCalledTimes(3);
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('does not carry legacy polling mode into the next turn', async () => {
    const h = driverFixture([
      { status: 'running', events: [event(20)] },
      Response.json({}, { status: 404 }),
      { status: 'running', events: [event(20)] },
      { ...completed, events: [event(20), event(21)] },
      { status: 'running', events: [event(1)] },
      { ...completed, events: [event(2)] },
    ]);
    const first = vi.fn();
    const second = vi.fn();
    await h.driver.executeTurn({ ...turn, onPulse: first });
    await h.driver.executeTurn({ ...turn, resumeSessionId: 'thread-1', onPulse: second });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=20',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
      '/v2/runs/run-2',
      '/v2/runs/run-2?afterSeq=1',
    ]);
    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(3);
  });

  it('starts a new cursor for each turn on the same driver, including resumed turns', async () => {
    const h = driverFixture([
      { status: 'running', events: [event(20)] },
      { ...completed, events: [event(21)] },
      { status: 'running', events: [event(1)] },
      { ...completed, events: [event(2)] },
    ]);
    const first = vi.fn();
    const second = vi.fn();
    await h.driver.executeTurn({ ...turn, onPulse: first });
    await h.driver.executeTurn({ ...turn, resumeSessionId: 'thread-1', onPulse: second });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=20',
      '/v2/runs/run-2',
      '/v2/runs/run-2?afterSeq=1',
    ]);
    expect(first).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(3);
  });

  it('retains the cursor through failed requests and resets the consecutive failure budget', async () => {
    const h = driverFixture(
      [
        { status: 'running', events: [event(7)] },
        Response.json({}, { status: 503 }),
        { status: 'running', events: [event(9)] },
        new Error('transport failed'),
        { ...completed, events: [event(10)] },
      ],
      { maxDaemonFailures: 2 },
    );
    await expect(h.driver.executeTurn(turn)).resolves.toMatchObject({ kind: 'completed' });
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=7',
      '/v2/runs/run-1?afterSeq=7',
      '/v2/runs/run-1?afterSeq=9',
      '/v2/runs/run-1?afterSeq=9',
    ]);
  });

  it('keeps heartbeat pulses during duplicate-only polls and stops them after completion', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = driverFixture(
      [
        { status: 'running', events: [event(5)] },
        { status: 'running', events: [event(5)] },
        async () => {
          await blocked;
          return { ...completed, events: [event(5)] };
        },
      ],
      { pulseIntervalMs: 5 },
    );
    const onPulse = vi.fn();
    const pending = h.driver.executeTurn({ ...turn, onPulse });
    try {
      await vi.waitFor(() => expect(h.eventPolls()).toHaveLength(3));
      await vi.waitFor(() => expect(onPulse.mock.calls.length).toBeGreaterThan(3));
      const progressAt = onPulse.mock.calls[1]![0].lastProgressAt;
      expect(
        onPulse.mock.calls.slice(2).every(([pulse]) => pulse.lastProgressAt === progressAt),
      ).toBe(true);
    } finally {
      release();
      await pending;
    }
    const count = onPulse.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(onPulse).toHaveBeenCalledTimes(count);
  });

  it('preserves AbortSignal cancellation while a cursor-bearing request is pending', async () => {
    const controller = new AbortController();
    const reason = new Error('turn cancelled');
    const h = driverFixture([
      { status: 'running', events: [event(8)] },
      (signal: AbortSignal) => {
        queueMicrotask(() => controller.abort(reason));
        return untilAborted(signal);
      },
    ]);
    const recordProcess = vi.fn();
    await expect(
      h.driver.executeTurn({ ...turn, signal: controller.signal, recordProcess }),
    ).rejects.toBe(reason);
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=8',
      '/v2/runs/run-1',
    ]);
    expect(h.eventPolls()[1]!.signal.aborted).toBe(true);
    expect(h.requests.find(({ path }) => path.endsWith('/cancel'))!.signal.aborted).toBe(false);
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('cancels the poll delay without sending another event poll', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel during delay');
    const h = driverFixture([{ status: 'running', events: [event(1)] }], { pollIntervalMs: 100 });
    const onPulse = vi.fn(() => {
      if (onPulse.mock.calls.length === 2) controller.abort(reason);
    });
    await expect(
      h.driver.executeTurn({ ...turn, signal: controller.signal, onPulse }),
    ).rejects.toBe(reason);
    expect(h.eventPolls().map(({ path }) => path)).toEqual(['/v2/runs/run-1', '/v2/runs/run-1']);
  });

  it('times out a delta request and preserves daemon-unavailable classification and stop confirmation', async () => {
    const h = driverFixture([{ status: 'running', events: [event(6)] }, untilAborted], {
      requestTimeoutMs: 10,
      maxDaemonFailures: 1,
    });
    const recordProcess = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, recordProcess })).rejects.toThrow(
      'daemon unavailable',
    );
    expect(h.eventPolls()[1]!.path).toBe('/v2/runs/run-1?afterSeq=6');
    expect(h.eventPolls()[1]!.signal.reason).toMatchObject({ name: 'TimeoutError' });
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('honors cancellation before retrying a rejected cursor without its query', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel during cursor rejection');
    const h = driverFixture([
      { status: 'running', events: [event(6)] },
      () => {
        controller.abort(reason);
        return Response.json({}, { status: 404 });
      },
    ]);
    const recordProcess = vi.fn();
    await expect(
      h.driver.executeTurn({ ...turn, signal: controller.signal, recordProcess }),
    ).rejects.toBe(reason);
    expect(h.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /v2/threads',
      'POST /v2/threads/thread-1/turns',
      'GET /v2/runs/run-1',
      'GET /v2/runs/run-1?afterSeq=6',
      'POST /v2/runs/run-1/cancel',
      'GET /v2/runs/run-1',
    ]);
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('keeps the request timeout and failure limit on a legacy fallback', async () => {
    const h = driverFixture(
      [{ status: 'running', events: [event(6)] }, Response.json({}, { status: 404 }), untilAborted],
      { requestTimeoutMs: 10, maxDaemonFailures: 1 },
    );
    const recordProcess = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, recordProcess })).rejects.toThrow(
      'daemon unavailable',
    );
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=6',
      '/v2/runs/run-1',
      '/v2/runs/run-1',
    ]);
    expect(h.eventPolls()[2]!.signal.reason).toMatchObject({ name: 'TimeoutError' });
    expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
  });

  it('classifies a quota diagnostic on a 404 before considering cursor fallback', async () => {
    // Keep the advertised reset in the future independently of the test date.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00.000Z'));
    const h = driverFixture([
      { status: 'running', events: [event(6)] },
      Response.json({ code: 'subscription_window_exhausted', resetsAt: reset }, { status: 404 }),
    ]);
    await expect(h.driver.executeTurn(turn)).resolves.toMatchObject({
      kind: 'quota',
      quota: { state: 'paused_limit', resetsAt: reset },
    });
    expect(h.eventPolls()).toHaveLength(2);
    expect(h.requests.some(({ path }) => path.endsWith('/cancel'))).toBe(false);
  });

  it.each(['http', 'snapshot'] as const)(
    'classifies a %s quota after earlier events without retrying',
    async (kind) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00.000Z'));
      const diagnostic = { code: 'subscription_window_exhausted', resetsAt: reset };
      const h = driverFixture([
        { status: 'running', events: [{ seq: 3, type: 'usage', usage: { input_tokens: 12 } }] },
        kind === 'http'
          ? Response.json({ error: diagnostic }, { status: 429 })
          : { status: 'failed', error: diagnostic, events: [event(3)] },
      ]);
      await expect(h.driver.executeTurn(turn)).resolves.toMatchObject({
        kind: 'quota',
        quota: { state: 'paused_limit', resetsAt: reset },
        tokenUsage: { inputTokens: 12 },
      });
      expect(h.eventPolls()).toHaveLength(2);
      expect(h.requests.some(({ path }) => path.endsWith('/cancel'))).toBe(false);
    },
  );

  it.each([
    ['HTTP error', () => Response.json({}, { status: 503 }), 'daemon unavailable'],
    ['transport error', () => new Error('connection reset'), 'daemon unavailable'],
    ['malformed JSON', () => new Response('{'), 'daemon unavailable'],
    ['invalid envelope', () => ({ events: [event(100)] }), 'invalid run'],
  ] as const)(
    'preserves %s failure classification and its last successful cursor',
    async (_label, failure, message) => {
      const h = driverFixture([{ status: 'running', events: [event(4)] }, failure(), failure()], {
        maxDaemonFailures: 2,
      });
      await expect(h.driver.executeTurn(turn)).rejects.toThrow(message);
      expect(h.eventPolls().map(({ path }) => path)).toEqual([
        '/v2/runs/run-1',
        '/v2/runs/run-1?afterSeq=4',
        '/v2/runs/run-1?afterSeq=4',
        '/v2/runs/run-1',
      ]);
    },
  );

  it.each([
    ['missing run', () => Response.json({}, { status: 404 }), 'daemon unavailable'],
    ['transport error', () => new Error('connection reset'), 'daemon unavailable'],
    ['malformed JSON', () => new Response('{'), 'daemon unavailable'],
    ['invalid envelope', () => ({ events: [event(100)] }), 'invalid run'],
  ] as const)(
    'bounds %s failures after falling back to the bare run path',
    async (_label, failure, message) => {
      const h = driverFixture(
        [
          { status: 'running', events: [event(4)] },
          Response.json({}, { status: 404 }),
          failure(),
          failure(),
        ],
        { maxDaemonFailures: 2 },
      );
      const recordProcess = vi.fn();
      await expect(h.driver.executeTurn({ ...turn, recordProcess })).rejects.toThrow(message);
      expect(h.eventPolls().map(({ path }) => path)).toEqual([
        '/v2/runs/run-1',
        '/v2/runs/run-1?afterSeq=4',
        '/v2/runs/run-1',
        '/v2/runs/run-1',
        '/v2/runs/run-1',
      ]);
      expect(recordProcess.mock.calls).toEqual([['starting'], [undefined]]);
    },
  );

  it('honors failed terminal status in a duplicate-only response and finishes active steps', async () => {
    const h = driverFixture([
      { status: 'running', events: [tool(1)] },
      { status: 'failed', error: { message: 'run failed' }, events: [tool(1)] },
    ]);
    const onPulse = vi.fn();
    await expect(h.driver.executeTurn({ ...turn, onPulse })).rejects.toThrow('run failed');
    expect(onPulse.mock.calls.at(-1)?.[0]).toMatchObject({
      stepCount: 1,
      recentSteps: [expect.objectContaining({ durationMs: expect.any(Number) })],
    });
    expect(h.requests.some(({ path }) => path.endsWith('/cancel'))).toBe(false);
  });

  it('keeps invalid completed outcomes distinct from poll failures', async () => {
    const h = driverFixture([
      { status: 'running', events: [event(1)] },
      { status: 'completed', output: {}, events: [event(1)] },
    ]);
    await expect(h.driver.executeTurn(turn)).rejects.toBeInstanceOf(InvalidProviderOutcome);
    expect(h.requests.some(({ path }) => path.endsWith('/cancel'))).toBe(false);
  });

  it('settles the run and preserves progress callback errors', async () => {
    const reason = new Error('pulse callback failed');
    const h = driverFixture([
      { status: 'running', events: [event(1)] },
      { status: 'running', events: [event(2)] },
    ]);
    const onPulse = vi.fn(() => {
      if (onPulse.mock.calls.length === 3) throw reason;
    });
    await expect(h.driver.executeTurn({ ...turn, onPulse })).rejects.toBe(reason);
    expect(h.eventPolls().map(({ path }) => path)).toEqual([
      '/v2/runs/run-1',
      '/v2/runs/run-1?afterSeq=1',
      '/v2/runs/run-1',
    ]);
  });

  it('retains the lease when cancellation cannot confirm a terminal run', async () => {
    const controller = new AbortController();
    const h = driverFixture(
      [
        { status: 'running', events: [event(1)] },
        (signal: AbortSignal) => {
          queueMicrotask(() => controller.abort());
          return untilAborted(signal);
        },
      ],
      { cancelConfirmTimeoutMs: 0 },
    );
    const recordProcess = vi.fn();
    await expect(
      h.driver.executeTurn({ ...turn, signal: controller.signal, recordProcess }),
    ).rejects.toBeInstanceOf(ClaudexorRunActiveError);
    expect(recordProcess.mock.calls).toEqual([['starting']]);
  });
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function managerFixture(kind: 'memory' | 'sqlite', hostIds = ['central']) {
  const database = kind === 'sqlite' ? new Database(':memory:') : undefined;
  database?.exec(SCHEMA_SQL);
  const clock = new FakeClock(new Date('2027-01-01T00:00:00.000Z'));
  const bodies = new Map<string, unknown>();
  const requests: string[] = [];
  const manager = new ClaudexorManager({
    hosts: hostIds.map((hostId, index) => ({
      hostId,
      mode: 'attach',
      baseUrl: `http://127.0.0.1:${47321 + index}`,
    })),
    clock,
    database,
    fetch: vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const hostId = hostIds[Number(url.port) - 47321]!;
      const key = `${hostId}${url.pathname}`;
      requests.push(key);
      if (url.pathname === '/v2/handshake') return Response.json({});
      const body = bodies.get(key) ?? [];
      if (body instanceof Error) throw body;
      return body instanceof Response ? body : Response.json(body);
    }),
  });
  cleanups.push(async () => {
    await manager.stopAll();
    database?.close();
  });
  // Seed the real store and observe writes without changing its implementation.
  const store = (manager as unknown as { store: ClaudexorAccountStore }).store;
  for (const hostId of hostIds) {
    store.upsert({
      accountId: `${hostId}-account`,
      hostId,
      harness: 'claude',
      profileId: 'alice',
      ownerGithubUserId: '101',
      ownerGithubLogin: 'alice',
      enabled: true,
      quotaState: 'ok',
      resetsAt: null,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
    });
  }
  const update = vi.spyOn(store, 'update');
  return { manager, store, update, clock, bodies, requests };
}

const poolEntry = { harness: 'claude', profileId: 'alice', state: 'paused_limit', resetsAt: reset };

describe.each(['memory', 'sqlite'] as const)('ClaudexorManager %s refresh', (kind) => {
  it('compares equivalent ISO reset timestamps without rewriting legacy stored values', async () => {
    const h = managerFixture(kind);
    h.store.update(
      'central-account',
      {
        quotaState: 'paused_limit',
        resetsAt: reset.replace('.000Z', '.0Z'),
      },
      h.clock.now().toISOString(),
    );
    const before = h.manager.listAccounts();
    h.update.mockClear();
    h.clock.advanceMs(1_000);
    h.bodies.set('central/v2/account-pools', [
      { ...poolEntry, resetsAt: reset.replace('.000Z', 'Z') },
    ]);
    expect(await h.manager.refreshAccounts()).toMatchObject([
      { hostId: 'central', entries: [{ state: 'paused_limit', resetsAt: reset }] },
    ]);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.manager.listAccounts()).toEqual(before);
  });

  it('skips unchanged normalized snapshots and updates only changed synchronized fields', async () => {
    const h = managerFixture(kind);
    h.bodies.set('central/v2/account-pools', [poolEntry]);
    await h.manager.refreshAccounts();
    expect(h.update).toHaveBeenCalledTimes(1);
    const before = h.manager.listAccounts();
    const health = h.manager.poolHealth();
    h.update.mockClear();
    h.clock.advanceMs(1_000);
    h.bodies.set('central/v2/account-pools', {
      profiles: [
        {
          provider: 'claude',
          profile: 'alice',
          status: 'EXHAUSTED',
          reset_at: Date.parse(reset),
          disabled: true,
          ignored: 'metadata',
        },
      ],
    });
    await h.manager.refreshAccounts();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.manager.listAccounts()).toEqual(before);
    expect(h.manager.poolHealth()).toEqual(health);
    if (kind === 'memory') expect(h.manager.getAccount('central-account')).toBe(before[0]);
    h.bodies.set('central/v2/quota', [{ ...poolEntry, state: 'healthy', resetsAt: null }]);
    await h.manager.refreshAccounts();
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.manager.getAccount('central-account')).toMatchObject({
      quotaState: 'ok',
      resetsAt: null,
      enabled: true,
      updatedAt: h.clock.now().toISOString(),
    });
    // The pools payload still differs, but the complete normalized result is unchanged.
    h.update.mockClear();
    h.clock.advanceMs(1_000);
    await h.manager.refreshAccounts();
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each(['getAccountPools', 'getQuota'] as const)(
    'keeps %s compatible and avoids redundant writes',
    async (method) => {
      const h = managerFixture(kind);
      const path = method === 'getAccountPools' ? '/v2/account-pools' : '/v2/quota';
      h.bodies.set(`central${path}`, [poolEntry, { ...poolEntry, profileId: 'unmanaged' }]);
      await h.manager[method]();
      expect(h.update).toHaveBeenCalledTimes(1);
      const before = h.manager.listAccounts();
      h.clock.advanceMs(1_000);
      h.update.mockClear();
      await h.manager[method]();
      expect(h.update).not.toHaveBeenCalled();
      expect(h.manager.listAccounts()).toEqual(before);
      expect(h.requests.filter((path) => !path.endsWith('/handshake'))).toEqual([
        `central${path}`,
        `central${path}`,
      ]);
    },
  );

  it.each(['http', 'transport', 'json'] as const)(
    'leaves stored accounts and pool health unchanged when a later %s fetch fails',
    async (failure) => {
      const h = managerFixture(kind);
      const before = h.manager.listAccounts();
      const health = h.manager.poolHealth();
      h.bodies.set('central/v2/account-pools', [poolEntry]);
      h.bodies.set(
        'central/v2/quota',
        failure === 'http'
          ? Response.json({}, { status: 503 })
          : failure === 'json'
            ? new Response('{')
            : new Error('connection reset'),
      );
      await expect(h.manager.refreshAccounts()).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
      expect(h.requests.filter((path) => !path.endsWith('/handshake'))).toEqual([
        'central/v2/account-pools',
        'central/v2/quota',
      ]);
      expect(h.update).not.toHaveBeenCalled();
      expect(h.manager.listAccounts()).toEqual(before);
      expect(h.manager.poolHealth()).toEqual(health);
      if (kind === 'memory') expect(h.manager.getAccount('central-account')).toBe(before[0]);
      h.bodies.set('central/v2/quota', []);
      await h.manager.refreshAccounts();
      expect(h.update).toHaveBeenCalledTimes(1);
      expect(h.manager.getAccount('central-account')).toMatchObject({
        quotaState: 'paused_limit',
        resetsAt: reset,
      });
    },
  );

  it('fetches all selected hosts before applying any account or pool changes', async () => {
    const h = managerFixture(kind, ['central', 'secondary']);
    const before = h.manager.listAccounts();
    const health = h.manager.poolHealth();
    h.bodies.set('central/v2/account-pools', [poolEntry]);
    h.bodies.set('secondary/v2/account-pools', new Error('later host unavailable'));
    await expect(h.manager.refreshAccounts()).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.manager.listAccounts()).toEqual(before);
    expect(h.manager.poolHealth()).toEqual(health);
    expect(h.requests).toContain('central/v2/quota');
    expect(h.requests).toContain('secondary/v2/account-pools');
    h.requests.length = 0;
    await h.manager.refreshAccounts('central');
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.requests.every((path) => path.startsWith('central/'))).toBe(true);
    expect(h.manager.getAccount('secondary-account')).toEqual(
      before.find((account) => account.hostId === 'secondary'),
    );
  });
});
