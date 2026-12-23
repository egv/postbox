import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewDependency } from '../../src/domain/cross-crew';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const createdAt = '2026-12-20T10:00:00.000Z';
const updatedAt = '2026-12-20T10:01:00.000Z';
const states = ['waiting', 'satisfied', 'upstream_failed', 'cancelled'] as const;
const gitModes = ['wait_only', 'rebase_onto_peer'] as const;

function dependency(overrides: Partial<CrossCrewDependency> = {}): CrossCrewDependency {
  return {
    depId: 'dep-1',
    tenantId: 'shared:tenant-a',
    scopeId: 'scope-a',
    dependentRunId: 'run-b',
    upstreamRunId: 'run-a',
    gitMode: 'wait_only',
    state: 'waiting',
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew dependency ledger', (adapter) => {
  let store: Store;
  beforeEach(() => {
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  });
  afterEach(() => store.close());

  it.each(states)('round trips and filters the %s state with either git mode', (state) => {
    for (const gitMode of gitModes) {
      const record = dependency({
        depId: `dep-${gitMode}`,
        dependentTaskId: 'run-b:consumer',
        upstreamTaskId: 'run-a:interface',
        gitMode,
        state,
        satisfiedBranch: 'postbox/run-a',
        satisfiedSha: 'abc123',
        updatedAt,
      });
      store.putCrossCrewDependency(record);
      expect(
        store.getCrossCrewDependency(record.tenantId, record.scopeId, record.depId),
      ).toStrictEqual(record);
    }
    expect(store.listCrossCrewDependencies('shared:tenant-a', 'scope-a', { state })).toHaveLength(
      2,
    );
    expect(
      store.listCrossCrewDependencies('shared:tenant-a', 'scope-a', {
        state: state === 'waiting' ? 'satisfied' : 'waiting',
      }),
    ).toEqual([]);
  });

  it.each([
    {},
    { dependentTaskId: 'run-b:consumer' },
    { upstreamTaskId: 'run-a:interface' },
    { dependentTaskId: 'run-b:consumer', upstreamTaskId: 'run-a:interface' },
  ])('round trips run and task endpoints: %j', (tasks) => {
    const record = dependency(tasks);
    store.putCrossCrewDependency(record);
    expect(
      store.getCrossCrewDependency(record.tenantId, record.scopeId, record.depId),
    ).toStrictEqual(record);
  });

  it('updates payload fields in place and clears omitted satisfaction coordinates', () => {
    const original = dependency();
    store.putCrossCrewDependency(original);
    const updated = dependency({
      gitMode: 'rebase_onto_peer',
      state: 'satisfied',
      satisfiedBranch: 'postbox/run-a',
      satisfiedSha: 'abc123',
      updatedAt,
    });
    store.putCrossCrewDependency(updated);
    store.putCrossCrewDependency(updated);
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([updated]);
    expect(
      store.listCrossCrewDependencies(original.tenantId, original.scopeId, { state: 'waiting' }),
    ).toEqual([]);
    delete updated.satisfiedBranch;
    delete updated.satisfiedSha;
    store.putCrossCrewDependency(updated);
    expect(
      store.getCrossCrewDependency(original.tenantId, original.scopeId, original.depId),
    ).toStrictEqual(updated);
  });

  it('isolates tenant and scope reads and combines directional run and state filters', () => {
    const local = dependency();
    const incoming = dependency({
      depId: 'dep-incoming',
      dependentRunId: 'run-c',
      upstreamRunId: 'run-b',
    });
    const otherUpstream = dependency({ depId: 'dep-other-upstream', upstreamRunId: 'run-d' });
    const satisfied = dependency({ depId: 'dep-satisfied', state: 'satisfied' });
    const otherScope = dependency({ depId: 'dep-other-scope', scopeId: 'scope-b' });
    const otherTenant = dependency({ depId: 'dep-other-tenant', tenantId: 'shared:tenant-b' });
    for (const record of [satisfied, incoming, otherUpstream, local, otherScope, otherTenant]) {
      store.putCrossCrewDependency(record);
    }
    expect(
      store.getCrossCrewDependency(otherTenant.tenantId, local.scopeId, local.depId),
    ).toBeUndefined();
    expect(
      store.getCrossCrewDependency(local.tenantId, otherScope.scopeId, local.depId),
    ).toBeUndefined();
    expect(store.getCrossCrewDependency(local.tenantId, local.scopeId, 'missing')).toBeUndefined();
    expect(store.listCrossCrewDependencies('missing', local.scopeId)).toEqual([]);
    expect(store.listCrossCrewDependencies(local.tenantId, 'missing')).toEqual([]);
    expect(store.listCrossCrewDependencies(local.tenantId, local.scopeId)).toEqual([
      local,
      incoming,
      otherUpstream,
      satisfied,
    ]);
    expect(
      store.listCrossCrewDependencies(local.tenantId, local.scopeId, {
        dependentRunId: 'run-b',
      }),
    ).toEqual([local, otherUpstream, satisfied]);
    expect(
      store.listCrossCrewDependencies(local.tenantId, local.scopeId, { upstreamRunId: 'run-b' }),
    ).toEqual([incoming]);
    expect(
      store.listCrossCrewDependencies(local.tenantId, local.scopeId, { upstreamRunId: 'run-a' }),
    ).toEqual([local, satisfied]);
    expect(
      store.listCrossCrewDependencies(local.tenantId, local.scopeId, {
        dependentRunId: 'run-b',
        upstreamRunId: 'run-a',
        state: 'waiting',
      }),
    ).toEqual([local]);
    for (const filter of [{ dependentRunId: 'missing' }, { upstreamRunId: 'missing' }]) {
      expect(store.listCrossCrewDependencies(local.tenantId, local.scopeId, filter)).toEqual([]);
    }
    expect(store.listCrossCrewDependencies(otherTenant.tenantId, otherTenant.scopeId)).toEqual([
      otherTenant,
    ]);
    expect(store.listCrossCrewDependencies(otherScope.tenantId, otherScope.scopeId)).toEqual([
      otherScope,
    ]);
  });

  it.each([
    'tenantId',
    'scopeId',
    'dependentRunId',
    'upstreamRunId',
    'dependentTaskId',
    'upstreamTaskId',
  ] as const)('rejects dependency ID collisions that change %s', (field) => {
    const original = dependency({
      dependentTaskId: 'run-b:consumer',
      upstreamTaskId: 'run-a:interface',
    });
    store.putCrossCrewDependency(original);
    const collision = { ...original, [field]: 'other', state: 'cancelled' as const };
    expect(() => store.putCrossCrewDependency(collision)).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([
      original,
    ]);
    if (field === 'tenantId' || field === 'scopeId') {
      expect(store.listCrossCrewDependencies(collision.tenantId, collision.scopeId)).toEqual([]);
    }
  });

  it.each(['dependentTaskId', 'upstreamTaskId'] as const)(
    'rejects changing between absent and present %s endpoints',
    (field) => {
      const runLevel = dependency();
      const taskLevel = dependency({ depId: 'dep-task', [field]: 'task-1' });
      store.putCrossCrewDependency(runLevel);
      store.putCrossCrewDependency(taskLevel);
      expect(() => store.putCrossCrewDependency({ ...runLevel, [field]: 'task-1' })).toThrow(
        expect.objectContaining({ code: 'CONFLICT' }),
      );
      expect(() => store.putCrossCrewDependency({ ...taskLevel, [field]: undefined })).toThrow(
        expect.objectContaining({ code: 'CONFLICT' }),
      );
      expect(store.listCrossCrewDependencies(runLevel.tenantId, runLevel.scopeId)).toEqual([
        runLevel,
        taskLevel,
      ]);
    },
  );

  it('snapshots writes and reads so callers cannot mutate persisted records', () => {
    const record = dependency();
    const expected = structuredClone(record);
    store.putCrossCrewDependency(record);
    record.scopeId = 'mutated scope';
    record.state = 'cancelled';
    const fetched = store.getCrossCrewDependency(
      expected.tenantId,
      expected.scopeId,
      expected.depId,
    )!;
    expect(fetched).toEqual(expected);
    fetched.upstreamRunId = 'mutated upstream';
    fetched.satisfiedSha = 'mutated sha';
    const listed = store.listCrossCrewDependencies(expected.tenantId, expected.scopeId);
    expect(listed).toEqual([expected]);
    listed[0]!.state = 'upstream_failed';
    expect(
      store.getCrossCrewDependency(expected.tenantId, expected.scopeId, expected.depId),
    ).toEqual(expected);
  });

  it('rolls back inserts and updates together with other store records', () => {
    const original = dependency();
    store.putCrossCrewDependency(original);
    expect(() =>
      store.transaction(() => {
        store.putCrossCrewDependency(
          dependency({ state: 'satisfied', satisfiedSha: 'abc123', updatedAt }),
        );
        store.putCrossCrewDependency(dependency({ depId: 'rolled-back' }));
        store.insertTenant({ id: 'rolled-back-tenant', name: 'Temporary', createdAt });
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([
      original,
    ]);
    expect(store.getTenant('rolled-back-tenant')).toBeUndefined();
    const committed = dependency({ depId: 'committed' });
    store.transaction(() => store.putCrossCrewDependency(committed));
    expect(
      store.getCrossCrewDependency(committed.tenantId, committed.scopeId, committed.depId),
    ).toEqual(committed);
  });

  it('restores nested savepoints and rolls back an inner commit with its parent', () => {
    const original = dependency();
    store.putCrossCrewDependency(original);
    const outer = dependency({ state: 'upstream_failed', updatedAt });
    store.transaction(() => {
      store.putCrossCrewDependency(outer);
      expect(() =>
        store.transaction(() => {
          store.putCrossCrewDependency(dependency({ state: 'cancelled' }));
          store.putCrossCrewDependency(dependency({ depId: 'inner-insert' }));
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');
      expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([outer]);
    });
    expect(() =>
      store.transaction(() => {
        store.transaction(() => {
          store.putCrossCrewDependency(dependency({ state: 'satisfied' }));
          store.putCrossCrewDependency(dependency({ depId: 'inner-commit' }));
        });
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([outer]);
  });

  it.each([
    ['state', 'unsupported'],
    ['gitMode', 'unsupported'],
    ['dependentTaskId', 1],
    ['upstreamTaskId', null],
    ['satisfiedBranch', false],
    ['satisfiedSha', null],
  ])('rejects invalid %s=%s on inserts and updates', (field, value) => {
    const invalid = dependency({ [field]: value });
    expect(() => store.putCrossCrewDependency(invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_BODY' }),
    );
    expect(store.listCrossCrewDependencies(invalid.tenantId, invalid.scopeId)).toEqual([]);
    const original = dependency();
    store.putCrossCrewDependency(original);
    expect(() => store.putCrossCrewDependency(invalid)).toThrow(
      expect.objectContaining({ code: 'INVALID_BODY' }),
    );
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toEqual([
      original,
    ]);
  });

  it.each([
    'depId',
    'tenantId',
    'scopeId',
    'dependentRunId',
    'upstreamRunId',
    'gitMode',
    'state',
    'createdAt',
    'updatedAt',
  ])('rejects missing required %s without writing a partial record', (field) => {
    for (const value of [null, undefined]) {
      expect(() => store.putCrossCrewDependency(dependency({ [field]: value }))).toThrow();
      expect(store.listCrossCrewDependencies('shared:tenant-a', 'scope-a')).toEqual([]);
    }
  });
});

it('reopens SQLite with committed dependency fields, rollback, and identity protection intact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-deps-059-'));
  const path = join(directory, 'store.sqlite');
  let store: Store | undefined;
  try {
    store = new SqliteStore(path);
    const original = dependency({
      dependentTaskId: 'run-b:consumer',
      upstreamTaskId: 'run-a:interface',
    });
    store.putCrossCrewDependency(original);
    const satisfied: CrossCrewDependency = {
      ...original,
      gitMode: 'rebase_onto_peer',
      state: 'satisfied',
      satisfiedBranch: 'postbox/run-a',
      satisfiedSha: 'abc123',
      updatedAt,
    };
    const runLevel = dependency({ depId: 'dep-run', state: 'upstream_failed' });
    store.transaction(() => {
      store!.putCrossCrewDependency(satisfied);
      store!.putCrossCrewDependency(runLevel);
    });
    expect(() =>
      store!.transaction(() => {
        store!.putCrossCrewDependency({ ...original, state: 'cancelled' });
        store!.putCrossCrewDependency(dependency({ depId: 'rolled-back' }));
        throw new Error('rollback before reopen');
      }),
    ).toThrow('rollback before reopen');
    store.close();
    store = new SqliteStore(path);
    expect(store.listCrossCrewDependencies(original.tenantId, original.scopeId)).toStrictEqual([
      satisfied,
      runLevel,
    ]);
    expect(() => store!.putCrossCrewDependency({ ...original, scopeId: 'other-scope' })).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    const cleared = { ...original, state: 'cancelled' as const, updatedAt };
    store.putCrossCrewDependency(cleared);
    store.close();
    store = new SqliteStore(path);
    expect(
      store.getCrossCrewDependency(original.tenantId, original.scopeId, original.depId),
    ).toStrictEqual(cleared);
    const db = new Database(path, { readonly: true });
    try {
      expect(
        db.prepare('SELECT * FROM shared_cross_crew_dep WHERE dep_id = ?').get(original.depId),
      ).toEqual({
        dep_id: original.depId,
        tenant_id: original.tenantId,
        scope_id: original.scopeId,
        dependent_run_id: original.dependentRunId,
        dependent_task_id: original.dependentTaskId,
        upstream_run_id: original.upstreamRunId,
        upstream_task_id: original.upstreamTaskId,
        git_mode: 'wait_only',
        state: 'cancelled',
        satisfied_branch: null,
        satisfied_sha: null,
        created_at: createdAt,
        updated_at: updatedAt,
      });
      const indexColumns = (name: string) =>
        (db.pragma(`index_info(${name})`) as Array<{ name: string }>).map((column) => column.name);
      expect(indexColumns('ix_shared_dep_scope')).toEqual(['tenant_id', 'scope_id', 'state']);
      expect(indexColumns('ix_shared_dep_dependent')).toEqual([
        'tenant_id',
        'dependent_run_id',
        'state',
      ]);
      expect(indexColumns('ix_shared_dep_upstream')).toEqual([
        'tenant_id',
        'upstream_run_id',
        'state',
      ]);
    } finally {
      db.close();
    }
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
