import { describe, expect, it } from 'vitest';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import type { BlackboardTaskEntry, ProjectBlackboardSnapshot } from '../../src/domain/cross-crew';
import type { TaskDecisionRecord } from '../../src/domain/wave1-types';
import { buildBlackboardSnapshot, type BlackboardRunSource } from '../../src/services/cross-crew';

const now = '2026-12-20T12:00:00.000Z';
const cutoff = '2026-12-19T12:00:00.000Z';
const tenantId = 'tenant';
const scopeId = 'scope';

function run(runId: string, fields: Partial<BlackboardRunSource> = {}): BlackboardRunSource {
  return {
    tenantId,
    scopeId,
    runId,
    brief: runId,
    state: 'executing',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: now,
    ...fields,
  };
}

function task(taskId: string, fields: Partial<BlackboardTaskEntry> = {}): BlackboardTaskEntry {
  return {
    taskId,
    key: taskId,
    title: 'Build the billing schema',
    description: 'Add a charge table',
    state: 'in_progress',
    territory: ['src/billing/schema.ts'],
    contracts: ['BillingLedger.recordCharge'],
    dependsOn: [],
    ...fields,
  };
}

function decision(id: string, fields: Partial<TaskDecisionRecord> = {}): TaskDecisionRecord {
  return {
    id,
    tenantId,
    crewRunId: 'peer',
    taskId: null,
    decisionClass: 'B',
    question: 'Which schema?',
    choice: 'Reuse the ledger',
    rationale: 'Avoid duplicate contracts',
    alternativesRejected: ['Another ledger'],
    decidedBy: 'planner',
    createdAt: now,
    ...fields,
  };
}

function snapshot(runs: readonly BlackboardRunSource[]) {
  return buildBlackboardSnapshot({ tenantId, scopeId, runId: 'requester', now, runs });
}

function ids(result: ProjectBlackboardSnapshot) {
  return result.entries.map((entry) => entry.runId);
}

function expectBounded(result: ProjectBlackboardSnapshot) {
  const serialized = JSON.stringify(result);
  expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(16_384);
  expect(JSON.parse(serialized)).toStrictEqual(result);
  expect(result.scopeId).toBe(scopeId);
  expect(result.generatedAt).toBe(now);
}

describe('059 project blackboard snapshot', () => {
  it('isolates tenant and scope and excludes the requester', () => {
    const result = snapshot([
      run('requester'),
      run('peer'),
      run('foreign-tenant', { tenantId: 'other' }),
      run('foreign-scope', { scopeId: 'other' }),
      run('both-foreign', { tenantId: 'other', scopeId: 'other' }),
    ]);
    expect(ids(result)).toEqual(['peer']);
    expectBounded(result);
  });

  it.each([
    { runs: [] },
    { runs: [run('requester')] },
    { runs: [run('foreign', { tenantId: 'other' })] },
  ])('returns a complete empty snapshot when there are no eligible peers: %j', ({ runs }) => {
    expect(snapshot(runs)).toStrictEqual({ scopeId, generatedAt: now, entries: [] });
  });

  it('keeps old active states and only delivered peers within the inclusive last 24 hours', () => {
    const old = '2026-01-01T00:00:00.000Z';
    const result = snapshot([
      ...(['planning', 'executing', 'reviewing', 'paused'] as const).map((state) =>
        run(state, { state, updatedAt: old }),
      ),
      run('delivered', { state: 'done', stage: 'delivered', updatedAt: now }),
      run('boundary', { state: 'done', stage: 'delivered', updatedAt: cutoff }),
      run('expired', { state: 'done', stage: 'delivered', updatedAt: '2026-12-19T11:59:59.999Z' }),
      run('future', { state: 'done', stage: 'delivered', updatedAt: '2026-12-20T12:00:00.001Z' }),
      run('failed', { state: 'failed' }),
      run('stopped', { state: 'stopped' }),
    ]);
    expect(ids(result)).toEqual([
      'executing',
      'paused',
      'planning',
      'reviewing',
      'delivered',
      'boundary',
    ]);
  });

  it('caps delivered history at the 20 most recent peers without imposing that cap on active work', () => {
    const active = Array.from({ length: 21 }, (_, index) => run(`active-${index}`));
    const delivered = Array.from({ length: 24 }, (_, index) =>
      run(`done-${String(index).padStart(2, '0')}`, {
        state: 'done',
        stage: 'delivered',
        updatedAt: new Date(Date.parse(now) - index * 60_000).toISOString(),
      }),
    );
    const result = snapshot([...delivered.reverse(), ...active]);
    expect(result.entries.filter((entry) => entry.state !== 'done')).toHaveLength(21);
    expect(ids(result).filter((id) => id.startsWith('done-'))).toEqual(
      Array.from({ length: 20 }, (_, index) => `done-${String(index).padStart(2, '0')}`),
    );
    expectBounded(result);
  });

  it('orders overlap, active state, update recency and run ID independently of input order', () => {
    const runs = [
      run('requester', {
        territory: ['src/billing'],
        contracts: ['Ledger'],
        tasks: [task('requester-task', { territory: ['schema'], contracts: ['Invoice'] })],
      }),
      run('new-unrelated'),
      run('prefix-is-not-overlap', { territory: ['src/bill'] }),
      run('old-unrelated', { updatedAt: cutoff }),
      run('overlap-z', { territory: ['src/billing/charge.ts'], updatedAt: cutoff }),
      run('overlap-a', { contracts: ['Ledger'], updatedAt: cutoff }),
      run('overlap-task', { tasks: [task('peer-task', { territory: ['schema/v2'] })] }),
      run('overlap-task-contract', {
        tasks: [task('peer-task', { territory: [], contracts: ['Invoice'] })],
      }),
      run('delivered-overlap', { state: 'done', stage: 'delivered', contracts: ['Ledger'] }),
      run('delivered-unrelated', { state: 'done', stage: 'delivered' }),
    ];
    const result = snapshot(runs);
    expect(ids(result)).toEqual([
      'overlap-task',
      'overlap-task-contract',
      'overlap-a',
      'overlap-z',
      'delivered-overlap',
      'new-unrelated',
      'prefix-is-not-overlap',
      'old-unrelated',
      'delivered-unrelated',
    ]);
    expect(snapshot([...runs].reverse())).toStrictEqual(result);
    expect(snapshot([...runs.slice(4), ...runs.slice(0, 4)])).toStrictEqual(result);
  });

  it('accepts overlap declarations before the requester is present in the supplied runs', () => {
    const result = buildBlackboardSnapshot({
      tenantId,
      scopeId,
      runId: 'requester',
      now,
      territory: ['src/billing'],
      contracts: ['Ledger'],
      runs: [
        run('unrelated'),
        run('territory', { territory: ['src/billing'] }),
        run('contract', { contracts: ['Ledger'] }),
      ],
    });
    expect(ids(result)).toEqual(['contract', 'territory', 'unrelated']);
  });

  it('does not use a foreign requester row to determine overlap', () => {
    expect(
      ids(
        snapshot([
          run('requester', { tenantId: 'other', territory: ['src/billing'] }),
          run('a'),
          run('z', { territory: ['src/billing'] }),
        ]),
      ),
    ).toEqual(['a', 'z']);
  });

  it('projects brief titles, declarations, task summaries, B/C decisions and available coordinates', () => {
    const deliveryPr = {
      runId: 'peer',
      prNumber: 42,
      prUrl: 'https://example.test/pull/42',
      headBranch: 'postbox/run-peer',
      headSha: 'b'.repeat(40),
      baseBranch: 'main',
      updatedAt: now,
    };
    const peer = run('peer', {
      brief: 'Billing ledger\r\nThe full issue body is private to this run.',
      stage: 'in_dev',
      territory: ['src/billing'],
      contracts: ['Ledger'],
      tasks: [task('charge', { dependsOn: ['schema'] })],
      decisions: [
        decision('a', { decisionClass: 'A' }),
        decision('b'),
        decision('c', { decisionClass: 'C' }),
        decision('foreign', { tenantId: 'other' }),
        decision('wrong-run', { crewRunId: 'other' }),
      ],
      integrationBranch: 'postbox/run-peer',
      integrationSha: 'a'.repeat(40),
      deliveryPr,
    });
    const before = structuredClone(peer);
    const result = snapshot([peer]);
    expect(result.entries).toStrictEqual([
      {
        runId: 'peer',
        title: 'Billing ledger',
        state: 'executing',
        stage: 'in_dev',
        territory: ['src/billing'],
        contracts: ['Ledger'],
        tasks: peer.tasks,
        decisions: [decision('b'), decision('c', { decisionClass: 'C' })],
        integrationBranch: 'postbox/run-peer',
        integrationSha: 'a'.repeat(40),
        deliveryPr,
        createdAt: peer.createdAt,
        updatedAt: now,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('full issue body');
    expect(peer).toStrictEqual(before);
    result.entries[0]!.tasks[0]!.territory.push('changed');
    result.entries[0]!.decisions[0]!.alternativesRejected.push('changed');
    result.entries[0]!.deliveryPr!.headSha = 'changed';
    expect(peer).toStrictEqual(before);
  });

  it('uses delivery coordinates when integration coordinates are unavailable and invents no SHAs', () => {
    const deliveryPr = {
      runId: 'delivered',
      prNumber: 42,
      prUrl: 'https://example.test/pull/42',
      headBranch: 'postbox/run-delivered',
      headSha: 'b'.repeat(40),
      baseBranch: 'main',
      updatedAt: now,
    };
    const result = snapshot([run('active'), run('delivered', { state: 'done', deliveryPr })]);
    expect(result.entries[0]).not.toHaveProperty('integrationBranch');
    expect(result.entries[0]).not.toHaveProperty('integrationSha');
    expect(result.entries[1]).toMatchObject({
      integrationBranch: deliveryPr.headBranch,
      integrationSha: deliveryPr.headSha,
    });
  });

  it.each([
    { mergedAt: '2026-12-20T11:00:00.000Z', mergeCommitSha: 'c'.repeat(40) },
    { closedAt: '2026-12-20T11:30:00.000Z' },
    {
      mergedAt: '2026-12-20T11:00:00.000Z',
      mergeCommitSha: 'c'.repeat(40),
      closedAt: '2026-12-20T11:30:00.000Z',
    },
  ])('preserves delivery terminal timestamps and merge coordinates: %j', (terminal) => {
    const deliveryPr = {
      runId: 'peer',
      prNumber: 42,
      prUrl: 'https://example.test/pull/42',
      headBranch: 'postbox/run-peer',
      headSha: 'b'.repeat(40),
      baseBranch: 'main',
      updatedAt: now,
      ...terminal,
    };
    const result = snapshot([run('peer', { state: 'done', deliveryPr })]);

    expect(result.entries[0]!.deliveryPr).toStrictEqual(deliveryPr);
    expect(conforms(sharedDefinition('ProjectBlackboardSnapshot'), result)).toBe(true);
    expectBounded(result);
  });

  it.each([{ integrationBranch: 'postbox/new-branch' }, { integrationSha: 'a'.repeat(40) }])(
    'does not combine a partial integration pin with different delivery coordinates: %j',
    (pin) => {
      const result = snapshot([
        run('peer', {
          ...pin,
          deliveryPr: {
            runId: 'peer',
            prNumber: 42,
            prUrl: 'https://example.test/pull/42',
            headBranch: 'postbox/old-branch',
            headSha: 'b'.repeat(40),
            baseBranch: 'main',
            updatedAt: now,
          },
        }),
      ]);
      expect(result.entries[0]!.integrationBranch).toBe(
        'integrationBranch' in pin ? pin.integrationBranch : undefined,
      );
      expect(result.entries[0]!.integrationSha).toBe(
        'integrationSha' in pin ? pin.integrationSha : undefined,
      );
    },
  );

  it('excludes completed runs without delivery evidence', () => {
    expect(
      snapshot([
        run('not-delivered', { state: 'done' }),
        run('wrong-pr', {
          state: 'done',
          deliveryPr: {
            runId: 'other',
            prNumber: 42,
            prUrl: 'https://example.test/pull/42',
            headBranch: 'postbox/other',
            headSha: 'b'.repeat(40),
            baseBranch: 'main',
            updatedAt: now,
          },
        }),
      ]).entries,
    ).toEqual([]);
  });

  it('truncates oversized descriptive fields while retaining useful task and decision structure', () => {
    const long = 'Long peer text. '.repeat(10_000);
    const result = snapshot([
      run('peer', {
        brief: long,
        tasks: [task('task', { title: long, description: long })],
        decisions: [
          decision('b', {
            question: long,
            choice: long,
            rationale: long,
            alternativesRejected: [long],
          }),
        ],
      }),
    ]);
    expectBounded(result);
    const entry = result.entries[0]!;
    expect(entry.runId).toBe('peer');
    expect(entry.title.length).toBeLessThan(long.length);
    expect(entry.tasks).toHaveLength(1);
    expect(entry.tasks[0]!.description!.length).toBeLessThan(long.length);
    expect(entry.decisions).toHaveLength(1);
    expect(entry.decisions[0]!.rationale.length).toBeLessThan(long.length);
  });

  it('omits lower-priority entries under the complete serialized snapshot budget', () => {
    const peers = Array.from({ length: 150 }, (_, index) =>
      run(`peer-${String(index).padStart(3, '0')}`),
    );
    const runs = [
      run('requester', { territory: ['src/billing'] }),
      ...peers,
      run('important', { territory: ['src/billing'], updatedAt: cutoff }),
    ];
    const result = snapshot(runs);
    expectBounded(result);
    expect(result.entries[0]!.runId).toBe('important');
    expect(result.entries.length).toBeGreaterThan(1);
    expect(result.entries.length).toBeLessThan(peers.length);
    expect(snapshot([...runs].reverse())).toStrictEqual(result);
  });

  it('bounds large nested lists and preserves identifiers and coordinates instead of truncating them', () => {
    const long = 'x'.repeat(30_000);
    const peers = [
      run(long),
      run('peer', {
        territory: Array.from({ length: 300 }, (_, index) => `src/path-${index}`),
        contracts: [long, 'Ledger'],
        tasks: Array.from({ length: 300 }, (_, index) =>
          task(`task-${index}`, { dependsOn: [long] }),
        ),
        decisions: Array.from({ length: 300 }, (_, index) => decision(`decision-${index}`)),
        integrationBranch: long,
        integrationSha: 'a'.repeat(40),
      }),
      run('small'),
    ];
    const before = structuredClone(peers);
    const result = snapshot(peers);
    expectBounded(result);
    expect(ids(result)).not.toContain(long);
    expect(ids(result)).toContain('small');
    const peer = result.entries.find((entry) => entry.runId === 'peer');
    expect(peer).toBeDefined();
    expect(peer!.contracts.every((contract) => peers[1]!.contracts!.includes(contract))).toBe(true);
    expect(peer!.integrationBranch).toBeUndefined();
    expect(peer!.integrationSha).toBe('a'.repeat(40));
    expect(peers).toStrictEqual(before);
  });

  it.each(['界😀é', '\"\\\n\t\u0000😀'])(
    'counts UTF-8 bytes and JSON escaping without breaking Unicode: %j',
    (text) => {
      const long = text.repeat(10_000);
      const result = snapshot(
        Array.from({ length: 40 }, (_, index) =>
          run(`peer-${index}`, {
            brief: long,
            tasks: [task('task', { title: long, description: long })],
            decisions: [
              decision('decision', { crewRunId: `peer-${index}`, choice: long, rationale: long }),
            ],
          }),
        ),
      );
      expectBounded(result);
      expect(result.entries.length).toBeGreaterThan(0);
      for (const entry of result.entries) {
        for (const value of [
          entry.title,
          ...entry.tasks.map((item) => item.description ?? ''),
          ...entry.decisions.map((item) => item.rationale),
        ]) {
          expect(value).not.toMatch(/[\uD800-\uDFFF]/u);
          expect(value).not.toContain('\uFFFD');
        }
      }
    },
  );

  it('rejects an envelope that cannot fit without changing the scope identity', () => {
    expect(() =>
      buildBlackboardSnapshot({
        tenantId,
        scopeId: '😀'.repeat(5_000),
        runId: 'requester',
        now,
        runs: [],
      }),
    ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });
});
