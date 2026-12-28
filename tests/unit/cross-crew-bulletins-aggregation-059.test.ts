import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewBulletinKind } from '../../src/domain/cross-crew';
import { BusService } from '../../src/services/bus';
import {
  BULLETIN_MAX_BYTES,
  BULLETIN_MAX_ENTRIES,
  CrossCrewBulletins,
} from '../../src/services/cross-crew-bulletins';
import { WakeupRegistry } from '../../src/services/wakeup';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { authorized, now, scopeId, seedRun, tenantId } from '../helpers/cross-crew-bulletins';

describe.each(['memory', 'sqlite'] as const)('%s cross-crew bulletin aggregation', (adapter) => {
  let directory: string;
  let store: Store;
  let clock: FakeClock;
  let wakeup: WakeupRegistry;
  let bus: BusService;
  let service: CrossCrewBulletins;

  function connect() {
    wakeup = new WakeupRegistry();
    bus = new BusService(store, clock, wakeup, 65_536);
    service = new CrossCrewBulletins(store, clock, bus, tenantId);
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-bulletins-059-'));
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(join(directory, 'db'));
    clock = new FakeClock(new Date(now));
    seedRun(store, 'source');
    seedRun(store, 'target');
    connect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function publish(
    milestoneId = 'plan:1',
    overrides: Partial<Parameters<CrossCrewBulletins['publish']>[0]> = {},
  ) {
    return authorized(() =>
      service.publish({
        scopeId,
        sourceRunId: 'source',
        milestoneId,
        kind: 'peer_planned',
        summary: 'Plan ready',
        paths: ['src/common/api.ts'],
        ...overrides,
      }),
    );
  }

  const aggregate = (runId = 'target') => store.getSharedRun(tenantId, runId)!.bulletins!;
  const inbox = (runId = 'target') =>
    store.listPendingInbox(
      tenantId,
      store.getSharedRun(tenantId, runId)!.coordination!.coordinatorActorId,
      10_000,
    );

  it('publishes the typed bulletin via the bus and persists an additive target aggregate', () => {
    const before = store.getSharedRun(tenantId, 'target')!;
    const signal = vi.spyOn(wakeup, 'signal');
    const [bulletin] = publish();
    expect(bulletin).toEqual({
      bulletinId: expect.any(String),
      scopeId,
      sourceRunId: 'source',
      targetRunId: 'target',
      kind: 'peer_planned',
      summary: 'Plan ready',
      paths: ['src/common/api.ts'],
      createdAt: now,
    });
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]!.message).toMatchObject({ type: 'event', body: bulletin });
    expect(aggregate()).toEqual({
      entries: [bulletin],
      summary: 'Plan ready',
      paths: ['src/common/api.ts'],
      updatedAt: now,
    });
    expect(store.getSharedRun(tenantId, 'target')).toEqual({
      ...before,
      bulletins: aggregate(),
      pendingBulletins: [bulletin],
    });
    expect(store.getSharedRun(tenantId, 'source')!.bulletins).toBeUndefined();
    expect(signal).toHaveBeenCalledOnce();
  });

  it('deduplicates by milestone identity independent of prose, paths, clock and service instance', () => {
    const first = publish();
    const retained = structuredClone(aggregate());
    clock.advanceMs(60_000);
    connect();
    expect(
      publish('plan:1', { summary: 'Retried prose', paths: ['other', 'src/common/api.ts'] }),
    ).toEqual([]);
    expect(aggregate()).toEqual(retained);
    expect(inbox()).toHaveLength(1);
    expect(publish('plan:2')[0]!.bulletinId).not.toBe(first[0]!.bulletinId);
  });

  it('does not redeliver an acknowledged milestone or reinsert it into consumed metadata', () => {
    publish();
    const messageId = inbox()[0]!.message.id;
    const target = store.getSharedRun(tenantId, 'target')!;
    authorized(() =>
      bus.ack({ tenantId, actorId: target.coordination!.coordinatorActorId }, [messageId]),
    );
    delete target.bulletins;
    store.putSharedRun(target);
    connect();
    expect(publish()).toEqual([]);
    expect(inbox()).toEqual([]);
    expect(store.getSharedRun(tenantId, 'target')!.bulletins).toBeUndefined();
    expect(publish('new')).toHaveLength(1);
  });

  it.each<CrossCrewBulletinKind>([
    'peer_planned',
    'peer_shipped_task',
    'peer_contract_changed',
    'merge_conflict_detected',
    'peer_pr_merged',
    'peer_failed',
  ])('supports the typed %s milestone', (kind) => {
    expect(publish('event', { kind })[0]!.kind).toBe(kind);
  });

  it('namespaces identities by kind, source and target', () => {
    seedRun(store, 'second-source');
    seedRun(store, 'second-target');
    const published = [
      ...publish('same'),
      ...publish('same', { kind: 'peer_contract_changed' }),
      ...publish('same', { sourceRunId: 'second-source' }),
    ];
    expect(published).toHaveLength(9);
    expect(new Set(published.map((entry) => entry.bulletinId)).size).toBe(9);
  });

  it('coalesces summaries and exact paths per target without duplicating repeated values', () => {
    publish('first', { summary: 'API updated', paths: ['src/common/b.ts', 'src/common/a.ts'] });
    publish('second', { summary: 'Tests shipped', paths: ['src/common/a.ts', 'test/api.ts'] });
    publish('third', { summary: 'API updated', paths: ['src/common/b.ts'] });
    expect(aggregate().entries).toHaveLength(3);
    expect(aggregate().summary).toBe('API updated\nTests shipped');
    expect(aggregate().paths).toEqual(['src/common/a.ts', 'src/common/b.ts', 'test/api.ts']);
    expect(store.getSharedRun(tenantId, 'target')!.coordination!.invitations).toEqual([]);
    expect(store.getSharedRun(tenantId, 'target')!.coordination!.assignments).toEqual([]);
  });

  it('bounds burst entries and does not replay milestones evicted from the aggregate', () => {
    const first = publish('burst:0')[0]!;
    for (let index = 1; index < BULLETIN_MAX_ENTRIES + 12; index++) {
      publish(`burst:${index}`, { summary: `Change ${index}`, paths: [`src/common/${index}.ts`] });
    }
    const retained = structuredClone(aggregate());
    expect(retained.entries).toHaveLength(BULLETIN_MAX_ENTRIES);
    expect(retained.entries.map((entry) => entry.bulletinId)).not.toContain(first.bulletinId);
    expect(retained.summary).not.toContain('Plan ready');
    expect(retained.paths).not.toContain('src/common/api.ts');
    expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThanOrEqual(BULLETIN_MAX_BYTES);
    if (adapter === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    connect();
    expect(publish('burst:0')).toEqual([]);
    expect(aggregate()).toEqual(retained);
    expect(inbox()).toHaveLength(BULLETIN_MAX_ENTRIES + 12);
  });

  it('bounds serialized UTF-8 bytes by evicting whole entries and preserves every retained path', () => {
    const paths = Array.from(
      { length: 10 },
      (_, index) => `src/common/${index}-${'路径\\\"'.repeat(90)}.ts`,
    );
    for (const [index, path] of paths.entries()) {
      publish(`bytes:${index}`, { summary: `Change ${index} ${'🛠'.repeat(200)}`, paths: [path] });
      const state = aggregate();
      expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThanOrEqual(
        BULLETIN_MAX_BYTES,
      );
      expect(state.paths.every((value) => paths.includes(value))).toBe(true);
      expect(state.paths).toEqual(
        [...new Set(state.entries.flatMap((entry) => entry.paths))].sort(),
      );
      expect(state.paths).toContain(path);
    }
    expect(aggregate().entries.length).toBeLessThan(10);
    expect(aggregate().paths).not.toContain(paths[0]);
  });

  it('rejects a single oversized event atomically rather than clipping a path or summary', () => {
    publish();
    const retained = structuredClone(aggregate());
    for (const overrides of [
      { paths: [`src/${'long'.repeat(BULLETIN_MAX_BYTES)}.ts`] },
      { summary: '🛠'.repeat(BULLETIN_MAX_BYTES) },
    ]) {
      expect(() => publish('too-large', overrides)).toThrow(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
      expect(aggregate()).toEqual(retained);
      expect(inbox()).toHaveLength(1);
    }
  });

  it('rolls back all target aggregates and deliveries if any bus publication fails', () => {
    seedRun(store, 'second-target');
    const signal = vi.spyOn(wakeup, 'signal');
    const original = bus.send.bind(bus);
    vi.spyOn(bus, 'send')
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => {
        throw new Error('injected delivery failure');
      });
    expect(() => publish()).toThrow('injected delivery failure');
    expect(store.getSharedRun(tenantId, 'target')!.bulletins).toBeUndefined();
    expect(store.getSharedRun(tenantId, 'second-target')!.bulletins).toBeUndefined();
    expect(inbox()).toEqual([]);
    expect(inbox('second-target')).toEqual([]);
    expect(signal).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(publish()).toHaveLength(2);
  });

  it('retains aggregate and idempotency through reload, then incorporates new milestones', () => {
    publish();
    publish('second', { summary: 'Contract ready', paths: ['src/common/contract.ts'] });
    const retained = structuredClone(aggregate());
    if (adapter === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    connect();
    expect(aggregate()).toEqual(retained);
    expect(publish()).toEqual([]);
    expect(inbox()).toHaveLength(2);
    clock.advanceMs(1_000);
    publish('third', { summary: 'Shipped', kind: 'peer_shipped_task' });
    expect(aggregate().entries).toHaveLength(3);
    expect(aggregate().paths).toEqual(['src/common/api.ts', 'src/common/contract.ts']);
    expect(aggregate().updatedAt).toBe(clock.now().toISOString());
  });
});
