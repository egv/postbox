import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact, CrossCrewPactDetails } from '../../src/domain/cross-crew';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const createdAt = '2026-12-20T10:00:00.000Z';
const updatedAt = '2026-12-20T10:01:00.000Z';
const states = [
  'proposed',
  'countered',
  'accepted',
  'rejected',
  'escalated',
  'superseded',
] as const;
const details: CrossCrewPactDetails[] = [
  {
    kind: 'sequence',
    terms: {
      reason: 'Wait for the peer interface',
      dependencies: [
        {
          dependentRunId: 'run-b',
          dependentTaskId: 'run-b:consumer',
          upstreamRunId: 'run-a',
          upstreamTaskId: 'run-a:interface',
          gitMode: 'rebase_onto_peer',
        },
      ],
    },
  },
  { kind: 'deduplicate', terms: { reason: 'Reuse peer work', taskIds: ['run-b:duplicate'] } },
  {
    kind: 'partition',
    terms: {
      reason: 'Split territory',
      partitions: [{ runId: 'run-b', taskIds: ['run-b:consumer'], territory: ['src/client/**'] }],
    },
  },
  { kind: 'shared_contract', terms: { reason: 'Agree on interface', contracts: ['API.v2'] } },
  {
    kind: 'escalate',
    terms: {
      reason: 'Conflicting requirements',
      reasonCategory: 'spec_contradiction',
      question: 'Which interface is required?',
      impactedBoundary: 'API.v2',
    },
  },
];

function pact(overrides: Partial<CrossCrewPact> = {}): CrossCrewPact {
  return {
    pactId: 'pact-1',
    tenantId: 'shared:tenant-a',
    scopeId: 'scope-a',
    proposerRunId: 'run-b',
    targetRunId: 'run-a',
    arbiterMode: 'hybrid',
    kind: 'shared_contract',
    state: 'proposed',
    round: 1,
    expiresAt: '2026-12-20T10:05:00.000Z',
    terms: { reason: 'Agree on interface', contracts: ['API.v1'] },
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  } as CrossCrewPact;
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew pact ledger', (adapter) => {
  let store: Store;
  beforeEach(() => {
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  });
  afterEach(() => store.close());

  it.each(details)('round trips every field of a $kind pact in both arbiter modes', (detail) => {
    for (const arbiterMode of ['hybrid', 'team_lead'] as const) {
      const record = pact({
        ...detail,
        pactId: `pact-${arbiterMode}`,
        arbiterMode,
        round: 2,
        decidedBy: 'planner:run-a',
        updatedAt,
      });
      store.putCrossCrewPact(record);
      expect(store.getCrossCrewPact(record.tenantId, record.scopeId, record.pactId)).toEqual(
        record,
      );
    }
    expect(store.listCrossCrewPacts('shared:tenant-a', 'scope-a')).toHaveLength(2);
  });

  it.each(states)('persists and filters the %s state', (state) => {
    const record = pact({ state });
    store.putCrossCrewPact(record);
    expect(store.getCrossCrewPact(record.tenantId, record.scopeId, record.pactId)).toEqual(record);
    expect(store.listCrossCrewPacts(record.tenantId, record.scopeId, { state })).toEqual([record]);
    expect(
      store.listCrossCrewPacts(record.tenantId, record.scopeId, {
        state: state === 'proposed' ? 'accepted' : 'proposed',
      }),
    ).toEqual([]);
  });

  it('updates mutable fields in place and clears the optional decision author', () => {
    const original = pact();
    store.putCrossCrewPact(original);
    const updated = pact({
      kind: 'sequence',
      terms: { reason: 'Sequence instead', dependencies: [] },
      arbiterMode: 'team_lead',
      state: 'countered',
      round: 2,
      expiresAt: '2026-12-20T10:10:00.000Z',
      decidedBy: 'team-lead',
      updatedAt,
    });
    store.putCrossCrewPact(updated);
    store.putCrossCrewPact(updated);
    expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toEqual([updated]);
    expect(
      store.listCrossCrewPacts(original.tenantId, original.scopeId, { state: 'proposed' }),
    ).toEqual([]);
    delete updated.decidedBy;
    store.putCrossCrewPact(updated);
    expect(
      store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId),
    ).toStrictEqual(updated);
  });

  it('isolates tenant and scope reads, including run and state filters', () => {
    const local = pact();
    const incoming = pact({
      pactId: 'pact-incoming',
      proposerRunId: 'run-c',
      targetRunId: 'run-b',
    });
    const unrelated = pact({
      pactId: 'pact-unrelated',
      proposerRunId: 'run-c',
      targetRunId: 'run-d',
    });
    const accepted = pact({ pactId: 'pact-accepted', state: 'accepted' });
    const otherScope = pact({ pactId: 'pact-other-scope', scopeId: 'scope-b' });
    const otherTenant = pact({ pactId: 'pact-other-tenant', tenantId: 'shared:tenant-b' });
    for (const record of [local, incoming, unrelated, accepted, otherScope, otherTenant]) {
      store.putCrossCrewPact(record);
    }
    expect(
      store.getCrossCrewPact(otherTenant.tenantId, local.scopeId, local.pactId),
    ).toBeUndefined();
    expect(
      store.getCrossCrewPact(local.tenantId, otherScope.scopeId, local.pactId),
    ).toBeUndefined();
    expect(store.getCrossCrewPact(local.tenantId, local.scopeId, 'missing')).toBeUndefined();
    expect(store.listCrossCrewPacts('missing', local.scopeId)).toEqual([]);
    expect(store.listCrossCrewPacts(local.tenantId, 'missing')).toEqual([]);
    expect(store.listCrossCrewPacts(local.tenantId, local.scopeId)).toEqual(
      expect.arrayContaining([local, incoming, unrelated, accepted]),
    );
    expect(store.listCrossCrewPacts(local.tenantId, local.scopeId)).toHaveLength(4);
    const involvingRun = store.listCrossCrewPacts(local.tenantId, local.scopeId, {
      runId: 'run-b',
    });
    expect(involvingRun).toEqual(expect.arrayContaining([local, incoming, accepted]));
    expect(involvingRun).toHaveLength(3);
    const proposed = store.listCrossCrewPacts(local.tenantId, local.scopeId, {
      runId: 'run-b',
      state: 'proposed',
    });
    expect(proposed).toEqual(expect.arrayContaining([local, incoming]));
    expect(proposed).toHaveLength(2);
    expect(store.listCrossCrewPacts(local.tenantId, local.scopeId, { runId: 'missing' })).toEqual(
      [],
    );
    expect(store.listCrossCrewPacts(otherTenant.tenantId, otherTenant.scopeId)).toEqual([
      otherTenant,
    ]);
    expect(store.listCrossCrewPacts(otherScope.tenantId, otherScope.scopeId)).toEqual([otherScope]);
  });

  it.each(['tenantId', 'scopeId', 'proposerRunId', 'targetRunId'] as const)(
    'rejects pact ID collisions that change %s without changing existing data',
    (field) => {
      const original = pact();
      store.putCrossCrewPact(original);
      const collision = pact({ [field]: 'other', state: 'accepted' });
      expect(() => store.putCrossCrewPact(collision)).toThrow(
        expect.objectContaining({ code: 'CONFLICT' }),
      );
      expect(store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId)).toEqual(
        original,
      );
      expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toEqual([original]);
      if (field === 'tenantId' || field === 'scopeId') {
        expect(store.listCrossCrewPacts(collision.tenantId, collision.scopeId)).toEqual([]);
      }
    },
  );

  it('rejects swapping the proposer and target of an existing pact', () => {
    const original = pact();
    store.putCrossCrewPact(original);
    expect(() =>
      store.putCrossCrewPact({
        ...original,
        proposerRunId: original.targetRunId,
        targetRunId: original.proposerRunId,
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId)).toEqual(
      original,
    );
  });

  it('snapshots writes and reads so terms cannot mutate outside persistence', () => {
    const record = pact();
    const expected = structuredClone(record);
    store.putCrossCrewPact(record);
    record.terms.reason = 'mutated input';
    if (record.kind === 'shared_contract') record.terms.contracts.push('mutated input');
    record.scopeId = 'mutated scope';
    const fetched = store.getCrossCrewPact(expected.tenantId, expected.scopeId, expected.pactId)!;
    expect(fetched).toEqual(expected);
    fetched.terms.reason = 'mutated read';
    if (fetched.kind === 'shared_contract') fetched.terms.contracts.push('mutated read');
    fetched.proposerRunId = 'mutated proposer';
    const listed = store.listCrossCrewPacts(expected.tenantId, expected.scopeId);
    expect(listed).toEqual([expected]);
    listed[0]!.terms.reason = 'mutated list';
    if (listed[0]!.kind === 'shared_contract') listed[0]!.terms.contracts.push('mutated list');
    expect(store.getCrossCrewPact(expected.tenantId, expected.scopeId, expected.pactId)).toEqual(
      expected,
    );
  });

  it('rolls back both inserts and updates with the surrounding transaction', () => {
    const original = pact();
    store.putCrossCrewPact(original);
    expect(() =>
      store.transaction(() => {
        store.putCrossCrewPact(pact({ state: 'accepted', decidedBy: 'planner', updatedAt }));
        store.putCrossCrewPact(pact({ pactId: 'rolled-back' }));
        store.insertTenant({ id: 'rolled-back-tenant', name: 'Temporary', createdAt });
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toEqual([original]);
    expect(store.getTenant('rolled-back-tenant')).toBeUndefined();
    store.transaction(() => store.putCrossCrewPact(pact({ pactId: 'committed' })));
    expect(store.getCrossCrewPact(original.tenantId, original.scopeId, 'committed')).toEqual(
      pact({ pactId: 'committed' }),
    );
  });

  it('restores nested savepoints and rolls back a successful inner transaction with its parent', () => {
    const original = pact();
    store.putCrossCrewPact(original);
    const outer = pact({ state: 'countered', round: 2, updatedAt });
    store.transaction(() => {
      store.putCrossCrewPact(outer);
      expect(() =>
        store.transaction(() => {
          store.putCrossCrewPact(pact({ state: 'accepted' }));
          store.putCrossCrewPact(pact({ pactId: 'inner-insert' }));
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');
      expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toEqual([outer]);
    });
    expect(() =>
      store.transaction(() => {
        store.transaction(() => {
          store.putCrossCrewPact(pact({ state: 'rejected' }));
          store.putCrossCrewPact(pact({ pactId: 'inner-commit' }));
        });
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toEqual([outer]);
  });

  it.each([
    ['arbiterMode', 'unsupported'],
    ['kind', 'unsupported'],
    ['state', 'unsupported'],
    ['round', 0],
    ['round', 3],
    ['round', 1.5],
  ])('rejects invalid %s=%s on inserts and updates', (field, value) => {
    const invalid = pact({ [field]: value });
    expect(() => store.putCrossCrewPact(invalid)).toThrow();
    expect(store.listCrossCrewPacts(invalid.tenantId, invalid.scopeId)).toEqual([]);
    const original = pact();
    store.putCrossCrewPact(original);
    expect(() => store.putCrossCrewPact(invalid)).toThrow();
    expect(store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId)).toEqual(
      original,
    );
  });

  it.each([
    'pactId',
    'tenantId',
    'scopeId',
    'proposerRunId',
    'targetRunId',
    'arbiterMode',
    'kind',
    'state',
    'round',
    'expiresAt',
    'terms',
    'createdAt',
    'updatedAt',
  ])('rejects missing required %s without writing a partial record', (field) => {
    for (const value of [null, undefined]) {
      expect(() => store.putCrossCrewPact(pact({ [field]: value }))).toThrow();
      expect(store.listCrossCrewPacts('shared:tenant-a', 'scope-a')).toEqual([]);
    }
  });
});

it('reopens SQLite with committed pact fields, updates, and identity fencing intact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'postbox-pacts-059-'));
  const path = join(directory, 'store.sqlite');
  let store: Store | undefined;
  try {
    store = new SqliteStore(path);
    const original = pact();
    store.putCrossCrewPact(original);
    const accepted = pact({ state: 'accepted', round: 2, decidedBy: 'planner:run-a', updatedAt });
    store.transaction(() => {
      store!.putCrossCrewPact(accepted);
      store!.putCrossCrewPact(pact({ pactId: 'team-lead-pact', arbiterMode: 'team_lead' }));
    });
    expect(() =>
      store!.transaction(() => {
        store!.putCrossCrewPact(pact({ state: 'rejected' }));
        store!.putCrossCrewPact(pact({ pactId: 'rolled-back' }));
        throw new Error('rollback before reopen');
      }),
    ).toThrow('rollback before reopen');
    store.close();
    store = new SqliteStore(path);
    expect(store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId)).toEqual(
      accepted,
    );
    expect(store.listCrossCrewPacts(original.tenantId, original.scopeId)).toHaveLength(2);
    expect(
      store.getCrossCrewPact(original.tenantId, original.scopeId, 'rolled-back'),
    ).toBeUndefined();
    expect(store.getCrossCrewPact(original.tenantId, original.scopeId, 'team-lead-pact')).toEqual(
      pact({ pactId: 'team-lead-pact', arbiterMode: 'team_lead' }),
    );
    expect(() => store!.putCrossCrewPact(pact({ scopeId: 'other-scope' }))).toThrow(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    store.putCrossCrewPact(pact({ state: 'superseded', updatedAt }));
    store.close();
    store = new SqliteStore(path);
    expect(
      store.getCrossCrewPact(original.tenantId, original.scopeId, original.pactId),
    ).toStrictEqual(pact({ state: 'superseded', updatedAt }));
    const db = new Database(path, { readonly: true });
    try {
      expect(
        db.prepare('SELECT * FROM shared_cross_crew_pact WHERE pact_id = ?').get(original.pactId),
      ).toEqual({
        pact_id: original.pactId,
        tenant_id: original.tenantId,
        scope_id: original.scopeId,
        proposer_run_id: original.proposerRunId,
        target_run_id: original.targetRunId,
        arbiter_mode: original.arbiterMode,
        kind: original.kind,
        state: 'superseded',
        round: original.round,
        expires_at: original.expiresAt,
        terms_json: JSON.stringify(original.terms),
        decided_by: null,
        created_at: createdAt,
        updated_at: updatedAt,
      });
      const indexColumns = (name: string) =>
        (db.pragma(`index_info(${name})`) as Array<{ name: string }>).map((column) => column.name);
      expect(indexColumns('ix_shared_pact_scope')).toEqual(['tenant_id', 'scope_id', 'state']);
      expect(indexColumns('ix_shared_pact_runs')).toEqual([
        'tenant_id',
        'proposer_run_id',
        'target_run_id',
      ]);
    } finally {
      db.close();
    }
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
