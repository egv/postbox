import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { BusService } from '../../src/services/bus';
import { SharedConflicts } from '../../src/services/shared/shared-conflicts';
import { WakeupRegistry } from '../../src/services/wakeup';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { authorized, now, scopeId, seedRun, tenantId } from '../helpers/cross-crew-bulletins';

describe.each(['memory', 'sqlite'] as const)('%s conflict warning persistence', (adapter) => {
  let store: Store;
  let clock: FakeClock;
  let bus: BusService;
  let service: SharedConflicts;

  beforeEach(() => {
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    clock = new FakeClock(new Date(now));
    bus = new BusService(store, clock, new WakeupRegistry(), 65_536);
    service = new SharedConflicts(store, clock, bus, tenantId);
    seedRun(store, 'source', { territory: ['source'], state: 'done' });
    seedRun(store, 'target', { territory: ['target'] });
    seedRun(store, 'unrelated', { territory: ['source', 'target'] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
  });
  const metadata = (runId: string) => store.getSharedRun(tenantId, runId)!;
  const inbox = (runId: string) =>
    store.listPendingInbox(tenantId, metadata(runId).coordination!.coordinatorActorId, 10_000);
  function report(
    paths = ['src/a.ts'],
    publicationId = 'published:task:0:sha',
    peerRunId = 'target',
  ) {
    return authorized(() =>
      service.report({
        scopeId,
        runId: 'source',
        publicationId,
        conflicts: [{ peerRunId, paths }],
      }),
    );
  }

  it('records bilateral warnings and delivers to both planners without declaration routing', () => {
    expect(report()).toEqual({
      conflicts: [{ peerRunId: 'target', paths: ['src/a.ts'], reportedAt: now }],
    });
    for (const [runId, peerRunId] of [
      ['source', 'target'],
      ['target', 'source'],
    ]) {
      expect(metadata(runId!).crossCrewConflictWarnings).toEqual([
        { peerRunId, paths: ['src/a.ts'], reportedAt: now },
      ]);
      expect(metadata(runId!).pendingBulletins).toHaveLength(1);
      expect(inbox(runId!)).toHaveLength(1);
      expect(inbox(runId!)[0]!.message.body).toMatchObject({
        kind: 'merge_conflict_detected',
        sourceRunId: peerRunId,
        targetRunId: runId,
        paths: ['src/a.ts'],
      });
    }
    expect(metadata('unrelated').crossCrewConflictWarnings).toBeUndefined();
    expect(inbox('unrelated')).toEqual([]);
  });

  it('coalesces repeated reports and duplicate peers across request IDs and restarts', () => {
    const first = report(['src/b.ts', 'src/a.ts', 'src/a.ts']);
    clock.advanceMs(1000);
    service = new SharedConflicts(store, clock, bus, tenantId);
    expect(report(['src/a.ts', 'src/b.ts'])).toEqual(first);
    expect(inbox('source')).toHaveLength(1);
    expect(inbox('target')).toHaveLength(1);
    const result = authorized(() =>
      service.report({
        scopeId,
        runId: 'source',
        publicationId: 'published:next',
        conflicts: [
          { peerRunId: 'target', paths: ['src/c.ts'] },
          { peerRunId: 'target', paths: ['src/d.ts', 'src/c.ts'] },
        ],
      }),
    );
    expect(result.conflicts).toEqual([
      {
        peerRunId: 'target',
        paths: ['src/c.ts', 'src/d.ts'],
        reportedAt: clock.now().toISOString(),
      },
    ]);
    expect(metadata('source').crossCrewConflictWarnings).toHaveLength(1);
    expect(metadata('target').crossCrewConflictWarnings).toHaveLength(1);
    expect(inbox('target')).toHaveLength(2);
    expect(metadata('target').bulletins?.paths).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      'src/d.ts',
    ]);
  });

  it('sanitizes stored and delivered paths without clipping filenames', () => {
    const paths = [
      'src/z.ts',
      'src/a.ts',
      'src/z.ts',
      '.env',
      '.ssh/id_rsa',
      '.git/config',
      'src/password.txt',
      'src/ghp_abcd.ts',
      '../escape',
      '/absolute',
      'src/../escape',
      'src/line\nbreak',
      'src/file name',
      'src/' + 'a'.repeat(241),
    ];
    expect(report(paths).conflicts[0]!.paths).toEqual(['src/a.ts', 'src/z.ts']);
    expect(metadata('target').crossCrewConflictWarnings?.[0]?.paths).toEqual([
      'src/a.ts',
      'src/z.ts',
    ]);
    expect(inbox('target')[0]!.message.body).toMatchObject({ paths: ['src/a.ts', 'src/z.ts'] });
    expect(report(['.env', 'src/token_secret'], 'all-withheld').conflicts[0]!.paths).toEqual([]);
    expect(metadata('source').crossCrewConflictWarnings).toHaveLength(1);
  });

  it('cleans malformed historical warning records when accepting a report', () => {
    const source = metadata('source');
    Object.assign(source, {
      crossCrewConflictWarnings: [
        null,
        { peerRunId: 'target', paths: 'malformed', reportedAt: now },
        {
          peerRunId: 'unrelated',
          paths: ['src/public.ts', '.env'],
          reportedAt: now,
          privateData: 'hidden',
        },
        { peerRunId: 'missing', paths: ['src/missing.ts'], reportedAt: now },
      ],
    });
    store.putSharedRun(source);
    report();
    expect(metadata('source').crossCrewConflictWarnings).toEqual([
      { peerRunId: 'unrelated', paths: ['src/public.ts'], reportedAt: now },
      { peerRunId: 'target', paths: ['src/a.ts'], reportedAt: now },
    ]);
  });

  it('bounds path and warning counts while keeping the most recent report', () => {
    expect(
      report(Array.from({ length: 60 }, (_, i) => `src/${String(i).padStart(3, '0')}.ts`))
        .conflicts[0]!.paths,
    ).toHaveLength(20);
    for (let i = 0; i < 55; i++) {
      const peerRunId = `peer-${String(i).padStart(3, '0')}`;
      seedRun(store, peerRunId);
      clock.advanceMs(1);
      report(['src/a.ts'], `publication-${i}`, peerRunId);
    }
    const warnings = metadata('source').crossCrewConflictWarnings!;
    expect(warnings).toHaveLength(50);
    expect(warnings.at(-1)?.peerRunId).toBe('peer-054');
    expect(warnings.some(({ peerRunId }) => peerRunId === 'target')).toBe(false);
    expect(
      warnings.every(
        (warning) => Object.keys(warning).sort().join(',') === 'paths,peerRunId,reportedAt',
      ),
    ).toBe(true);
  });

  it.each(['missing', 'foreign-scope', 'foreign-tenant', 'self'])(
    'rejects %s peers before any warning or bulletin is written',
    (peer) => {
      if (peer === 'foreign-scope') seedRun(store, peer, { scopeId: 'other' });
      if (peer === 'foreign-tenant') seedRun(store, peer, { tenantId: 'shared:other' });
      expect(() =>
        authorized(() =>
          service.report({
            scopeId,
            runId: 'source',
            publicationId: 'publication',
            conflicts: [
              { peerRunId: 'target', paths: ['src/a.ts'] },
              { peerRunId: peer === 'self' ? 'source' : peer, paths: ['src/b.ts'] },
            ],
          }),
        ),
      ).toThrow();
      expect(metadata('source').crossCrewConflictWarnings).toBeUndefined();
      expect(metadata('target').crossCrewConflictWarnings).toBeUndefined();
      expect(inbox('source')).toEqual([]);
      expect(inbox('target')).toEqual([]);
    },
  );

  it('rolls back both warnings, bulletin queues and bus messages if the second send fails', () => {
    const send = bus.send.bind(bus);
    vi.spyOn(bus, 'send')
      .mockImplementationOnce(send)
      .mockImplementationOnce(() => {
        throw new Error('injected failure');
      });
    expect(() => report()).toThrow('injected failure');
    for (const runId of ['source', 'target']) {
      expect(metadata(runId).crossCrewConflictWarnings).toBeUndefined();
      expect(metadata(runId).pendingBulletins).toBeUndefined();
      expect(inbox(runId)).toEqual([]);
    }
    vi.restoreAllMocks();
    report();
    expect(inbox('source')).toHaveLength(1);
    expect(inbox('target')).toHaveLength(1);
  });
});
