import { describe, expect, it, vi } from 'vitest';
import type { CrossCrewDependency, CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedRunRecord } from '../../src/domain/shared';
import { renderCrossCrewCoordination } from '../../src/services/shared-github';
import { MemoryStore } from '../../src/store/memory';

const now = '2026-12-20T12:00:00.000Z';
const nowMs = Date.parse(now);
const tenantId = 'shared:coordination';
const scopeId = 'owner/repository';

function fixture() {
  const store = new MemoryStore();
  const seed = (runId: string, scope = scopeId, tenant = tenantId) => {
    if (!store.getTenant(tenant)) store.insertTenant({ id: tenant, name: tenant, createdAt: now });
    store.insertCrewRun({
      id: runId,
      tenantId: tenant,
      brief: 'PRIVATE_BRIEF',
      workingContext: { repoPath: '/private/workspace', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const run: SharedRunRecord = {
      tenantId: tenant,
      scopeId: scope,
      runId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
    };
    store.putSharedRun(run);
    return run;
  };
  const run = seed('current-run');
  seed('peer_run.1');
  const pact = (pactId: string, overrides: Partial<CrossCrewPact> = {}): CrossCrewPact =>
    ({
      tenantId,
      scopeId,
      pactId,
      proposerRunId: run.runId,
      targetRunId: 'peer_run.1',
      kind: 'sequence',
      state: 'proposed',
      round: 1,
      arbiterMode: 'hybrid',
      terms: { reason: 'PRIVATE_TERMS Bearer hidden-value', dependencies: [] },
      decidedBy: 'PRIVATE_DECIDER',
      createdAt: now,
      updatedAt: now,
      expiresAt: '2026-12-21T12:00:00.000Z',
      ...overrides,
    }) as CrossCrewPact;
  const dependency = (
    depId: string,
    overrides: Partial<CrossCrewDependency> = {},
  ): CrossCrewDependency => ({
    tenantId,
    scopeId,
    depId,
    dependentRunId: run.runId,
    upstreamRunId: 'peer_run.1',
    state: 'waiting',
    gitMode: 'wait_only',
    createdAt: now,
    updatedAt: now,
    satisfiedBranch: 'PRIVATE_BRANCH',
    satisfiedSha: 'PRIVATE_SHA',
    ...overrides,
  });
  const read = (metadata: SharedRunRecord = run) =>
    renderCrossCrewCoordination(store, metadata, nowMs);
  // Persistence can contain historical malformed rows even with a typed producer.
  const warnings = (rows: unknown[]): SharedRunRecord =>
    ({ ...run, crossCrewConflictWarnings: rows }) as SharedRunRecord;
  return { store, seed, run, pact, dependency, read, warnings };
}

describe('059 cross-crew dashboard formatter', () => {
  it('adds no text for absent activity or only ineligible terminal activity', () => {
    const { store, pact, dependency, read } = fixture();
    expect(read()).toBe('');
    for (const state of ['rejected', 'escalated', 'superseded'] as const)
      store.putCrossCrewPact(pact(state, { state }));
    store.putCrossCrewDependency(dependency('cancelled', { state: 'cancelled' }));
    expect(read()).toBe('');
  });

  it.each([
    ['proposed', 'Proposed', 1],
    ['countered', 'Countered', 2],
    ['accepted', 'Accepted', 2],
  ] as const)(
    'renders %s pacts with fixed labels and escaped identifiers',
    (state, label, round) => {
      const { store, pact, read } = fixture();
      store.putCrossCrewPact(pact('pact_one.2', { state, round }));
      expect(read()).toBe(
        '### Cross-Crew Coordination\n\n' +
          `- Pact pact\\_one\\.2: ${label} — Sequence; peer peer\\_run\\.1; round ${round}.`,
      );
    },
  );

  it.each([
    ['sequence', 'Sequence'],
    ['deduplicate', 'Deduplicate'],
    ['partition', 'Partition'],
    ['shared_contract', 'Shared contract'],
    ['escalate', 'Escalate'],
  ] as const)('uses the fixed %s kind label', (kind, label) => {
    const { store, pact, read } = fixture();
    store.putCrossCrewPact(pact('pact', { kind }));
    expect(read()).toContain(`Proposed — ${label};`);
  });

  it.each([
    ['waiting', 'Waiting'],
    ['satisfied', 'Satisfied'],
    ['upstream_failed', 'Upstream failed'],
  ] as const)('renders %s dependencies in both directions and git modes', (state, label) => {
    const { store, run, dependency, read } = fixture();
    store.putCrossCrewDependency(dependency('a_upstream', { state }));
    store.putCrossCrewDependency(
      dependency('b_downstream', {
        state,
        dependentRunId: 'peer_run.1',
        upstreamRunId: run.runId,
        gitMode: 'rebase_onto_peer',
      }),
    );
    expect(read()).toBe(
      [
        '### Cross-Crew Coordination',
        '',
        `- Dependency a\\_upstream: ${label} — Upstream; peer peer\\_run\\.1; gitMode: wait\\_only.`,
        `- Dependency b\\_downstream: ${label} — Downstream; peer peer\\_run\\.1; gitMode: rebase\\_onto\\_peer.`,
      ].join('\n'),
    );
  });

  it('renders validated conflict-only activity with escaped, sorted, unique paths', () => {
    const { read, warnings } = fixture();
    expect(
      read(
        warnings([
          {
            peerRunId: 'peer_run.1',
            paths: ['src/z.ts', 'src/@team/a_b.ts', 'src/z.ts'],
            reportedAt: now,
          },
        ]),
      ),
    ).toBe(
      '### Cross-Crew Coordination\n\n' +
        '- Conflict warning: peer peer\\_run\\.1 — src/\\@team/a\\_b\\.ts, src/z\\.ts.',
    );
  });

  it('does not disclose private ledger fields, scope metadata, or warning extras', () => {
    const { store, pact, dependency, read, warnings } = fixture();
    store.putCrossCrewPact(pact('pact'));
    store.putCrossCrewDependency(dependency('dependency'));
    const body = read(
      warnings([
        {
          peerRunId: 'peer_run.1',
          paths: ['src/safe.ts', '.env', '.ssh/id_rsa', 'cert.pem', 'src/access_token.ts'],
          reportedAt: now,
          reason: 'PRIVATE_WARNING_REASON',
        },
      ]),
    );
    expect(body).toContain('Pact pact: Proposed');
    expect(body).toContain('Dependency dependency: Waiting');
    expect(body).toContain('src/safe\\.ts');
    for (const value of [
      'PRIVATE',
      'Bearer',
      tenantId,
      scopeId,
      'private/workspace',
      '.env',
      'id_rsa',
      'cert',
      'access',
      now,
    ])
      expect(body).not.toContain(value);
  });

  it('drops invalid records and withholds private paths without hiding a valid warning', () => {
    const { store, pact, dependency, read, warnings } = fixture();
    vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue([
      null as unknown as CrossCrewPact,
      pact('bad-state', { state: 'malformed' as CrossCrewPact['state'] }),
      pact('bad-kind', { kind: '<script>' as CrossCrewPact['kind'] }),
      pact('bad-round', { round: 3 as CrossCrewPact['round'] }),
      pact('bad-date', { expiresAt: '2026-02-31T12:00:00.000Z' }),
      pact('bad\nline'),
      pact('ghp_private'),
      pact('x'.repeat(129)),
    ]);
    vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue([
      null as unknown as CrossCrewDependency,
      dependency('bad-state', { state: 'malformed' as CrossCrewDependency['state'] }),
      dependency('bad-git', { gitMode: '<script>' as CrossCrewDependency['gitMode'] }),
      dependency('bad-date', { createdAt: 'yesterday' }),
      dependency('bad[id]'),
      dependency('api_key_value'),
    ]);
    const invalidPaths = [
      '../private',
      '/home/user/project',
      'https://example.test/a',
      '.env.local',
      '.git/config',
      'src/password.ts',
      'src/<script>.ts',
      'src/a\nb.ts',
      'x'.repeat(241),
    ];
    const body = read(
      warnings([
        null,
        'not-an-object',
        { peerRunId: 'peer_run.1', paths: invalidPaths, reportedAt: now },
        { peerRunId: 'peer_run.1', paths: ['src/a.ts'], reportedAt: 'yesterday' },
        { peerRunId: 'peer_run.1', paths: 'src/a.ts', reportedAt: now },
      ]),
    );
    expect(body).toBe(
      '### Cross-Crew Coordination\n\n' +
        '- Conflict warning: peer peer\\_run\\.1 — paths withheld.',
    );
    for (const path of invalidPaths) expect(body).not.toContain(path);
  });

  it('revalidates every tenant, scope, participant, and peer reference', () => {
    const { store, seed, run, pact, dependency, read, warnings } = fixture();
    seed('foreign-scope', 'another-scope');
    seed('foreign-tenant', scopeId, 'shared:another');
    seed('unrelated-peer');
    const peers = ['foreign-scope', 'foreign-tenant', 'missing-peer', run.runId];
    vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue([
      pact('wrong-scope', { scopeId: 'another-scope' }),
      pact('wrong-tenant', { tenantId: 'shared:another' }),
      pact('unrelated', { proposerRunId: 'peer_run.1', targetRunId: 'unrelated-peer' }),
      ...peers.map((targetRunId, index) => pact(`bad-peer-${index}`, { targetRunId })),
    ]);
    vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue([
      dependency('wrong-scope', { scopeId: 'another-scope' }),
      dependency('wrong-tenant', { tenantId: 'shared:another' }),
      dependency('unrelated', { dependentRunId: 'peer_run.1', upstreamRunId: 'unrelated-peer' }),
      ...peers.map((upstreamRunId, index) => dependency(`bad-peer-${index}`, { upstreamRunId })),
    ]);
    expect(
      read(
        warnings(
          peers.map((peerRunId) => ({ peerRunId, paths: ['src/hidden.ts'], reportedAt: now })),
        ),
      ),
    ).toBe('');
  });

  it('requires the current native and shared run to belong to the requested scope', () => {
    const { store, run, pact, read } = fixture();
    store.putCrossCrewPact(pact('visible'));
    expect(read({ ...run, scopeId: 'another-scope' })).toBe('');
    expect(read({ ...run, tenantId: 'shared:another' })).toBe('');
    vi.spyOn(store, 'getCrewRun').mockReturnValue(undefined);
    expect(read()).toBe('');
  });

  it('orders and deduplicates all rows and paths independently of ledger order', () => {
    const { store, pact, dependency, read, warnings } = fixture();
    const pacts = [pact('z-pact'), pact('a-pact')];
    const deps = [dependency('z-dep'), dependency('a-dep')];
    const pactQuery = vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue([...pacts, pacts[0]!]);
    const depQuery = vi
      .spyOn(store, 'listCrossCrewDependencies')
      .mockReturnValue([...deps, deps[0]!]);
    const rows = [
      { peerRunId: 'peer_run.1', paths: ['src/z.ts', 'src/b.ts'], reportedAt: now },
      { peerRunId: 'peer_run.1', paths: ['src/a.ts'], reportedAt: now },
    ];
    const first = read(warnings([...rows, rows[0]]));
    pactQuery.mockReturnValue([...pacts].reverse());
    depQuery.mockReturnValue([...deps].reverse());
    const second = read(
      warnings([...rows].reverse().map((row) => ({ ...row, paths: [...row.paths].reverse() }))),
    );
    expect(second).toBe(first);
    expect(first.indexOf('Pact a-pact')).toBeLessThan(first.indexOf('Pact z-pact'));
    expect(first.indexOf('Dependency a-dep')).toBeLessThan(first.indexOf('Dependency z-dep'));
    expect(first.match(/^- Pact /gm)).toHaveLength(2);
    expect(first.match(/^- Dependency /gm)).toHaveLength(2);
    expect(first.match(/^- Conflict warning:/gm)).toHaveLength(2);
  });

  it('bounds each category and each warning with explicit omitted counts', () => {
    const { store, pact, dependency, read, warnings } = fixture();
    for (let index = 6; index >= 0; index--) {
      store.putCrossCrewPact(pact(`pact-${index}`));
      store.putCrossCrewDependency(dependency(`dep-${index}`));
    }
    const rows = Array.from({ length: 7 }, (_, index) => ({
      peerRunId: 'peer_run.1',
      reportedAt: now,
      paths: Array.from({ length: 6 }, (_, path) => `src/${index}-${5 - path}.ts`),
    }));
    const body = read(warnings([...rows].reverse()));
    expect(body.match(/^- Pact /gm)).toHaveLength(5);
    expect(body.match(/^- Dependency /gm)).toHaveLength(5);
    expect(body.match(/^- Conflict warning:/gm)).toHaveLength(5);
    expect(body).toContain('- 2 more pacts omitted.');
    expect(body).toContain('- 2 more dependencies omitted.');
    expect(body).toContain('- 2 more conflict warnings omitted.');
    expect(body.match(/3 more paths omitted/g)).toHaveLength(5);
    expect(body).toContain('src/0-0\\.ts, src/0-1\\.ts, src/0-2\\.ts, … (3 more paths omitted)');
    for (const value of ['Pact pact-5', 'Dependency dep-5', 'src/5-', 'src/0-3'])
      expect(body).not.toContain(value);
    expect(body.split('\n')).toHaveLength(20);
  });

  it('does not let terminal pacts crowd live pacts out of the summary budget', () => {
    const { store, pact, read } = fixture();
    for (let index = 0; index < 60; index++)
      store.putCrossCrewPact(pact(`a-terminal-${index}`, { state: 'rejected' }));
    store.putCrossCrewPact(pact('z-live'));
    expect(read()).toContain('- Pact z-live: Proposed');
    expect(read()).not.toContain('omitted');
  });

  it('reports lower-bound omissions when the validated summary reaches its own limits', () => {
    const { store, pact, dependency, read, warnings } = fixture();
    for (let index = 0; index < 60; index++) {
      store.putCrossCrewPact(pact(`pact-${String(index).padStart(2, '0')}`));
      store.putCrossCrewDependency(dependency(`dep-${String(index).padStart(2, '0')}`));
    }
    const rows = Array.from({ length: 60 }, (_, index) => ({
      peerRunId: 'peer_run.1',
      reportedAt: now,
      paths: Array.from({ length: 30 }, (_, path) => `src/${index}-${path}.ts`),
    }));
    const body = read(warnings(rows));
    expect(body).toContain('- At least 45 more pacts omitted.');
    expect(body).toContain('- At least 45 more dependencies omitted.');
    expect(body).toContain('- At least 45 more conflict warnings omitted.');
    expect(body.match(/at least 17 more paths omitted/g)).toHaveLength(5);
  });

  it('keeps output bounded even when all displayed identifiers and paths reach their limits', () => {
    const { store, seed, pact, dependency, read, warnings } = fixture();
    const peerRunId = `p${'_'.repeat(127)}`;
    seed(peerRunId);
    for (let index = 0; index < 7; index++) {
      const id = `a${index}${'_'.repeat(126)}`;
      store.putCrossCrewPact(pact(id, { targetRunId: peerRunId }));
      store.putCrossCrewDependency(dependency(id, { upstreamRunId: peerRunId }));
    }
    const rows = Array.from({ length: 7 }, (_, index) => ({
      peerRunId,
      reportedAt: now,
      paths: Array.from({ length: 7 }, (_, path) => `a${index}${path}${'_'.repeat(237)}`),
    }));
    const body = read(warnings(rows));
    expect(body.match(/^- Pact /gm)).toHaveLength(5);
    expect(body.match(/^- Dependency /gm)).toHaveLength(5);
    expect(body.match(/^- Conflict warning:/gm)).toHaveLength(5);
    expect(body.length).toBeLessThan(16_000);
    expect(body).toContain('- 2 more pacts omitted.');
    expect(body.match(/4 more paths omitted/g)).toHaveLength(5);
  });
});
