import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewDeclarations,
  CrossCrewDependency,
  CrossCrewPact,
  CrossCrewPactDetails,
  CrossCrewPactResponse,
} from '../../src/domain/cross-crew';
import type { SharedScopeRecord } from '../../src/domain/shared';
import {
  CrossCrewPacts,
  type CrossCrewPactCollaborators,
  type CrossCrewPactRun,
} from '../../src/services/cross-crew-pacts';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:pacts-059';
const scopeId = 'scope';
const now = '2026-12-20T10:00:00.000Z';
const older = '2026-12-19T10:00:00.000Z';
const conflict = expect.objectContaining({ code: 'CONFLICT' });

function seedScope(store: Store, owner = tenantId, scope = scopeId) {
  const record: SharedScopeRecord = {
    tenantId: owner,
    scopeId: scope,
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    coordinationMode: 'hybrid',
    pactTimeoutSeconds: 600,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(record);
}

function seedRun(store: Store, runId: string, owner = tenantId, scope = scopeId) {
  const createdAt = runId === 'a' ? older : now;
  store.insertCrewRun({
    id: runId,
    tenantId: owner,
    brief: runId,
    territory: ['src/common', 'src/independent'],
    workingContext: { repoPath: '/tmp/pacts-059', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    state: 'executing',
    summary: null,
    createdAt,
    updatedAt: createdAt,
  });
  const metadata: CrossCrewPactRun = {
    tenantId: owner,
    runId,
    scopeId: scope,
    parentIssueId: `issue-${runId}`,
    territory: ['src/common', 'src/independent'],
    contracts: ['API.v1'],
    planningAttempt: 0,
    planningState: 'planned',
    projectionState: 'confirmed',
    projection: { parentIssueNumber: runId === 'a' ? 101 : 102, tasks: {}, intents: [] },
    taskLabels: {},
    memberIdentities: [],
  };
  for (const key of ['overlap', 'independent']) {
    const id = `${runId}:${key}`;
    store.insertTask({
      id,
      tenantId: owner,
      crewRunId: runId,
      description: key,
      dependsOn: [],
      state: 'ready',
      claimedBy: null,
      attempt: 0,
      createdAt,
      updatedAt: createdAt,
    });
    metadata.taskLabels[id] = {
      key,
      title: key,
      capabilities: [],
      reviewCapabilities: [],
      integration: false,
      ...({
        territory: [key === 'overlap' ? 'src/common' : `src/independent/${runId}`],
        contracts: key === 'overlap' ? ['API.v1'] : [],
      } satisfies CrossCrewDeclarations),
    };
  }
  store.putSharedRun(metadata);
}

function pact(details?: CrossCrewPactDetails): CrossCrewPact {
  return {
    pactId: 'pact-1',
    tenantId,
    scopeId,
    proposerRunId: 'b',
    targetRunId: 'a',
    arbiterMode: 'hybrid',
    state: 'proposed',
    round: 1,
    expiresAt: '2026-12-20T10:10:00.000Z',
    createdAt: now,
    updatedAt: now,
    ...(details ?? {
      kind: 'partition',
      terms: {
        reason: 'Separate the shared implementation',
        partitions: [
          { runId: 'a', taskIds: ['a:overlap'], territory: ['src/common/a'] },
          { runId: 'b', taskIds: ['b:overlap'], territory: ['src/common/b'] },
        ],
      },
    }),
    terms: {
      ...(details?.terms ?? {
        reason: 'Separate the shared implementation',
        partitions: [
          { runId: 'a', taskIds: ['a:overlap'], territory: ['src/common/a'] },
          { runId: 'b', taskIds: ['b:overlap'], territory: ['src/common/b'] },
        ],
      }),
      participants: ['a', 'b'].map((runId) => ({
        runId,
        createdAt: runId === 'a' ? older : now,
        tasks: [{ taskId: `${runId}:overlap`, territory: ['src/common'], contracts: ['API.v1'] }],
      })),
    },
  } as CrossCrewPact;
}

const negotiation = (record = pact()): Extract<ArbiterDirective, { kind: 'negotiate_pact' }> => ({
  kind: 'negotiate_pact',
  pacts: [record],
  dependencies: [],
  blockedTaskIds: ['b:overlap'],
  recipientRole: 'planner',
});

function dependency(overrides: Partial<CrossCrewDependency> = {}): CrossCrewDependency {
  return {
    depId: 'existing',
    tenantId,
    scopeId,
    dependentRunId: 'a',
    upstreamRunId: 'c',
    gitMode: 'wait_only',
    state: 'satisfied',
    createdAt: older,
    updatedAt: now,
    ...overrides,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew pact lifecycle', (adapter) => {
  let directory: string;
  let store: Store;
  let clock: FakeClock;
  let service: CrossCrewPacts;
  let collaborators: CrossCrewPactCollaborators;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-pact-lifecycle-059-'));
    store = adapter === 'memory' ? new MemoryStore() : new SqliteStore(join(directory, 'db'));
    clock = new FakeClock(new Date(now));
    seedScope(store);
    seedRun(store, 'a');
    seedRun(store, 'b');
    collaborators = {
      refreshReadyInTx: vi.fn(),
      invitationInTx: vi.fn(),
      questionIntentInTx: vi.fn(),
      afterCommit: vi.fn(),
    };
    service = new CrossCrewPacts(store, clock, tenantId, { collaborators });
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const response = (overrides: Partial<CrossCrewPactResponse> = {}) =>
    ({
      scopeId,
      runId: 'a',
      pactId: 'pact-1',
      expectedState: 'proposed',
      expectedRound: 1,
      action: 'accept',
      ...overrides,
    }) as Parameters<CrossCrewPacts['respond']>[0];
  const propose = (record = pact()) =>
    service.propose({ scopeId, runId: 'b', directive: negotiation(record) });
  const readRun = (runId: string) => store.getSharedRun(tenantId, runId)! as CrossCrewPactRun;
  const readPact = () => store.getCrossCrewPact(tenantId, scopeId, 'pact-1')!;

  function expectBothDecisions(mode = 'hybrid') {
    for (const runId of ['a', 'b']) {
      expect(store.listTaskDecisions(tenantId, runId)).toEqual([
        expect.objectContaining({
          crewRunId: runId,
          decisionClass: 'B',
          decidedBy: `cross-crew:${mode}`,
        }),
      ]);
    }
  }

  function pair(proposerRunId: string, targetRunId: string, pactId: string): CrossCrewPact {
    return {
      ...pact(),
      pactId,
      proposerRunId,
      targetRunId,
      kind: 'partition',
      terms: {
        reason: 'Separate the shared implementation',
        partitions: [targetRunId, proposerRunId].map((runId) => ({
          runId,
          taskIds: [`${runId}:overlap`],
          territory: [`src/common/${runId}`],
        })),
        participants: [targetRunId, proposerRunId].map((runId) => ({
          runId,
          createdAt: store.getCrewRun(tenantId, runId)!.createdAt,
          tasks: [{ taskId: `${runId}:overlap`, territory: ['src/common'], contracts: ['API.v1'] }],
        })),
      },
    };
  }

  function changeSharedTask(kind: 'partition' | 'shared_contract' = 'partition', counter = false) {
    seedRun(store, 'c');
    const pending = pair('b', 'c', 'pact-b-c');
    propose(
      kind === 'partition'
        ? pact()
        : pact({ kind, terms: { reason: 'Versioned API', contracts: ['API.v2'] } }),
    );
    propose(pending);
    if (counter)
      service.respond({
        ...response(),
        runId: 'c',
        pactId: pending.pactId,
        action: 'counter',
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'Counter agreement', contracts: ['API.v3'] },
        },
      });
    service.respond(response());
    return store.getCrossCrewPact(tenantId, scopeId, pending.pactId)!;
  }

  it('accepts a proposal generated before transaction acquisition without extending its deadline', () => {
    const record = pact();
    clock.advanceMs(1);
    propose(record);
    expect(readPact()).toEqual(record);
    clock.advanceMs(1);
    propose(record);
    expect(collaborators.invitationInTx).toHaveBeenCalledTimes(1);
    expect(readPact().expiresAt).toBe(record.expiresAt);
  });

  it('accepts and retries a unilateral directive and its dependency after the clock advances', () => {
    const terms = {
      dependentRunId: 'b',
      dependentTaskId: 'b:overlap',
      upstreamRunId: 'a',
      gitMode: 'wait_only' as const,
    };
    const record = pact({
      kind: 'sequence',
      terms: { reason: 'Wait for older peer', dependencies: [terms] },
    });
    delete record.terms.participants;
    record.state = 'accepted';
    const row = dependency({ ...terms, state: 'waiting', createdAt: now });
    const input = {
      scopeId,
      runId: 'b',
      directive: { kind: 'apply_pact' as const, pacts: [record], dependencies: [row] },
    };
    clock.advanceMs(1);
    service.propose(input);
    clock.advanceMs(1);
    service.propose(input);
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([row]);
    expect(readPact()).toMatchObject({
      createdAt: now,
      updatedAt: now,
      expiresAt: record.expiresAt,
    });
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('blocked');
    expect(readRun('b').waitReason).toBe('waiting_on_peer_run');
    expectBothDecisions();
    expect(collaborators.afterCommit).toHaveBeenCalledTimes(1);
  });

  it.each(['future', 'expired', 'overlong'] as const)(
    'rejects a %s proposal deadline atomically',
    (invalid) => {
      const record = pact();
      if (invalid === 'future') {
        record.createdAt = record.updatedAt = '2026-12-20T10:00:00.001Z';
      } else if (invalid === 'expired') {
        clock.advanceMs(600_000);
      } else {
        record.expiresAt = '2026-12-20T10:10:00.001Z';
        clock.advanceMs(1);
      }
      expect(() => propose(record)).toThrow();
      expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
      expect(collaborators.afterCommit).not.toHaveBeenCalled();
    },
  );

  it.each(['partition', 'shared_contract'] as const)(
    'sweeps stale and unrelated pacts after a %s changes a shared task, including after restart',
    (kind) => {
      const pending = changeSharedTask(kind);
      const acceptedDeclarations = structuredClone(readRun('b').taskLabels['b:overlap']);
      seedRun(store, 'd');
      seedRun(store, 'e');
      const unrelated = pair('e', 'd', 'unrelated');
      service.propose({
        scopeId,
        runId: 'e',
        directive: {
          kind: 'negotiate_pact',
          pacts: [unrelated],
          dependencies: [],
          blockedTaskIds: ['e:overlap'],
          recipientRole: 'planner',
        },
      });
      expect(readRun('b').pactHolds).toEqual({ 'pact-b-c': ['b:overlap'] });
      if (adapter === 'sqlite') {
        store.close();
        store = new SqliteStore(join(directory, 'db'));
      }
      service = new CrossCrewPacts(store, clock, tenantId, { collaborators });
      clock.advanceMs(600_000);
      const resolved = service.sweepTimeouts(scopeId);
      expect(resolved).toHaveLength(2);
      expect(resolved).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pactId: pending.pactId, state: 'accepted', kind: 'sequence' }),
          expect.objectContaining({
            pactId: unrelated.pactId,
            state: 'accepted',
            kind: 'sequence',
          }),
        ]),
      );
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expect(service.heldTaskIds(scopeId, 'e')).toEqual([]);
      expect(readRun('b').taskLabels['b:overlap']).toEqual(acceptedDeclarations);
      expect(store.listTaskDecisions(tenantId, 'b')).toHaveLength(2);
      for (const runId of ['a', 'c', 'd', 'e'])
        expect(store.listTaskDecisions(tenantId, runId)).toHaveLength(1);
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toHaveLength(2);
      expect(service.sweepTimeouts(scopeId)).toEqual([]);
    },
  );

  it.each(['accept', 'counter'] as const)(
    'rejects stale ordinary %s terms without undoing an accepted partition',
    (action) => {
      const pending = changeSharedTask();
      const before = readRun('b');
      const reply =
        action === 'accept'
          ? { action }
          : {
              action,
              proposal: {
                kind: 'shared_contract' as const,
                terms: { reason: 'New contract', contracts: ['API.v4'] },
              },
            };
      expect(() =>
        service.respond({ ...response(), runId: 'c', pactId: pending.pactId, ...reply }),
      ).toThrow(conflict);
      expect(readRun('b')).toEqual(before);
      expect(store.getCrossCrewPact(tenantId, scopeId, pending.pactId)).toEqual(pending);
      expect(store.listTaskDecisions(tenantId, 'b')).toHaveLength(1);
    },
  );

  it.each(['reject', 'counter'] as const)(
    'resolves a stale round-2 %s impasse without changing accepted declarations',
    (action) => {
      const pending = changeSharedTask('partition', true);
      const before = structuredClone(readRun('b').taskLabels['b:overlap']);
      const reply =
        action === 'reject'
          ? { action }
          : {
              action,
              proposal: {
                kind: 'shared_contract' as const,
                terms: { reason: 'Another try', contracts: ['API.v4'] },
              },
            };
      expect(
        service.respond({
          ...response(),
          runId: 'b',
          pactId: pending.pactId,
          expectedState: 'countered',
          expectedRound: 2,
          ...reply,
        }),
      ).toMatchObject({ state: 'accepted', kind: 'sequence', round: 2 });
      expect(readRun('b').taskLabels['b:overlap']).toEqual(before);
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expect(service.heldTaskIds(scopeId, 'c')).toEqual([]);
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([
        expect.objectContaining({
          dependentRunId: 'c',
          dependentTaskId: 'c:overlap',
          upstreamRunId: 'b',
          state: 'waiting',
        }),
      ]);
      expect(store.listTaskDecisions(tenantId, 'b')).toHaveLength(2);
      expect(store.listTaskDecisions(tenantId, 'c')).toHaveLength(1);
    },
  );

  it('permits explicit Class C escalation of a stale pact without rewriting task declarations', () => {
    const pending = changeSharedTask();
    const before = structuredClone(readRun('b').taskLabels['b:overlap']);
    service.respond({
      ...response(),
      runId: 'c',
      pactId: pending.pactId,
      action: 'escalate',
      escalation: {
        reason: 'Conflicting agreements',
        reasonCategory: 'spec_contradiction',
        question: 'Which contract should the peers share?',
        impactedBoundary: 'Shared API',
      },
    });
    expect(store.getCrossCrewPact(tenantId, scopeId, pending.pactId)).toMatchObject({
      state: 'escalated',
    });
    expect(readRun('b').taskLabels['b:overlap']).toEqual(before);
    expect(readRun('b').questions).toHaveLength(1);
    for (const runId of ['b', 'c']) {
      expect(readRun(runId).ownerNeeded).toBe(true);
      expect(readRun(runId).pactQuestions?.[pending.pactId]).toBe(
        readRun('b').questions![0]!.questionId,
      );
    }
    expect(store.listTaskDecisions(tenantId, 'b')).toHaveLength(1);
    clock.advanceMs(600_000);
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
  });

  it('permits rejecting a stale round-1 pact and subsequently resolves its timeout', () => {
    const pending = changeSharedTask();
    service.respond({ ...response(), runId: 'c', pactId: pending.pactId, action: 'reject' });
    expect(store.getCrossCrewPact(tenantId, scopeId, pending.pactId)).toMatchObject({
      state: 'rejected',
    });
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    clock.advanceMs(600_000);
    expect(service.sweepTimeouts(scopeId)).toEqual([
      expect.objectContaining({ pactId: pending.pactId, state: 'accepted', kind: 'sequence' }),
    ]);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expect(readRun('b').taskLabels['b:overlap']!.territory).toEqual(['src/common/b']);
  });

  it('rejects cancelled rows as backing obligations for a unilateral agreement', () => {
    const terms = {
      dependentRunId: 'b',
      dependentTaskId: 'b:overlap',
      upstreamRunId: 'a',
      gitMode: 'wait_only' as const,
    };
    const record = pact({
      kind: 'sequence',
      terms: { reason: 'Reuse cancelled obligation', dependencies: [terms] },
    });
    delete record.terms.participants;
    record.state = 'accepted';
    const row = dependency({ ...terms, state: 'cancelled' });
    store.putCrossCrewDependency(row);
    expect(() =>
      service.propose({
        scopeId,
        runId: 'b',
        directive: { kind: 'apply_pact', pacts: [record], dependencies: [row] },
      }),
    ).toThrow();
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([row]);
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'b')).toEqual([]);
    expect(collaborators.afterCommit).not.toHaveBeenCalled();
  });

  it('rejects an arbiter that backs a response agreement with an identical cancelled row', () => {
    const terms = {
      dependentRunId: 'b',
      dependentTaskId: 'b:overlap',
      upstreamRunId: 'a',
      gitMode: 'wait_only' as const,
    };
    const record = pact({
      kind: 'sequence',
      terms: { reason: 'Sequence behind peer', dependencies: [terms] },
    });
    propose(record);
    const row = dependency({ ...terms, state: 'cancelled' });
    store.putCrossCrewDependency(row);
    const policy = new HybridPeerArbiter({ bilateralNegotiation: true });
    const arbiter: CrossCrewArbiter = {
      mode: 'hybrid',
      evaluatePlan: (context) => policy.evaluatePlan(context),
      evaluateEvent: (context) => {
        const directive = policy.evaluateEvent(context);
        if (directive.kind !== 'apply_pact') throw new Error('expected agreement');
        return { ...directive, dependencies: [row] };
      },
    };
    const unsafe = new CrossCrewPacts(store, clock, tenantId, {
      arbiters: [arbiter],
      collaborators,
    });
    const before = readRun('b');
    const committed = vi.mocked(collaborators.afterCommit!).mock.calls.length;
    expect(() => unsafe.respond(response())).toThrow(conflict);
    expect(readPact()).toEqual(record);
    expect(readRun('b')).toEqual(before);
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([row]);
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'b')).toEqual([]);
    expect(collaborators.afterCommit).toHaveBeenCalledTimes(committed);
  });

  it.each(['scope', 'active_work'] as const)(
    'still validates %s when resolving a stale pact',
    (invalid) => {
      const pending = changeSharedTask();
      if (invalid === 'scope') {
        store.putSharedRun({ ...readRun('c'), scopeId: 'foreign' });
      } else {
        store.updateTask({
          ...store.getTask(tenantId, 'c:overlap')!,
          state: 'in_progress',
          claimedBy: 'worker',
        });
      }
      const before = readRun('b');
      clock.advanceMs(600_000);
      if (invalid === 'scope') {
        expect(() => service.sweepTimeouts(scopeId)).toThrow(conflict);
        expect(store.getCrossCrewPact(tenantId, scopeId, pending.pactId)).toEqual(pending);
        expect(readRun('b')).toEqual(before);
      } else {
        const active = store.getTask(tenantId, 'c:overlap');
        expect(service.sweepTimeouts(scopeId)).toEqual([
          expect.objectContaining({ pactId: pending.pactId, state: 'accepted', kind: 'sequence' }),
        ]);
        expect(store.getTask(tenantId, 'c:overlap')).toEqual(active);
        expect(readRun('b').taskLabels).toEqual(before.taskLabels);
        expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      }
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toHaveLength(
        invalid === 'scope' ? 0 : 1,
      );
      expect(store.listTaskDecisions(tenantId, 'b')).toHaveLength(invalid === 'scope' ? 1 : 2);
    },
  );

  it('holds exactly the proposed tasks and accepts a round-1 partition on both runs', () => {
    propose();
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('blocked');
    expect(store.getTask(tenantId, 'b:independent')!.state).toBe('ready');
    expect(store.getTask(tenantId, 'a:overlap')!.state).toBe('ready');
    expect(readRun('b')).toMatchObject({ waitReason: 'waiting_on_peer_pact', ownerNeeded: false });
    expect(collaborators.invitationInTx).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'a', recipientRole: 'planner' }),
    );
    expect(service.respond(response())).toMatchObject({ state: 'accepted', round: 1 });
    for (const runId of ['a', 'b']) {
      expect(readRun(runId).taskLabels[`${runId}:overlap`]).toMatchObject({
        territory: [`src/common/${runId}`],
      });
      expect(readRun(runId).taskLabels[`${runId}:independent`]).toMatchObject({
        territory: [`src/independent/${runId}`],
      });
      expect(store.getCrewRun(tenantId, runId)!.territory).toContain(`src/common/${runId}`);
      expect(store.getCrewRun(tenantId, runId)!.territory).not.toContain('src/common');
      expect(service.heldTaskIds(scopeId, runId)).toEqual([]);
      expect(collaborators.refreshReadyInTx).toHaveBeenCalledWith(
        expect.objectContaining({ runId }),
      );
    }
    expectBothDecisions();
  });

  it('accepts shared contracts without rewriting unrelated task declarations', () => {
    propose(
      pact({ kind: 'shared_contract', terms: { reason: 'Versioned API', contracts: ['API.v2'] } }),
    );
    service.respond(response());
    for (const runId of ['a', 'b']) {
      expect(readRun(runId).taskLabels[`${runId}:overlap`]).toMatchObject({
        contracts: ['API.v2'],
      });
      expect(readRun(runId).taskLabels[`${runId}:independent`]).toMatchObject({ contracts: [] });
    }
    expectBothDecisions();
  });

  it('preserves active unrelated labels and the contracts they inherit', () => {
    const metadata = readRun('a');
    delete metadata.taskLabels['a:independent']!.contracts;
    store.putSharedRun(metadata);
    const active = {
      ...store.getTask(tenantId, 'a:independent')!,
      state: 'in_progress' as const,
      claimedBy: 'worker',
    };
    store.updateTask(active);
    propose(
      pact({ kind: 'shared_contract', terms: { reason: 'Versioned API', contracts: ['API.v2'] } }),
    );
    service.respond(response());
    expect(store.getTask(tenantId, active.id)).toEqual(active);
    expect(readRun('a').taskLabels[active.id]).toEqual(metadata.taskLabels[active.id]);
    expect(readRun('a').contracts).toEqual(['API.v1']);
    expect(readRun('a').taskLabels['a:overlap']!.contracts).toEqual(['API.v2']);
    expectBothDecisions();
  });

  it('persists a counter, holds both exact scopes, and accepts only from the proposer', () => {
    propose();
    service.respond(
      response({
        action: 'counter',
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'Keep one interface', contracts: ['API.v3'] },
        },
      }),
    );
    expect(readPact()).toMatchObject({ state: 'countered', round: 2, kind: 'shared_contract' });
    expect(service.heldTaskIds(scopeId, 'a')).toEqual(['a:overlap']);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    expect(() =>
      service.respond(response({ expectedState: 'countered', expectedRound: 2 })),
    ).toThrow(conflict);
    service.respond({ ...response({ expectedState: 'countered', expectedRound: 2 }), runId: 'b' });
    expectBothDecisions();
    expect(readPact()).toMatchObject({ state: 'accepted', round: 2 });
  });

  it('accepts a round-2 deduplication counter with an explicitly empty dependency list', () => {
    propose();
    service.respond(
      response({
        action: 'counter',
        proposal: {
          kind: 'deduplicate',
          terms: {
            reason: 'Reuse the older peer work',
            taskIds: ['b:overlap'],
            dependencies: [],
          },
        },
      }),
    );
    service.respond({
      ...response({ expectedState: 'countered', expectedRound: 2 }),
      runId: 'b',
    });
    expect(readPact()).toMatchObject({
      state: 'accepted',
      round: 2,
      kind: 'deduplicate',
      terms: { taskIds: ['b:overlap'], dependencies: [] },
    });
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([]);
    expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expectBothDecisions();
  });

  it.each(['timeout', 'reject-timeout', 'round-2-impasse'] as const)(
    'uses older-wins Class B sequencing for %s and sweeps idempotently',
    (path) => {
      propose();
      if (path === 'reject-timeout') service.respond(response({ action: 'reject' }));
      if (path === 'round-2-impasse') {
        service.respond(
          response({
            action: 'counter',
            proposal: {
              kind: 'shared_contract',
              terms: { reason: 'Try a contract', contracts: ['API.v2'] },
            },
          }),
        );
        service.respond({
          ...response({ action: 'reject', expectedState: 'countered', expectedRound: 2 }),
          runId: 'b',
        });
      } else {
        clock.advanceMs(600_000);
        expect(service.sweepTimeouts(scopeId)).toHaveLength(1);
      }
      expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([
        expect.objectContaining({
          dependentRunId: 'b',
          dependentTaskId: 'b:overlap',
          upstreamRunId: 'a',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
      expect(readRun('b').ownerNeeded).toBe(false);
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expectBothDecisions();
      expect(service.sweepTimeouts(scopeId)).toEqual([]);
      expectBothDecisions();
    },
  );

  it('restarts with durable holds, counter state and timeout policy intact', () => {
    propose();
    service.respond(
      response({
        action: 'counter',
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'Counter', contracts: ['API.v2'] },
        },
      }),
    );
    if (adapter === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    service = new CrossCrewPacts(store, clock, tenantId, { collaborators });
    expect(service.heldTaskIds(scopeId, 'a')).toEqual(['a:overlap']);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    expect(readPact()).toMatchObject({ state: 'countered', round: 2 });
    clock.advanceMs(600_000);
    service.sweepTimeouts(scopeId);
    expectBothDecisions();
    if (adapter === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    service = new CrossCrewPacts(store, clock, tenantId, { collaborators });
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
    expectBothDecisions();
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toHaveLength(1);
  });

  it('does not resolve a pact before its exact timeout boundary', () => {
    propose();
    clock.advanceMs(599_999);
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
    expect(readPact()).toEqual(pact());
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    clock.advanceMs(1);
    expect(service.sweepTimeouts(scopeId)).toHaveLength(1);
  });

  it.each(['claimed', 'in_progress', 'completed'] as const)(
    'rejects an older proposal targeting already %s newer work atomically',
    (state) => {
      const active = {
        ...store.getTask(tenantId, 'b:overlap')!,
        state,
        claimedBy: state === 'completed' ? null : 'newer-worker',
      };
      store.updateTask(active);
      const record = pair('a', 'b', 'pact-1');
      expect(() =>
        service.propose({
          scopeId,
          runId: 'a',
          directive: { ...negotiation(record), blockedTaskIds: ['a:overlap'] },
        }),
      ).toThrow(conflict);
      expect(store.getTask(tenantId, active.id)).toEqual(active);
      expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
      expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
      expect(store.getTask(tenantId, 'a:overlap')!.state).toBe('ready');
    },
  );

  it('allows fallback behind an active older peer without modifying that work', () => {
    const active = {
      ...store.getTask(tenantId, 'a:overlap')!,
      state: 'in_progress' as const,
      claimedBy: 'older-worker',
    };
    store.updateTask(active);
    const peerBefore = readRun('a').taskLabels;
    propose();
    clock.advanceMs(600_000);
    service.sweepTimeouts(scopeId);
    expect(store.getTask(tenantId, active.id)).toEqual(active);
    expect(readRun('a').taskLabels).toEqual(peerBefore);
    expectBothDecisions();
  });

  it.each([
    { path: 'timeout', work: 'in_progress', run: 'executing' },
    { path: 'timeout', work: 'completed', run: 'executing' },
    { path: 'timeout', work: 'completed', run: 'done' },
    { path: 'timeout', work: 'ready', run: 'failed' },
    { path: 'timeout', work: 'ready', run: 'stopped' },
    { path: 'round-2-impasse', work: 'in_progress', run: 'executing' },
    { path: 'round-2-impasse', work: 'completed', run: 'executing' },
    { path: 'round-2-impasse', work: 'completed', run: 'done' },
  ] as const)(
    'preserves canonical $path obligations with legacy newer $work work in a $run run',
    ({ path, work, run }) => {
      const record = pair('a', 'b', 'pact-1');
      service.propose({
        scopeId,
        runId: 'a',
        directive: { ...negotiation(record), blockedTaskIds: ['a:overlap'] },
      });
      expect(service.heldTaskIds(scopeId, 'a')).toEqual(['a:overlap']);
      expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
      if (path === 'round-2-impasse') {
        service.respond({
          ...response(),
          runId: 'b',
          action: 'counter',
          proposal: {
            kind: 'shared_contract',
            terms: { reason: 'One shared API', contracts: ['API.v2'] },
          },
        });
      }
      const target = {
        ...store.getTask(tenantId, 'b:overlap')!,
        state: work,
        claimedBy: work === 'in_progress' ? 'newer-worker' : null,
      };
      store.updateTask(target);
      const targetRun = { ...store.getCrewRun(tenantId, 'b')!, state: run };
      store.updateCrewRun(targetRun);
      const labels = structuredClone(readRun('b').taskLabels);
      if (path === 'timeout') {
        clock.advanceMs(600_000);
        expect(() => service.expire(scopeId, record.pactId)).not.toThrow();
      } else {
        expect(() =>
          service.respond({
            ...response({
              action: 'reject',
              expectedState: 'countered',
              expectedRound: 2,
            }),
            runId: 'a',
          }),
        ).not.toThrow();
      }
      expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
      expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expect(store.getTask(tenantId, target.id)).toEqual(target);
      expect(store.getCrewRun(tenantId, targetRun.id)).toEqual(targetRun);
      expect(readRun('b').taskLabels).toEqual(labels);
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([
        expect.objectContaining({
          dependentRunId: 'b',
          dependentTaskId: target.id,
          upstreamRunId: 'a',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
      expectBothDecisions();
      const resolved = readPact();
      const decisions = ['a', 'b'].map((runId) => store.listTaskDecisions(tenantId, runId));
      expect(service.sweepTimeouts(scopeId)).toEqual([]);
      expect(readPact()).toEqual(resolved);
      expect(['a', 'b'].map((runId) => store.listTaskDecisions(tenantId, runId))).toEqual(
        decisions,
      );
    },
  );

  it('sequences every scoped task at impasse without rewriting legacy completed work', () => {
    const record = pair('a', 'b', 'pact-1');
    const labels = readRun('b');
    labels.taskLabels['b:independent']!.territory = ['src/common'];
    labels.taskLabels['b:independent']!.contracts = ['API.v1'];
    store.putSharedRun(labels);
    record.terms
      .participants!.find((row) => row.runId === 'b')!
      .tasks.push({
        taskId: 'b:independent',
        territory: ['src/common'],
        contracts: ['API.v1'],
      });
    service.propose({
      scopeId,
      runId: 'a',
      directive: { ...negotiation(record), blockedTaskIds: ['a:overlap'] },
    });
    const completed = { ...store.getTask(tenantId, 'b:overlap')!, state: 'completed' as const };
    store.updateTask(completed);
    const independent = store.getTask(tenantId, 'b:independent');
    clock.advanceMs(600_000);
    expect(() => service.expire(scopeId, record.pactId)).not.toThrow();
    expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual(
      expect.arrayContaining(
        ['b:overlap', 'b:independent'].map((dependentTaskId) =>
          expect.objectContaining({
            dependentTaskId,
            upstreamRunId: 'a',
            gitMode: 'rebase_onto_peer',
            state: 'waiting',
          }),
        ),
      ),
    );
    expect(store.getTask(tenantId, completed.id)).toEqual(completed);
    expect(store.getTask(tenantId, 'b:independent')).toEqual(independent);
    expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
    expectBothDecisions();
  });

  it('replaces a reverse obligation at fallback without rewriting legacy completed work', () => {
    const record = pair('a', 'b', 'pact-1');
    const existing = dependency({
      dependentRunId: 'a',
      dependentTaskId: 'a:overlap',
      upstreamRunId: 'b',
      upstreamTaskId: 'b:overlap',
      state: 'waiting',
    });
    store.putCrossCrewDependency(existing);
    service.propose({
      scopeId,
      runId: 'a',
      directive: { ...negotiation(record), blockedTaskIds: ['a:overlap'] },
    });
    const completed = { ...store.getTask(tenantId, 'b:overlap')!, state: 'completed' as const };
    store.updateTask(completed);
    clock.advanceMs(600_000);
    expect(() => service.expire(scopeId, record.pactId)).not.toThrow();
    expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
    expect(store.getCrossCrewDependency(tenantId, scopeId, existing.depId)).toMatchObject({
      ...existing,
      state: 'cancelled',
      updatedAt: clock.now().toISOString(),
    });
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toContainEqual(
      expect.objectContaining({
        dependentRunId: 'b',
        dependentTaskId: 'b:overlap',
        upstreamRunId: 'a',
        gitMode: 'rebase_onto_peer',
        state: 'waiting',
      }),
    );
    expect(store.getTask(tenantId, completed.id)).toEqual(completed);
    expect(service.heldTaskIds(scopeId, 'a')).toEqual([]);
    expectBothDecisions();
  });

  it('rolls back fallback dependency rows and decisions together when readiness fails', () => {
    propose();
    const reverse = dependency({ dependentRunId: 'a', upstreamRunId: 'b', state: 'waiting' });
    store.putCrossCrewDependency(reverse);
    clock.advanceMs(600_000);
    vi.mocked(collaborators.refreshReadyInTx!).mockImplementation(() => {
      throw new Error('fallback readiness failure');
    });
    expect(() => service.sweepTimeouts(scopeId)).toThrow('fallback readiness failure');
    expect(readPact()).toEqual(pact());
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([reverse]);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'b')).toEqual([]);
  });

  it('resolves a cyclic fallback using the complete scoped dependency ledger', () => {
    seedRun(store, 'c');
    propose();
    // Neither edge involves just the two participants, and neither is waiting.
    store.putCrossCrewDependency(dependency());
    store.putCrossCrewDependency(
      dependency({
        depId: 'second',
        dependentRunId: 'c',
        upstreamRunId: 'b',
        state: 'upstream_failed',
      }),
    );
    const unrelated = dependency({
      depId: 'unrelated',
      dependentRunId: 'a',
      upstreamRunId: 'd',
      state: 'waiting',
    });
    store.putCrossCrewDependency(unrelated);
    clock.advanceMs(600_000);
    expect(service.sweepTimeouts(scopeId)).toHaveLength(1);
    expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expect(store.getCrossCrewDependency(tenantId, scopeId, 'existing')!.state).toBe('cancelled');
    expect(store.getCrossCrewDependency(tenantId, scopeId, 'second')!.state).toBe(
      'upstream_failed',
    );
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toHaveLength(4);
    expect(store.getCrossCrewDependency(tenantId, scopeId, unrelated.depId)).toEqual(unrelated);
    expectBothDecisions();
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
  });

  it.each(['timeout', 'expired-response', 'round-2-impasse'] as const)(
    'replaces a publicly accepted reverse sequence at %s without retaining pact holds',
    (path) => {
      const reverse = pact({
        kind: 'sequence',
        terms: {
          reason: 'Older consumer initially waits for newer implementation',
          dependencies: [
            {
              dependentRunId: 'a',
              dependentTaskId: 'a:overlap',
              upstreamRunId: 'b',
              upstreamTaskId: 'b:overlap',
              gitMode: 'wait_only',
            },
          ],
        },
      });
      reverse.pactId = 'reverse';
      reverse.proposerRunId = 'a';
      reverse.targetRunId = 'b';
      service.propose({
        scopeId,
        runId: 'a',
        directive: { ...negotiation(reverse), blockedTaskIds: ['a:overlap'] },
      });
      service.respond({ ...response(), runId: 'b', pactId: reverse.pactId });
      const reverseEdge = store.listCrossCrewDependencies(tenantId, scopeId)[0]!;
      propose();
      if (path === 'round-2-impasse') {
        service.respond(
          response({
            action: 'counter',
            proposal: {
              kind: 'shared_contract',
              terms: { reason: 'One shared API', contracts: ['API.v2'] },
            },
          }),
        );
        service.respond({
          ...response({ action: 'reject', expectedState: 'countered', expectedRound: 2 }),
          runId: 'b',
        });
      } else {
        clock.advanceMs(600_000);
        if (path === 'expired-response') service.respond(response());
        else service.sweepTimeouts(scopeId);
      }
      expect(readPact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
      expect(store.getCrossCrewPact(tenantId, scopeId, reverse.pactId)!.state).toBe('superseded');
      expect(store.getCrossCrewDependency(tenantId, scopeId, reverseEdge.depId)!.state).toBe(
        'cancelled',
      );
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toContainEqual(
        expect.objectContaining({
          dependentRunId: 'b',
          dependentTaskId: 'b:overlap',
          upstreamRunId: 'a',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      );
      for (const runId of ['a', 'b']) expect(service.heldTaskIds(scopeId, runId)).toEqual([]);
      expect(service.sweepTimeouts(scopeId)).toEqual([]);
    },
  );

  it.each(['pact', 'ledger'] as const)(
    'preserves existing older-wins sequencing across a three-run %s cycle',
    (source) => {
      seedRun(store, 'c');
      const first = pact({
        kind: 'sequence',
        terms: {
          reason: 'B follows older A',
          dependencies: [
            {
              dependentRunId: 'b',
              dependentTaskId: 'b:overlap',
              upstreamRunId: 'a',
              gitMode: 'rebase_onto_peer',
            },
          ],
        },
      });
      propose(first);
      service.respond(response());
      const canonical = store.listCrossCrewDependencies(tenantId, scopeId)[0]!;
      const reverseTerms = {
        dependentRunId: 'a',
        dependentTaskId: 'a:overlap',
        upstreamRunId: 'c',
        gitMode: 'wait_only' as const,
      };
      if (source === 'pact') {
        const base = pair('a', 'c', 'reverse-a-c');
        const reverse: CrossCrewPact = {
          ...base,
          kind: 'sequence',
          terms: {
            reason: 'A waits for C',
            dependencies: [reverseTerms],
            participants: base.terms.participants,
          },
        };
        service.propose({
          scopeId,
          runId: 'a',
          directive: { ...negotiation(reverse), blockedTaskIds: ['a:overlap'] },
        });
        service.respond({ ...response(), runId: 'c', pactId: reverse.pactId });
      } else {
        store.putCrossCrewDependency(dependency({ ...reverseTerms, state: 'waiting' }));
      }
      const reversed = store
        .listCrossCrewDependencies(tenantId, scopeId)
        .find((row) => row.dependentRunId === 'a')!;
      const impasse = pair('c', 'b', 'impasse-c-b');
      service.propose({
        scopeId,
        runId: 'c',
        directive: { ...negotiation(impasse), blockedTaskIds: ['c:overlap'] },
      });
      vi.mocked(collaborators.refreshReadyInTx!).mockClear();
      clock.advanceMs(600_000);
      expect(service.expire(scopeId, impasse.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(store.getCrossCrewDependency(tenantId, scopeId, canonical.depId)).toEqual(canonical);
      expect(readPact().state).toBe('accepted');
      expect(store.getCrossCrewDependency(tenantId, scopeId, reversed.depId)!.state).toBe(
        'cancelled',
      );
      if (source === 'pact')
        expect(store.getCrossCrewPact(tenantId, scopeId, 'reverse-a-c')!.state).toBe('superseded');
      expect(collaborators.refreshReadyInTx).toHaveBeenCalledWith({
        tenantId,
        scopeId,
        runId: 'a',
      });
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toContainEqual(
        expect.objectContaining({
          dependentRunId: 'c',
          dependentTaskId: 'c:overlap',
          upstreamRunId: 'b',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      );
      for (const runId of ['a', 'b', 'c']) expect(service.heldTaskIds(scopeId, runId)).toEqual([]);
      expect(service.sweepTimeouts(scopeId)).toEqual([]);
    },
  );

  it('renews cancelled canonical terms with a stable new identity while preserving history', () => {
    const first = pact({
      kind: 'sequence',
      terms: {
        reason: 'B follows older A',
        dependencies: [
          {
            dependentRunId: 'b',
            dependentTaskId: 'b:overlap',
            upstreamRunId: 'a',
            gitMode: 'rebase_onto_peer',
          },
        ],
      },
    });
    propose(first);
    service.respond(response());
    const original = store.listCrossCrewDependencies(tenantId, scopeId)[0]!;
    // Older releases could cancel this canonical edge during a three-run impasse.
    const cancelled = { ...original, state: 'cancelled' as const };
    store.putCrossCrewDependency(cancelled);
    store.putCrossCrewPact({ ...readPact(), state: 'superseded' });
    const renewed = pair('b', 'a', 'renewed-b-a');
    propose(renewed);
    clock.advanceMs(600_000);
    const generated: string[][] = [];
    const policy = new HybridPeerArbiter({ bilateralNegotiation: true });
    const arbiter: CrossCrewArbiter = {
      mode: 'hybrid',
      evaluatePlan: (context) => policy.evaluatePlan(context),
      evaluateEvent: (context) => {
        const directive = policy.evaluateEvent(context);
        if (directive.kind !== 'apply_pact') throw new Error('expected agreement');
        generated.push(directive.dependencies.map((row) => row.depId));
        return directive;
      },
    };
    service = new CrossCrewPacts(store, clock, tenantId, { collaborators, arbiters: [arbiter] });
    vi.mocked(collaborators.refreshReadyInTx!).mockImplementationOnce(() => {
      throw new Error('retry renewed fallback');
    });
    expect(() => service.expire(scopeId, renewed.pactId)).toThrow('retry renewed fallback');
    expect(store.getCrossCrewPact(tenantId, scopeId, renewed.pactId)!.state).toBe('proposed');
    clock.advanceMs(1);
    expect(service.expire(scopeId, renewed.pactId)).toMatchObject({
      state: 'accepted',
      kind: 'sequence',
    });
    expect(generated).toHaveLength(2);
    expect(generated[0]).toEqual(generated[1]);
    expect(generated[0]).not.toContain(original.depId);
    expect(store.getCrossCrewDependency(tenantId, scopeId, original.depId)).toEqual(cancelled);
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toContainEqual(
      expect.objectContaining({
        depId: generated[0]![0],
        dependentRunId: 'b',
        dependentTaskId: 'b:overlap',
        upstreamRunId: 'a',
        gitMode: 'rebase_onto_peer',
        state: 'waiting',
      }),
    );
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
  });

  it('does not let foreign tenant/scope ledger edges influence a fallback', () => {
    propose();
    store.putCrossCrewDependency(
      dependency({
        depId: 'foreign-tenant',
        tenantId: 'other',
        dependentRunId: 'a',
        upstreamRunId: 'b',
      }),
    );
    store.putCrossCrewDependency(
      dependency({
        depId: 'foreign-scope',
        scopeId: 'other',
        dependentRunId: 'a',
        upstreamRunId: 'b',
      }),
    );
    clock.advanceMs(600_000);
    expect(service.sweepTimeouts(scopeId)).toHaveLength(1);
    expectBothDecisions();
    expect(store.listCrossCrewDependencies('other', scopeId)).toHaveLength(1);
    expect(store.listCrossCrewDependencies(tenantId, 'other')).toHaveLength(1);
  });

  it('treats duplicate proposals as no-ops and rejects duplicate/stale transitions without duplicate decisions', () => {
    propose();
    propose();
    expect(collaborators.invitationInTx).toHaveBeenCalledTimes(1);
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toHaveLength(1);
    service.respond(response());
    expect(() => service.respond(response())).toThrow(conflict);
    expect(() => service.respond(response({ expectedRound: 2 }))).toThrow(conflict);
    expectBothDecisions();
  });

  it('releases only the accepted pact holds while another unresolved pact still holds the task', () => {
    propose();
    propose({ ...pact(), pactId: 'pact-2' });
    expect(readRun('b').pactHolds).toEqual({
      'pact-1': ['b:overlap'],
      'pact-2': ['b:overlap'],
    });
    service.respond(response());
    expect(readRun('b').pactHolds).toEqual({ 'pact-2': ['b:overlap'] });
    expect(service.heldTaskIds(scopeId, 'b')).toEqual(['b:overlap']);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('blocked');
    expect(readRun('b').waitReason).toBe('waiting_on_peer_pact');
    expect(store.getCrossCrewPact(tenantId, scopeId, 'pact-2')!.state).toBe('proposed');
    expectBothDecisions();
  });

  it('rejects a declared async invitation callback before invoking it and rolls back the proposal', () => {
    const called = vi.fn();
    collaborators.invitationInTx = async () => {
      called();
    };
    expect(() => propose()).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    expect(called).not.toHaveBeenCalled();
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
    expect(collaborators.afterCommit).not.toHaveBeenCalled();
  });

  it('rolls back a callback returning a thenable, including its synchronous store writes', () => {
    const then = vi.fn();
    collaborators.invitationInTx = () => {
      store.updateTask({ ...store.getTask(tenantId, 'b:independent')!, state: 'blocked' });
      return { then };
    };
    expect(() => propose()).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    expect(then).not.toHaveBeenCalled();
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
    expect(store.getTask(tenantId, 'b:independent')!.state).toBe('ready');
    expect(collaborators.afterCommit).not.toHaveBeenCalled();
  });

  it('fences a returned promise continuation from writing after the callback transaction ends', async () => {
    let continuation: Promise<void> | undefined;
    collaborators.invitationInTx = () => {
      continuation = Promise.resolve().then(() => {
        store.updateTask({ ...store.getTask(tenantId, 'b:independent')!, state: 'blocked' });
      });
      return continuation;
    };
    expect(() => propose()).toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
    await expect(continuation).rejects.toThrow(conflict);
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'b:independent')!.state).toBe('ready');
    expect(collaborators.afterCommit).not.toHaveBeenCalled();
  });

  it('rolls back acceptance and suppresses observers when readiness fails', () => {
    propose();
    const before = ['a', 'b'].map(readRun);
    const committed = vi.mocked(collaborators.afterCommit!).mock.calls.length;
    vi.mocked(collaborators.refreshReadyInTx!).mockImplementation(() => {
      throw new Error('readiness failure');
    });
    expect(() => service.respond(response())).toThrow('readiness failure');
    expect(readPact()).toEqual(pact());
    expect(['a', 'b'].map(readRun)).toEqual(before);
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'b')).toEqual([]);
    expect(collaborators.afterCommit).toHaveBeenCalledTimes(committed);
  });

  it('defers effects to outer commit and discards all lifecycle changes on outer rollback', () => {
    expect(() =>
      store.transaction(() => {
        propose();
        expect(collaborators.afterCommit).not.toHaveBeenCalled();
        service.respond(response());
        expect(collaborators.afterCommit).not.toHaveBeenCalled();
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(collaborators.afterCommit).not.toHaveBeenCalled();
    store.transaction(() => {
      propose();
      expect(collaborators.afterCommit).not.toHaveBeenCalled();
    });
    expect(collaborators.afterCommit).toHaveBeenCalledTimes(1);
  });

  it('durably associates one explicit Class C question with both parents across restart and never repeats it', () => {
    propose();
    const escalation = response({
      action: 'escalate',
      escalation: {
        reason: 'Requirements disagree',
        reasonCategory: 'spec_contradiction',
        question: 'Which contract wins?',
        impactedBoundary: 'API version',
      },
    });
    service.respond(escalation);
    expect(readPact()).toMatchObject({ state: 'escalated', kind: 'escalate' });
    const questions = readRun('b').questions!;
    expect(questions).toHaveLength(1);
    const question = questions[0]!;
    const text = JSON.stringify(question);
    for (const reference of ['#101', '#102', 'issue-a', 'issue-b'])
      expect(text).toContain(reference);
    for (const runId of ['a', 'b']) {
      expect(readRun(runId).ownerNeeded).toBe(true);
      expect(readRun(runId).pactQuestions?.['pact-1']).toBe(question.questionId);
    }
    expect(
      readRun('b').projection!.intents.filter((intent) => intent.kind === 'question'),
    ).toHaveLength(1);
    expect(collaborators.questionIntentInTx).toHaveBeenCalledTimes(1);
    if (adapter === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    service = new CrossCrewPacts(store, clock, tenantId, { collaborators });
    expect(readRun('b').questions).toEqual(questions);
    for (const runId of ['a', 'b']) {
      expect(readRun(runId).pactQuestions?.['pact-1']).toBe(question.questionId);
      expect(readRun(runId).ownerNeeded).toBe(true);
    }
    expect(
      readRun('b').projection!.intents.filter((intent) => intent.kind === 'question'),
    ).toHaveLength(1);
    expect(() => service.respond(escalation)).toThrow(conflict);
    clock.advanceMs(600_000);
    expect(service.sweepTimeouts(scopeId)).toEqual([]);
    expect(readRun('b').questions).toHaveLength(1);
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
  });

  it('rolls back question, owner-needed flags and pact state when question intent persistence fails', () => {
    propose();
    vi.mocked(collaborators.questionIntentInTx!).mockImplementation(() => {
      throw new Error('intent failure');
    });
    expect(() =>
      service.respond(
        response({
          action: 'escalate',
          escalation: {
            reason: 'Boundary conflict',
            reasonCategory: 'architecture_or_schema_boundary',
            question: 'Choose a schema?',
            impactedBoundary: 'Schema',
          },
        }),
      ),
    ).toThrow('intent failure');
    expect(readPact()).toMatchObject({ state: 'proposed' });
    for (const runId of ['a', 'b']) {
      expect(readRun(runId).ownerNeeded).not.toBe(true);
      expect(readRun(runId).questions ?? []).toEqual([]);
      expect(readRun(runId).pactQuestions?.['pact-1']).toBeUndefined();
    }
  });

  it.each(['tenant', 'scope'] as const)('rejects participants outside the exact %s', (boundary) => {
    const foreign = 'foreign';
    seedRun(
      store,
      foreign,
      boundary === 'tenant' ? 'other' : tenantId,
      boundary === 'scope' ? 'other' : scopeId,
    );
    const record = pact();
    record.targetRunId = foreign;
    record.terms.participants![0] = {
      runId: foreign,
      createdAt: now,
      tasks: [{ taskId: `${foreign}:overlap`, territory: ['src/common'], contracts: ['API.v1'] }],
    };
    if (record.kind === 'partition') {
      record.terms.partitions[0] = {
        runId: foreign,
        taskIds: [`${foreign}:overlap`],
        territory: ['src/common/a'],
      };
    }
    expect(() => propose(record)).toThrow();
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
    expect(collaborators.invitationInTx).not.toHaveBeenCalled();
  });

  it('rejects foreign tenant/scope reads and responses before calling an arbiter', () => {
    propose();
    seedScope(store, tenantId, 'other');
    const arbiter: CrossCrewArbiter = {
      mode: 'hybrid',
      evaluatePlan: vi.fn(),
      evaluateEvent: vi.fn(),
    };
    const isolated = new CrossCrewPacts(store, clock, tenantId, { arbiters: [arbiter] });
    expect(() => isolated.respond({ ...response(), scopeId: 'other' })).toThrow();
    const otherTenant = new CrossCrewPacts(store, clock, 'other', { arbiters: [arbiter] });
    expect(() => otherTenant.respond(response())).toThrow();
    expect(arbiter.evaluateEvent).not.toHaveBeenCalled();
    expect(readPact()).toMatchObject({ state: 'proposed' });
  });

  it('rejects forged task ownership, ages and held tasks without partial writes', () => {
    const wrongOwner = pact();
    wrongOwner.terms.participants![1]!.tasks[0]!.taskId = 'a:overlap';
    expect(() => propose(wrongOwner)).toThrow();
    const wrongAge = pact();
    wrongAge.terms.participants![1]!.createdAt = older;
    expect(() => propose(wrongAge)).toThrow();
    expect(() =>
      service.propose({
        scopeId,
        runId: 'b',
        directive: {
          ...negotiation(),
          kind: 'negotiate_pact',
          pacts: [pact()],
          dependencies: [],
          recipientRole: 'planner',
          blockedTaskIds: ['b:independent'],
        },
      }),
    ).toThrow();
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'b:overlap')!.state).toBe('ready');
  });

  it.each(['a', 'b'])(
    'rejects a truthful but nonoverlapping task in participant %s scope',
    (runId) => {
      const record = pact();
      record.terms
        .participants!.find((participant) => participant.runId === runId)!
        .tasks.push({
          taskId: `${runId}:independent`,
          territory: [`src/independent/${runId}`],
          contracts: [],
        });
      const directive = negotiation(record);
      if (directive.kind !== 'negotiate_pact') throw new Error('expected negotiation');
      if (runId === 'b') directive.blockedTaskIds.push('b:independent');
      expect(() => service.propose({ scopeId, runId: 'b', directive })).toThrow();
      expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
      expect(store.getTask(tenantId, 'b:independent')!.state).toBe('ready');
      expect(service.heldTaskIds(scopeId, 'b')).toEqual([]);
      expect(collaborators.invitationInTx).not.toHaveBeenCalled();
    },
  );

  it('rejects a unilateral agreement that imposes sequencing on its target', () => {
    const terms = {
      dependentRunId: 'a',
      dependentTaskId: 'a:overlap',
      upstreamRunId: 'b',
      gitMode: 'wait_only' as const,
    };
    const record = pact({
      kind: 'sequence',
      terms: { reason: 'Unilateral target mutation', dependencies: [terms] },
    });
    delete record.terms.participants;
    record.state = 'accepted';
    record.decidedBy = 'cross-crew:hybrid';
    expect(() =>
      service.propose({
        scopeId,
        runId: 'b',
        directive: {
          kind: 'apply_pact',
          pacts: [record],
          dependencies: [dependency({ ...terms, state: 'waiting', createdAt: now })],
        },
      }),
    ).toThrow();
    expect(store.listCrossCrewPacts(tenantId, scopeId)).toEqual([]);
    expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([]);
    expect(store.getTask(tenantId, 'a:overlap')!.state).toBe('ready');
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'b')).toEqual([]);
  });

  it.each([false, true])(
    'accepts and retries a unilateral agreement with reused dependency=%s',
    (reuse) => {
      const terms = {
        dependentRunId: 'b',
        dependentTaskId: 'b:overlap',
        upstreamRunId: 'a',
        gitMode: 'wait_only' as const,
      };
      const record = pact({
        kind: 'sequence',
        terms: { reason: 'Wait for the older peer', dependencies: [terms] },
      });
      delete record.terms.participants;
      record.state = 'accepted';
      record.decidedBy = 'cross-crew:hybrid';
      const row = dependency({ ...terms, state: 'waiting', createdAt: reuse ? older : now });
      if (reuse) store.putCrossCrewDependency(row);
      const input = {
        scopeId,
        runId: 'b',
        directive: {
          kind: 'apply_pact' as const,
          pacts: [record],
          dependencies: reuse ? [] : [row],
        },
      };
      service.propose(input);
      service.propose(input);
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([row]);
      expect(readPact()).toEqual(record);
      expect(readRun('b')).toMatchObject({
        waitReason: 'waiting_on_peer_run',
        ownerNeeded: false,
      });
      expectBothDecisions();
      expect(collaborators.afterCommit).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps active work immutable on holds and on acceptance', () => {
    const active = {
      ...store.getTask(tenantId, 'b:overlap')!,
      state: 'in_progress' as const,
      claimedBy: 'worker',
    };
    store.updateTask(active);
    expect(() => propose()).toThrow(conflict);
    expect(store.getTask(tenantId, active.id)).toEqual(active);
    store.updateTask({ ...active, state: 'ready', claimedBy: null });
    propose();
    const peer = {
      ...store.getTask(tenantId, 'a:overlap')!,
      state: 'claimed' as const,
      claimedBy: 'peer-worker',
    };
    store.updateTask(peer);
    expect(() => service.respond(response())).toThrow(conflict);
    expect(store.getTask(tenantId, peer.id)).toEqual(peer);
    expect(readPact()).toMatchObject({ state: 'proposed' });
    expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
  });

  it('rejects arbiter-injected out-of-scope dependencies and identity/round mutations', () => {
    propose();
    const policy = new HybridPeerArbiter({ bilateralNegotiation: true });
    for (const corrupt of ['scope', 'round', 'dependency'] as const) {
      const arbiter: CrossCrewArbiter = {
        mode: 'hybrid',
        evaluatePlan: () => ({ kind: 'allow' }),
        evaluateEvent: (context) => {
          const directive = policy.evaluateEvent(context);
          if (directive.kind !== 'apply_pact') throw new Error('expected agreement');
          if (corrupt === 'scope') directive.pacts[0]!.scopeId = 'other';
          if (corrupt === 'round') directive.pacts[0]!.round = 2;
          if (corrupt === 'dependency')
            directive.dependencies.push(dependency({ scopeId: 'other' }));
          return directive;
        },
      };
      const unsafe = new CrossCrewPacts(store, clock, tenantId, { arbiters: [arbiter] });
      expect(() => unsafe.respond(response())).toThrow();
      expect(readPact()).toEqual(pact());
      expect(store.listCrossCrewDependencies(tenantId, scopeId)).toEqual([]);
      expect(store.listTaskDecisions(tenantId, 'a')).toEqual([]);
    }
  });

  it('uses the same lifecycle and both-run Class B provenance for a team-lead arbiter', () => {
    store.putSharedScope({
      ...store.getSharedScope(tenantId, scopeId)!,
      coordinationMode: 'team_lead',
    });
    const policy = new HybridPeerArbiter({ bilateralNegotiation: true });
    const arbiter: CrossCrewArbiter = {
      mode: 'team_lead',
      evaluatePlan: () => ({ kind: 'allow' }),
      evaluateEvent: (context) => {
        const directive = policy.evaluateEvent({
          ...context,
          pacts: context.pacts.map((record) => ({ ...record, arbiterMode: 'hybrid' })),
        });
        if (directive.kind !== 'allow') {
          directive.pacts = directive.pacts.map((record) => ({
            ...record,
            arbiterMode: 'team_lead',
            decidedBy: 'cross-crew:team_lead',
          }));
        }
        return directive;
      },
    };
    service = new CrossCrewPacts(store, clock, tenantId, { arbiters: [arbiter], collaborators });
    const record = { ...pact(), arbiterMode: 'team_lead' as const };
    service.propose({
      scopeId,
      runId: 'b',
      directive: {
        kind: 'negotiate_pact',
        pacts: [record],
        dependencies: [],
        blockedTaskIds: ['b:overlap'],
        recipientRole: 'team_lead',
      },
    });
    service.respond(response());
    expectBothDecisions('team_lead');
  });
});
