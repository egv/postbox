import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewDependency, CrossCrewPact } from '../../src/domain/cross-crew';
import { BusService } from '../../src/services/bus';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { WakeupRegistry } from '../../src/services/wakeup';
import { MemoryStore } from '../../src/store/memory';
import {
  authorized,
  now,
  scopeId,
  seedRun,
  seedTask,
  tenantId,
} from '../helpers/cross-crew-bulletins';

function pact(overrides: Partial<CrossCrewPact> = {}): CrossCrewPact {
  return {
    pactId: 'pact',
    tenantId,
    scopeId,
    proposerRunId: 'source',
    targetRunId: 'target',
    kind: 'shared_contract',
    terms: { reason: 'Shared interface', contracts: ['API'] },
    state: 'accepted',
    arbiterMode: 'hybrid',
    round: 1,
    expiresAt: '2026-12-20T10:10:00.000Z',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as CrossCrewPact;
}

function dependency(overrides: Partial<CrossCrewDependency> = {}): CrossCrewDependency {
  return {
    depId: 'dep',
    tenantId,
    scopeId,
    dependentRunId: 'target',
    upstreamRunId: 'source',
    state: 'waiting',
    gitMode: 'wait_only',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('059 bulletin relevance from complete persisted state', () => {
  let store: MemoryStore;
  let service: CrossCrewBulletins;

  beforeEach(() => {
    store = new MemoryStore();
    const clock = new FakeClock(new Date(now));
    const bus = new BusService(store, clock, new WakeupRegistry(), 65_536);
    service = new CrossCrewBulletins(store, clock, bus, tenantId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
  });

  const publish = () =>
    authorized(() =>
      service.publish({
        scopeId,
        sourceRunId: 'source',
        milestoneId: 'plan:1',
        kind: 'peer_planned',
        summary: 'Plan accepted',
        paths: ['src/common/api.ts'],
      }),
    );
  const recipients = () =>
    publish()
      .map((entry) => entry.targetRunId)
      .sort();
  const unrelatedPair = () => {
    seedRun(store, 'source', { territory: ['src/source'] });
    seedRun(store, 'target', { territory: ['src/target'] });
  };

  it('routes ancestor, descendant and exact territory matches with path boundaries', () => {
    seedRun(store, 'source', { territory: ['src/common/api'] });
    seedRun(store, 'ancestor', { territory: ['src/common'] });
    seedRun(store, 'exact', { territory: ['src/common/api'] });
    seedRun(store, 'descendant', { territory: ['src/common/api/index.ts'] });
    seedRun(store, 'prefix-only', { territory: ['src/common/apis'] });
    seedRun(store, 'unrelated', { territory: ['src/other'] });
    expect(recipients()).toEqual(['ancestor', 'descendant', 'exact']);
    expect(store.getSharedRun(tenantId, 'source')!.bulletins).toBeUndefined();
    expect(store.getSharedRun(tenantId, 'unrelated')!.bulletins).toBeUndefined();
  });

  it('normalizes lexical territory before overlap without changing bulletin paths', () => {
    seedRun(store, 'source', { territory: ['./src//common/'] });
    seedRun(store, 'target', { territory: ['src/common/file.ts'] });
    expect(publish()).toMatchObject([{ targetRunId: 'target', paths: ['src/common/api.ts'] }]);
  });

  it('routes exact shared contracts without requiring territory overlap', () => {
    seedRun(store, 'source', { territory: [], contracts: ['Ledger.recordCharge'] });
    seedRun(store, 'target', { territory: [], contracts: ['Ledger.recordCharge'] });
    seedRun(store, 'prefix', { territory: [], contracts: ['Ledger.recordChargeV2'] });
    expect(recipients()).toEqual(['target']);
  });

  it('uses native run territory when additive run territory is absent', () => {
    const source = seedRun(store, 'source', { nativeTerritory: ['native/source'] });
    const target = seedRun(store, 'target', { nativeTerritory: ['native/source/file.ts'] });
    delete source.territory;
    delete target.territory;
    store.putSharedRun(source);
    store.putSharedRun(target);
    expect(recipients()).toEqual(['target']);
  });

  it('lets additive run territory override the native run territory', () => {
    seedRun(store, 'source', { territory: [], nativeTerritory: ['src/common'] });
    seedRun(store, 'target');
    expect(recipients()).toEqual([]);
  });

  it.each(['territory', 'contracts'] as const)('uses task-only %s declarations', (field) => {
    unrelatedPair();
    seedTask(store, 'source', 'task', { [field]: ['shared/interface'] });
    seedTask(store, 'target', 'task', { [field]: ['shared/interface'] });
    expect(recipients()).toEqual(['target']);
  });

  it('inherits omitted task territory and contracts from run metadata', () => {
    seedRun(store, 'source', { territory: [], contracts: ['API'] });
    seedRun(store, 'target', { territory: [], contracts: ['API'] });
    seedTask(store, 'source', 'task');
    seedTask(store, 'target', 'task');
    expect(recipients()).toEqual(['target']);
  });

  it.each(['source', 'target'])('respects explicit empty task overrides on %s', (runId) => {
    seedRun(store, 'source', { contracts: ['API'] });
    seedRun(store, 'target', { contracts: ['API'] });
    seedTask(store, runId, 'task', { territory: [], contracts: [] });
    expect(recipients()).toEqual([]);
  });

  it('ignores orphan task labels instead of treating metadata as the native task ledger', () => {
    unrelatedPair();
    const target = store.getSharedRun(tenantId, 'target')!;
    target.taskLabels.ghost = {
      key: 'ghost',
      title: 'Ghost',
      capabilities: [],
      reviewCapabilities: [],
      integration: false,
      ...{ territory: ['src/source'] },
    };
    store.putSharedRun(target);
    expect(recipients()).toEqual([]);
  });

  it('routes from tasks and references beyond the bounded blackboard projection', () => {
    seedRun(store, 'source', { territory: [] });
    seedRun(store, 'target', { territory: [] });
    for (let index = 0; index < 35; index++) {
      seedTask(store, 'source', `task-${String(index).padStart(2, '0')}`, {
        territory: [`source/${index}`],
      });
      seedTask(store, 'target', `task-${String(index).padStart(2, '0')}`, {
        territory: [`target/${index}`],
      });
    }
    seedTask(store, 'source', 'zzz-relevant', { contracts: ['LastContract'] });
    seedTask(store, 'target', 'zzz-relevant', {
      contracts: [...Array.from({ length: 40 }, (_, index) => `API${index}`), 'LastContract'],
    });
    for (let index = 0; index < 45; index++)
      seedRun(store, `unrelated-${index}`, { territory: [`unrelated/${index}`] });
    expect(recipients()).toEqual(['target']);
  });

  it.each(['proposed', 'countered', 'accepted', 'rejected', 'escalated', 'superseded'] as const)(
    'routes only active pact state %s',
    (state) => {
      unrelatedPair();
      store.putCrossCrewPact(pact({ state }));
      expect(recipients()).toEqual(
        ['proposed', 'countered', 'accepted'].includes(state) ? ['target'] : [],
      );
    },
  );

  it('routes a pact whose source is the target participant', () => {
    unrelatedPair();
    store.putCrossCrewPact(pact({ proposerRunId: 'target', targetRunId: 'source' }));
    expect(recipients()).toEqual(['target']);
  });

  it.each(['waiting', 'satisfied', 'upstream_failed', 'cancelled'] as const)(
    'routes noncancelled dependency state %s',
    (state) => {
      unrelatedPair();
      store.putCrossCrewDependency(dependency({ state }));
      expect(recipients()).toEqual(state === 'cancelled' ? [] : ['target']);
    },
  );

  it('routes a dependency whose source is the dependent run', () => {
    unrelatedPair();
    store.putCrossCrewDependency(dependency({ dependentRunId: 'source', upstreamRunId: 'target' }));
    expect(recipients()).toEqual(['target']);
  });

  it('does not route third-party pacts or dependencies', () => {
    unrelatedPair();
    seedRun(store, 'third', { territory: ['src/third'] });
    store.putCrossCrewPact(pact({ proposerRunId: 'third' }));
    store.putCrossCrewDependency(dependency({ upstreamRunId: 'third' }));
    expect(recipients()).toEqual([]);
  });

  it('does not let milestone paths establish relevance absent persisted declarations', () => {
    seedRun(store, 'source', { territory: ['src/source'] });
    seedRun(store, 'target', { territory: ['src/common'] });
    expect(recipients()).toEqual([]);
  });

  it('isolates recipient tenants and scopes before checking declarations or relations', () => {
    seedRun(store, 'source');
    seedRun(store, 'target');
    seedRun(store, 'foreign-tenant', { tenantId: 'shared:other' });
    seedRun(store, 'foreign-scope', { scopeId: 'other' });
    store.putCrossCrewPact(pact({ targetRunId: 'foreign-scope' }));
    store.putCrossCrewDependency(dependency({ dependentRunId: 'foreign-tenant' }));
    expect(recipients()).toEqual(['target']);
    expect(store.getSharedRun('shared:other', 'foreign-tenant')!.bulletins).toBeUndefined();
    expect(store.getSharedRun(tenantId, 'foreign-scope')!.bulletins).toBeUndefined();
  });

  it.each(['tenantId', 'scopeId'] as const)('rejects forged foreign %s relation rows', (field) => {
    unrelatedPair();
    vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue([pact({ [field]: 'foreign' })]);
    vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue([
      dependency({ [field]: 'foreign' }),
    ]);
    expect(recipients()).toEqual([]);
  });

  it('rechecks native and metadata recipient identities before reading declarations', () => {
    seedRun(store, 'source');
    seedRun(store, 'native-foreign');
    seedRun(store, 'metadata-foreign');
    const getRun = store.getCrewRun.bind(store);
    vi.spyOn(store, 'getCrewRun').mockImplementation((tenant, id) => {
      const run = getRun(tenant, id);
      return id === 'native-foreign' && run ? { ...run, tenantId: 'foreign' } : run;
    });
    const rows = store.listSharedRuns(tenantId);
    vi.spyOn(store, 'listSharedRuns').mockReturnValue(
      rows.map((row) => (row.runId === 'metadata-foreign' ? { ...row, tenantId: 'foreign' } : row)),
    );
    expect(recipients()).toEqual([]);
  });

  it('rejects foreign native task rows before reading their labels', () => {
    unrelatedPair();
    seedTask(store, 'target', 'wrong-tenant', { territory: ['src/source'] });
    seedTask(store, 'target', 'wrong-run', { territory: ['src/source'] });
    const listTasks = store.listTasks.bind(store);
    vi.spyOn(store, 'listTasks').mockImplementation((runId) =>
      listTasks(runId).map((task) =>
        task.id.endsWith('wrong-tenant')
          ? { ...task, tenantId: 'foreign' }
          : { ...task, crewRunId: 'foreign' },
      ),
    );
    expect(recipients()).toEqual([]);
  });

  it.each(['planning', 'executing', 'reviewing', 'paused', 'done', 'failed', 'stopped'] as const)(
    'checks target run state %s',
    (state) => {
      seedRun(store, 'source');
      seedRun(store, 'target', { state });
      expect(recipients()).toEqual(['done', 'failed', 'stopped'].includes(state) ? [] : ['target']);
    },
  );

  it('excludes quarantined targets', () => {
    seedRun(store, 'source');
    seedRun(store, 'target', { blocked: true });
    expect(recipients()).toEqual([]);
  });

  it.each(['done', 'failed', 'stopped'] as const)(
    'accepts terminal milestone source %s',
    (state) => {
      seedRun(store, 'source', { state });
      seedRun(store, 'target');
      expect(recipients()).toEqual(['target']);
    },
  );

  it.each(['absent', 'foreign-scope', 'foreign-tenant'])(
    'rejects an unavailable source: %s',
    (variant) => {
      seedRun(store, 'target');
      if (variant !== 'absent')
        seedRun(store, 'source', {
          ...(variant === 'foreign-scope' ? { scopeId: 'other' } : { tenantId: 'shared:other' }),
        });
      expect(publish).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
      expect(store.getSharedRun(tenantId, 'target')!.bulletins).toBeUndefined();
      expect(store.listPendingInbox(tenantId, 'coordinator:target', 10)).toEqual([]);
    },
  );

  it('rejects a forged native source tenant before selecting recipients', () => {
    seedRun(store, 'source');
    seedRun(store, 'target');
    const getRun = store.getCrewRun.bind(store);
    vi.spyOn(store, 'getCrewRun').mockImplementation((tenant, id) => {
      const run = getRun(tenant, id);
      return id === 'source' && run ? { ...run, tenantId: 'foreign' } : run;
    });
    expect(publish).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(store.getSharedRun(tenantId, 'target')!.bulletins).toBeUndefined();
  });

  it('deduplicates recipients that match every rule', () => {
    seedRun(store, 'source', { contracts: ['API'] });
    seedRun(store, 'target', { contracts: ['API'] });
    store.putCrossCrewPact(pact());
    store.putCrossCrewDependency(dependency());
    expect(recipients()).toEqual(['target']);
    expect(store.listPendingInbox(tenantId, 'coordinator:target', 10)).toHaveLength(1);
  });
});
