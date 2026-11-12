import { describe, expect, it } from 'vitest';
import {
  createCrewOrganizer,
  type NativeAdapter,
  type ThreadView,
} from '../../bb-plugin-postbox/crew-organizer';
import type { RunDetail } from '../../bb-plugin-postbox/server';
import {
  auditCrewCoverage,
  createHistoricalRunSource,
  loadHistoricalCatalog,
  parseHistoricalCatalog,
} from '../../bb-plugin-postbox/crew-organizer-history';

const run = (id: string, thread = id): RunDetail => ({
  id,
  title: `Crew ${id}`,
  state: 'done',
  createdAt: '2026-01-01T00:00:00Z',
  summary: null,
  members: [
    {
      id: `member-${id}`,
      role: 'worker',
      state: 'finished',
      bbThreadId: thread,
      currentActivity: null,
    },
  ],
  tasks: [],
});
const catalog = (runs: RunDetail[]) => ({
  version: 1,
  source: {
    databasePath: '/old/postbox.db',
    sha256: 'a'.repeat(64),
    capturedAt: '2026-01-01T00:00:00Z',
  },
  runs,
});
const live = (runs: RunDetail[]) => ({
  listRuns: async () =>
    runs.map((r) => ({
      id: r.id,
      title: r.title,
      state: r.state,
      createdAt: r.createdAt,
      counts: { tasks: 0, shipped: 0, needsHuman: 0, failed: 0, blocked: 0 },
    })),
  getRun: async (id: string) => structuredClone(runs.find((r) => r.id === id)!),
});
const thread = (id: string): ThreadView => ({
  id,
  title: `postbox worker ${id}`,
  parentThreadId: 'user-parent',
  archivedAt: null,
  deletedAt: null,
  pinnedAt: null,
  status: 'idle',
  runtimeStatus: 'idle',
  background: 0,
  queued: 0,
  environmentId: 'shared',
});

describe('historical catalog', () => {
  it('rejects malformed, ambiguous, and nonterminal catalogs', () => {
    const one = run('one');
    for (const value of [
      catalog([one, one]),
      catalog([
        one,
        { ...run('two'), members: [{ ...run('two').members[0]!, id: one.members[0]!.id }] },
      ]),
      catalog([
        one,
        { ...run('two'), members: [{ ...run('two').members[0]!, bbThreadId: 'one' }] },
      ]),
      catalog([{ ...one, state: 'executing' }]),
      catalog([{ ...one, createdAt: 'not-a-date' }]),
      catalog([{ ...one, members: [{ ...one.members[0]!, state: 'bogus' }] }]),
      catalog([
        {
          ...one,
          tasks: [
            {
              id: 't',
              description: 'task',
              dependsOn: [],
              state: 'bogus',
              claimedBy: null,
              attempt: 0,
            },
          ],
        },
      ]),
      { ...catalog([one]), source: { ...catalog([]).source, sha256: 'bad' } },
      catalog([{ ...one, members: [{ ...one.members[0]!, bbThreadId: '' }] }]),
    ])
      expect(() => parseHistoricalCatalog(value)).toThrow();
  });
  it('loads only explicit files and reports bad files', async () => {
    expect(await loadHistoricalCatalog('./this-postbox-catalog-does-not-exist.json')).toBeNull();
    await expect(loadHistoricalCatalog('.')).rejects.toThrow();
    await expect(
      loadHistoricalCatalog('tests/unit/crew-organizer-history.test.ts'),
    ).rejects.toThrow();
  });
  it('gives live identities precedence and propagates live errors', async () => {
    const historical = parseHistoricalCatalog(
      catalog([
        run('same', 'old'),
        run('other', 'live-thread'),
        {
          ...run('member-collision'),
          members: [{ ...run('member-collision').members[0]!, id: 'member-live' }],
        },
        run('unique'),
      ]),
    );
    const source = createHistoricalRunSource(
      live([run('same', 'new'), run('live', 'live-thread')]),
      historical,
    );
    expect((await source.listRuns()).map((r) => r.id)).toEqual([
      'same',
      'live',
      'other',
      'member-collision',
      'unique',
    ]);
    expect((await source.getRun('same')).members[0]!.bbThreadId).toBe('new');
    expect((await source.getRun('other')).members).toEqual([]);
    expect((await source.getRun('member-collision')).members).toEqual([]);
    await expect(
      createHistoricalRunSource(
        {
          ...live([]),
          listRuns: async () => {
            throw new Error('offline');
          },
        },
        historical,
      ).listRuns(),
    ).rejects.toThrow('offline');
    await expect(
      createHistoricalRunSource(
        {
          ...live([run('x')]),
          getRun: async () => {
            throw new Error('broken');
          },
        },
        historical,
      ).listRuns(),
    ).rejects.toThrow('broken');
  });
  it('indexes once per inventory pass, refreshes live runs and observes membership changes', async () => {
    const records = [run('live-a'), run('live-b')];
    let reads = 0;
    const base = live(records);
    const counted = {
      ...base,
      getRun: async (id: string) => {
        reads++;
        return base.getRun(id);
      },
    };
    const source = createHistoricalRunSource(
      counted,
      parseHistoricalCatalog(catalog([run('legacy')])),
    );
    await source.listRuns();
    expect(reads).toBe(2);
    for (let i = 0; i < 4; i++) await source.getRun('legacy');
    expect(reads).toBe(2);
    records[0]!.state = 'executing';
    expect((await source.getRun('live-a')).state).toBe('executing');
    expect(reads).toBe(3);
    records[1]!.members[0]!.bbThreadId = 'legacy';
    await source.listRuns();
    expect((await source.getRun('legacy')).members).toEqual([]);
    expect(reads).toBe(5);
    const direct = createHistoricalRunSource(counted, null);
    await direct.listRuns();
    await direct.getRun('live-a');
    expect(reads).toBe(6);
  });
  it('reports bounded unknown candidates without adopting them', async () => {
    const source = createHistoricalRunSource(
      live([]),
      parseHistoricalCatalog(catalog([run('known')])),
    );
    const candidates = [
      thread('known'),
      ...Array.from({ length: 105 }, (_, i) => thread(`unknown-${i}`)),
      { ...thread('archived'), archivedAt: 1 },
      { ...thread('foreign'), title: 'unrelated' },
    ];
    const result = await auditCrewCoverage(source, candidates);
    expect(result).toMatchObject({ candidates: 106, matched: 1, unmatched: 105, omitted: 5 });
    expect(result.entries).toHaveLength(100);
  });
  it.each(['collision', 'failure'] as const)(
    'retains a historical candidate when live authority changes before archive: %s',
    async (change) => {
      const records: RunDetail[] = [];
      let failed = false;
      const base = live(records);
      const source = createHistoricalRunSource(
        {
          ...base,
          listRuns: async () => {
            if (failed) throw new Error('offline');
            return base.listRuns();
          },
        },
        parseHistoricalCatalog(catalog([run('legacy')])),
      );
      let archived = false;
      let reads = 0;
      const native: NativeAdapter = {
        get: async () => thread('legacy'),
        metadata: async () => null,
        setMetadata: async () => {},
        update: async () => {},
        safe: async () => {
          if (++reads === 3) {
            if (change === 'collision') records.push(run('new-live', 'legacy'));
            else failed = true;
          }
          return null;
        },
        descendants: async () => [],
        archive: async (id) => {
          archived = true;
          return [id];
        },
      };
      const result = await createCrewOrganizer(source, native).cleanup();
      expect(archived).toBe(false);
      expect(change === 'failure' ? result.errors : result.skipped).toBe(1);
    },
  );
  it('rechecks live authority after inspection before adopting a historical member', async () => {
    const records: RunDetail[] = [];
    const source = createHistoricalRunSource(
      live(records),
      parseHistoricalCatalog(catalog([run('legacy')])),
    );
    let writes = 0;
    const native: NativeAdapter = {
      get: async () => thread('legacy'),
      metadata: async () => {
        records.push(run('new-live', 'legacy'));
        return null;
      },
      setMetadata: async () => {
        writes++;
      },
      update: async () => {
        writes++;
      },
      safe: async () => null,
      descendants: async () => [],
      archive: async (id) => [id],
    };
    const result = await createCrewOrganizer(source, native).reconcile();
    expect(writes).toBe(0);
    expect(result.skipped).toBe(1);
  });
  it('bounds live reads across 28 live runs and 69 historical members', async () => {
    const records = Array.from({ length: 28 }, (_, i) => ({
      ...run(`live-${i}`),
      state: 'executing',
      members: [],
    }));
    const history = Array.from({ length: 69 }, (_, i) => run(`legacy-${i}`));
    const base = live(records);
    let reads = 0;
    const source = createHistoricalRunSource(
      {
        ...base,
        getRun: async (id) => {
          reads++;
          return base.getRun(id);
        },
      },
      parseHistoricalCatalog(catalog(history)),
    );
    const native: NativeAdapter = {
      get: async (id) => ({ ...thread(id), archivedAt: 1 }),
      metadata: async () => null,
      setMetadata: async () => {},
      update: async () => {},
      safe: async () => null,
      descendants: async () => [],
      archive: async (id) => [id],
    };
    const organizer = createCrewOrganizer(source, native);
    await organizer.cleanup();
    expect(reads).toBeLessThanOrEqual(250);
    reads = 0;
    await organizer.reconcile();
    expect(reads).toBeLessThanOrEqual(250);
    reads = 0;
    native.get = async (id) => thread(id);
    native.metadata = async (id) => ({ version: 1, runId: id, memberId: `member-${id}` });
    await organizer.reconcile();
    expect(reads).toBeLessThanOrEqual(250);
  });
  it('previews and cleans historical members through the same policy while preserving hazards and parent', async () => {
    const names = ['safe', 'pinned', 'managed', 'active', 'foreign'];
    const runs = names.map((id) => run(id));
    const source = createHistoricalRunSource(live([]), parseHistoricalCatalog(catalog(runs)));
    const threads = new Map(names.map((id) => [id, thread(id)]));
    threads.get('pinned')!.pinnedAt = 1;
    threads.get('active')!.status = 'active';
    const writes: string[] = [];
    const native: NativeAdapter = {
      get: async (id) => ({ ...threads.get(id)! }),
      metadata: async () => null,
      setMetadata: async (id) => {
        writes.push(id);
      },
      update: async (id) => {
        writes.push(id);
      },
      safe: async (id) =>
        id === 'managed'
          ? 'Managed worktree'
          : threads.get(id)!.pinnedAt
            ? 'pinned'
            : threads.get(id)!.status !== 'idle'
              ? 'active'
              : null,
      descendants: async (id) => (id === 'foreign' ? ['foreign-child'] : []),
      archive: async (id) => {
        writes.push(id);
        threads.get(id)!.archivedAt = 1;
        return [id];
      },
    };
    const organizer = createCrewOrganizer(source, native);
    expect((await organizer.previewCleanup()).eligible).toBe(1);
    expect(writes).toEqual([]);
    expect((await organizer.cleanup()).archived).toBe(1);
    expect(threads.get('safe')!.parentThreadId).toBe('user-parent');
    expect(names.filter((id) => threads.get(id)!.archivedAt)).toEqual(['safe']);
  });
});
