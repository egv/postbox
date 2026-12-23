import { describe, expect, it } from 'vitest';
import type {
  BlackboardRunEntry,
  CrossCrewArbiter,
  CrossCrewPact,
  CrossCrewPlanContext,
  PeerRelationDeclaration,
} from '../../src/domain/cross-crew';
import type { SharedPlanTask } from '../../src/domain/shared';
import { HybridPeerArbiter } from '../../src/services/cross-crew';

const now = '2026-12-20T12:00:00.000Z';
const createdAt = '2026-12-20T11:00:00.000Z';
const task = (key: string): SharedPlanTask => ({
  key,
  title: key,
  description: `Implement ${key}`,
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
});

function run(runId: string, timestamp: string, keys: string[]): BlackboardRunEntry {
  return {
    runId,
    title: runId,
    state: 'executing',
    territory: [],
    contracts: [],
    tasks: keys.map((key) => ({
      key,
      taskId: `persisted-${runId}-${key}`,
      title: key,
      state: 'blocked',
      territory: [],
      contracts: [],
      dependsOn: [],
    })),
    decisions: [],
    createdAt: timestamp,
    updatedAt: now,
  };
}

function context(peerRelations?: PeerRelationDeclaration[]): CrossCrewPlanContext {
  return {
    tenantId: 'tenant',
    scopeId: 'scope',
    runId: 'run-b',
    runCreatedAt: createdAt,
    now,
    pactTimeoutSeconds: 90,
    blackboard: {
      scopeId: 'scope',
      generatedAt: now,
      entries: [
        run('run-a', '2026-12-20T10:00:00.000Z', ['schema']),
        run('run-b', createdAt, ['billing', 'docs']),
      ],
    },
    pacts: [],
    dependencies: [],
    plan: {
      tasks: [task('billing'), task('docs')],
      ...(peerRelations === undefined ? {} : { peerRelations }),
    },
  };
}

const arbiter: CrossCrewArbiter = new HybridPeerArbiter();
function applied(input: CrossCrewPlanContext) {
  const directive = arbiter.evaluatePlan(input);
  expect(directive.kind).toBe('apply_pact');
  if (directive.kind !== 'apply_pact') throw new Error('Expected immediate pact application');
  return directive;
}

function dependencyTerms(pact: CrossCrewPact) {
  if ((pact.kind !== 'sequence' && pact.kind !== 'deduplicate') || !pact.terms.dependencies?.length)
    throw new Error('Expected accepted dependency terms');
  return pact.terms.dependencies;
}

describe('059 HybridPeerArbiter synchronous policy', () => {
  it('implements the shared hybrid interface and allows disjoint declarations without extra work', () => {
    const input = context();
    input.plan.territory = ['src/billing'];
    input.plan.contracts = ['BillingLedger'];
    input.plan.tasks[1]!.territory = ['docs/billing'];
    input.blackboard.entries[0]!.territory = ['src/bill'];
    input.blackboard.entries[0]!.contracts = ['Invoices'];
    input.blackboard.entries[0]!.tasks[0]!.territory = ['src/bill'];
    input.blackboard.entries[0]!.tasks[0]!.contracts = ['Invoices'];
    const original = structuredClone(input);

    expect(arbiter.mode).toBe('hybrid');
    expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
    expect(input).toStrictEqual(original);
  });

  it.each([undefined, []])('allows legacy omissions and empty relations: %j', (relations) => {
    const input = context(relations);
    input.blackboard.entries[0]!.territory = ['src/billing'];
    input.blackboard.entries[0]!.contracts = ['BillingLedger'];
    input.blackboard.entries[0]!.tasks[0]!.territory = ['src/billing'];
    input.blackboard.entries[0]!.tasks[0]!.contracts = ['BillingLedger'];
    // Unknown territory is not a declaration of overlap.
    expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
  });

  it.each([undefined, []])(
    'does not infer legacy plan declarations from persisted tasks: %j',
    (relations) => {
      const input = context(relations);
      for (const entry of input.blackboard.entries) {
        entry.territory = ['src/billing'];
        entry.contracts = ['BillingLedger'];
        entry.tasks[0]!.territory = ['src/billing/schema.ts'];
        entry.tasks[0]!.contracts = ['BillingLedger'];
      }
      const original = structuredClone(input);

      expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
      expect(input).toStrictEqual(original);
    },
  );

  it('allows disjoint task declarations despite a broader run summary', () => {
    const input = context();
    input.plan.territory = ['src'];
    input.plan.contracts = ['BillingLedger'];
    for (const plannedTask of input.plan.tasks) {
      plannedTask.territory = [`src/${plannedTask.key}`];
      plannedTask.contracts = [];
    }
    input.blackboard.entries[0]!.territory = ['src/schema'];
    input.blackboard.entries[0]!.contracts = ['BillingLedger'];
    input.blackboard.entries[0]!.tasks[0]!.territory = ['src/schema'];
    input.blackboard.entries[0]!.tasks[0]!.contracts = ['BillingLedger'];

    expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
  });

  describe.each(['sequence', 'deduplicate'] as const)('%s', (kind) => {
    it('rejects a finite timeout that exceeds the representable expiry range', () => {
      const input = context([{ kind, targetRunId: 'run-a' }]);
      input.pactTimeoutSeconds = 1e13;
      const original = structuredClone(input);

      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
      expect(input).toStrictEqual(original);
    });

    it.each(['wait_only', 'rebase_onto_peer'] as const)(
      'immediately accepts Class B task terms with explicit %s dependencies',
      (gitMode) => {
        const reason = 'Reuse the peer schema';
        const input = context([
          {
            kind,
            targetRunId: 'run-a',
            taskKeys: ['billing'],
            upstreamTaskId: 'persisted-run-a-schema',
            gitMode,
            reason,
          },
        ]);
        const original = structuredClone(input);
        const directive = applied(input);
        const terms = {
          dependentRunId: 'run-b',
          dependentTaskId: 'persisted-run-b-billing',
          upstreamRunId: 'run-a',
          upstreamTaskId: 'persisted-run-a-schema',
          gitMode,
        };
        expect(directive).toStrictEqual({
          kind: 'apply_pact',
          pacts: [
            {
              pactId: expect.any(String),
              tenantId: 'tenant',
              scopeId: 'scope',
              proposerRunId: 'run-b',
              targetRunId: 'run-a',
              arbiterMode: 'hybrid',
              kind,
              state: 'accepted',
              round: 1,
              expiresAt: '2026-12-20T12:01:30.000Z',
              decidedBy: 'cross-crew:hybrid',
              terms: {
                reason,
                dependencies: [terms],
                ...(kind === 'deduplicate' ? { taskIds: ['persisted-run-b-billing'] } : {}),
              },
              createdAt: now,
              updatedAt: now,
            },
          ],
          dependencies: [
            {
              ...terms,
              depId: expect.any(String),
              tenantId: 'tenant',
              scopeId: 'scope',
              state: 'waiting',
              createdAt: now,
              updatedAt: now,
            },
          ],
        });
        expect(input).toStrictEqual(original);
      },
    );

    it('uses whole-run scope and explicit default git terms when optional fields are omitted', () => {
      const directive = applied(context([{ kind, targetRunId: 'run-a' }]));
      expect(directive.dependencies).toHaveLength(1);
      expect(directive.dependencies[0]).toMatchObject({
        dependentRunId: 'run-b',
        upstreamRunId: 'run-a',
        gitMode: 'rebase_onto_peer',
        state: 'waiting',
      });
      expect(directive.dependencies[0]).not.toHaveProperty('dependentTaskId');
      expect(directive.dependencies[0]).not.toHaveProperty('upstreamTaskId');
      expect(directive.pacts[0]!.terms.reason).toEqual(expect.stringMatching(/\S/));
      if (kind === 'deduplicate') {
        expect(directive.pacts[0]!.terms).toMatchObject({
          taskIds: ['persisted-run-b-billing', 'persisted-run-b-docs'],
        });
      }
    });

    it('reads task-level declarations with the same explicit task-key scope', () => {
      const input = context();
      input.plan.tasks[0]!.peerRelations = [{ kind, targetRunId: 'run-a', taskKeys: ['billing'] }];
      expect(applied(input).dependencies.map((dependency) => dependency.dependentTaskId)).toEqual([
        'persisted-run-b-billing',
      ]);
    });

    it('emits one pact and dependency for the same run and task declaration', () => {
      const relation = { kind, targetRunId: 'run-a', taskKeys: ['billing'] };
      const input = context([relation]);
      const directive = applied(input);
      input.plan.tasks[0]!.peerRelations = [structuredClone(relation)];

      expect(applied(input)).toStrictEqual(directive);
      expect(directive.pacts).toHaveLength(1);
      expect(directive.dependencies).toHaveLength(1);
    });

    it('orders equal-age peers by runId independently of declaration and snapshot order', () => {
      const input = context([
        { kind, targetRunId: 'run-a2', taskKeys: ['billing'] },
        { kind, targetRunId: 'run-a1', taskKeys: ['docs'] },
      ]);
      input.blackboard.entries.splice(
        0,
        1,
        run('run-a2', createdAt, ['schema']),
        run('run-a1', createdAt, ['schema']),
      );
      const directive = applied(input);

      expect(directive.pacts.map((pact) => pact.targetRunId)).toEqual(['run-a1', 'run-a2']);
      expect(directive.dependencies.map((dependency) => dependency.upstreamRunId)).toEqual([
        'run-a1',
        'run-a2',
      ]);
      input.plan.peerRelations!.reverse();
      input.blackboard.entries.reverse();
      expect(applied(input)).toStrictEqual(directive);
    });

    it('uses explicit task declarations to keep unrelated tasks out of run summary overlap', () => {
      const input = context([{ kind, targetRunId: 'run-a', taskKeys: ['billing'] }]);
      input.plan.territory = ['src/billing', 'docs'];
      input.plan.contracts = ['BillingLedger'];
      input.plan.tasks[0]!.territory = ['src/billing'];
      input.plan.tasks[0]!.contracts = ['BillingLedger'];
      input.plan.tasks[1]!.territory = ['docs'];
      input.plan.tasks[1]!.contracts = [];
      input.blackboard.entries[0]!.territory = ['src/billing'];
      input.blackboard.entries[0]!.contracts = ['BillingLedger'];
      input.blackboard.entries[0]!.tasks[0]!.territory = ['src/billing'];
      input.blackboard.entries[0]!.tasks[0]!.contracts = ['BillingLedger'];
      expect(applied(input).dependencies.map((dependency) => dependency.dependentTaskId)).toEqual([
        'persisted-run-b-billing',
      ]);
    });

    it.each([
      ['run-z', '2026-12-20T10:59:59.999Z', true],
      ['run-a', createdAt, true],
      ['run-a', '2026-12-20T12:00:00.000+01:00', true],
      ['run-z', createdAt, false],
      ['run-a', '2026-12-20T11:00:00.001Z', false],
    ] as const)('orders peer %s at %s by createdAt then runId', (runId, timestamp, older) => {
      const input = context([{ kind, targetRunId: runId }]);
      input.blackboard.entries[0] = run(runId, timestamp, ['schema']);
      if (older) expect(applied(input).pacts[0]!.targetRunId).toBe(runId);
      else
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'CONFLICT' }),
        );
    });

    it('rejects unknown task keys instead of widening their scope', () => {
      const input = context([{ kind, targetRunId: 'run-a', taskKeys: ['missing'] }]);
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    });

    it('requires supplied persisted task IDs instead of inventing IDs from proposal keys', () => {
      const input = context([{ kind, targetRunId: 'run-a', taskKeys: ['billing'] }]);
      input.blackboard.entries = input.blackboard.entries.filter(
        (entry) => entry.runId !== input.runId,
      );
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'CONFLICT' }),
      );
    });
  });

  it('can sequence the whole run without a current-run task projection', () => {
    const input = context([{ kind: 'sequence', targetRunId: 'run-a' }]);
    input.blackboard.entries = input.blackboard.entries.slice(0, 1);
    expect(applied(input).dependencies[0]).not.toHaveProperty('dependentTaskId');
  });

  it('keeps task-level declarations with omitted taskKeys scoped to the whole run', () => {
    const input = context();
    input.plan.tasks[0]!.peerRelations = [{ kind: 'sequence', targetRunId: 'run-a' }];
    expect(applied(input).dependencies[0]).not.toHaveProperty('dependentTaskId');
  });

  it('returns deterministic, independent records regardless of peer and declaration ordering', () => {
    const input = context([
      { kind: 'sequence', targetRunId: 'run-a', taskKeys: ['docs', 'billing'] },
      { kind: 'deduplicate', targetRunId: 'run-z', taskKeys: ['billing'] },
    ]);
    input.blackboard.entries.push(run('run-z', '2026-12-20T09:00:00.000Z', ['schema']));
    const original = structuredClone(input);
    const first = applied(input);
    const reordered = structuredClone(input);
    reordered.blackboard.entries.reverse();
    reordered.plan.peerRelations!.reverse();
    reordered.plan.peerRelations![1]!.taskKeys!.reverse();
    expect(applied(reordered)).toStrictEqual(first);
    expect(first.pacts.map((pact) => pact.targetRunId)).toEqual(['run-z', 'run-a']);
    expect(new Set(first.pacts.map((pact) => pact.pactId)).size).toBe(2);
    expect(new Set(first.dependencies.map((dependency) => dependency.depId)).size).toBe(3);
    first.pacts[0]!.terms.reason = 'Changed by caller';
    expect(applied(input).pacts[0]!.terms.reason).not.toBe('Changed by caller');
    expect(input).toStrictEqual(original);
  });

  it.each(['partition', 'shared_contract'] as const)(
    'fails explicitly for %s without negotiating or accepting it',
    (kind) => {
      const input = context([{ kind: 'sequence', targetRunId: 'run-a' }]);
      input.plan.tasks[0]!.peerRelations = [{ kind, targetRunId: 'run-a' }];
      const original = structuredClone(input);
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
      expect(input).toStrictEqual(original);
    },
  );

  it.each(['run-a-missing', 'run-b'])('rejects a missing or self peer: %s', (targetRunId) => {
    expect(() => arbiter.evaluatePlan(context([{ kind: 'sequence', targetRunId }]))).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
  });

  it('requires upstreamTaskId to identify a persisted peer task', () => {
    expect(() =>
      arbiter.evaluatePlan(
        context([{ kind: 'sequence', targetRunId: 'run-a', upstreamTaskId: 'schema' }]),
      ),
    ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });

  it.each(['territory', 'contracts'] as const)(
    'does not silently allow unresolved task %s overlap',
    (field) => {
      const input = context();
      input.plan.tasks[0]![field] = [
        field === 'territory' ? 'src/billing/schema.ts' : 'BillingLedger',
      ];
      input.blackboard.entries[0]!.tasks[0]![field] = [
        field === 'territory' ? 'src/billing' : 'BillingLedger',
      ];
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
      input.plan.peerRelations = [
        { kind: 'sequence', targetRunId: 'run-a', taskKeys: ['billing'] },
      ];
      expect(applied(input).dependencies).toHaveLength(1);
      input.plan.tasks[1]![field] = [...input.plan.tasks[0]![field]!];
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    },
  );

  it('rejects a blackboard from a different scope', () => {
    const input = context([{ kind: 'sequence', targetRunId: 'run-a' }]);
    input.blackboard.scopeId = 'another-scope';
    expect(() => arbiter.evaluatePlan(input)).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
  });

  describe.each(['sequence', 'deduplicate'] as const)('accepted %s coordination', (kind) => {
    function coordinated(wholeRun = false, taskKeys = ['billing']) {
      const input = context([
        {
          kind,
          targetRunId: 'run-a',
          ...(wholeRun ? {} : { taskKeys }),
          upstreamTaskId: 'persisted-run-a-schema',
        },
      ]);
      input.plan.tasks[0]!.territory = ['src/billing'];
      input.blackboard.entries[0]!.territory = ['src/billing'];
      input.blackboard.entries[0]!.tasks[0]!.territory = ['src/billing'];
      const directive = applied(input);
      input.pacts = directive.pacts;
      input.dependencies = directive.dependencies;
      delete input.plan.peerRelations;
      return input;
    }

    it.each(['waiting', 'satisfied', 'upstream_failed'] as const)(
      'reuses native task coverage with a %s dependency after the acceptance timeout',
      (state) => {
        const input = coordinated();
        input.dependencies[0]!.state = state;
        input.pacts[0]!.expiresAt = '2026-12-19T12:00:00.000Z';
        input.pacts[0]!.arbiterMode = 'team_lead';
        const original = structuredClone(input);

        expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
        expect(input).toStrictEqual(original);
      },
    );

    it('does not confuse a proposal key with the accepted native task ID', () => {
      const input = coordinated();
      input.blackboard.entries[1]!.tasks[0]!.taskId = 'billing';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it.each(['tenantId', 'scopeId', 'proposerRunId', 'targetRunId'] as const)(
      'does not reuse a pact with a different %s',
      (field) => {
        const input = coordinated();
        input.pacts[0]![field] = 'other';
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each(['proposed', 'countered', 'rejected', 'escalated', 'superseded'] as const)(
      'does not reuse a %s pact',
      (state) => {
        const input = coordinated();
        input.pacts[0]!.state = state;
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each([
      'missing',
      'cancelled',
      'tenantId',
      'scopeId',
      'dependentRunId',
      'dependentTaskId',
      'upstreamRunId',
      'upstreamTaskId',
      'gitMode',
    ] as const)('requires the accepted dependency tuple (%s)', (invalid) => {
      const input = coordinated();
      if (invalid === 'missing') input.dependencies = [];
      else if (invalid === 'cancelled') input.dependencies[0]!.state = 'cancelled';
      else if (invalid === 'gitMode') input.dependencies[0]!.gitMode = 'wait_only';
      else input.dependencies[0]![invalid] = 'other';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it('preserves whole-run sequence scope and fixed deduplication task IDs', () => {
      const input = coordinated(true);
      input.plan.tasks.push({ ...task('new'), territory: ['src/billing'] });
      input.blackboard.entries[1]!.tasks.push(run('run-b', createdAt, ['new']).tasks[0]!);
      if (kind === 'sequence') expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
      else
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
    });

    it('does not reuse a pact when only some accepted dependency rows are present', () => {
      const input = coordinated(false, ['billing', 'docs']);
      input.dependencies = input.dependencies.slice(0, 1);
      expect(input.dependencies[0]!.dependentTaskId).toBe('persisted-run-b-billing');
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it('returns no records when the exact accepted relation is resubmitted', () => {
      const input = coordinated();
      input.plan.peerRelations = [
        {
          kind,
          targetRunId: 'run-a',
          taskKeys: ['billing'],
          upstreamTaskId: 'persisted-run-a-schema',
        },
      ];
      input.now = '2026-12-20T12:10:00.000Z';
      expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
    });

    it('does not treat a changed reason as exact reuse', () => {
      const input = coordinated();
      input.plan.peerRelations = [
        {
          kind,
          targetRunId: 'run-a',
          taskKeys: ['billing'],
          upstreamTaskId: 'persisted-run-a-schema',
          reason: 'A different coordination decision',
        },
      ];
      const directive = applied(input);
      expect(directive.pacts[0]!.pactId).not.toBe(input.pacts[0]!.pactId);
      expect(dependencyTerms(directive.pacts[0]!)).toEqual(dependencyTerms(input.pacts[0]!));
      expect(directive.dependencies).toEqual([]);
    });

    it.each(['waiting', 'satisfied', 'upstream_failed'] as const)(
      'emits only new dependencies when expanding a selection with a %s dependency',
      (state) => {
        const input = coordinated();
        input.dependencies = [
          {
            ...input.dependencies[0]!,
            depId: 'persisted-dependency',
            state,
            ...(state === 'satisfied'
              ? { satisfiedBranch: 'peer-delivery', satisfiedSha: 'a'.repeat(40) }
              : {}),
          },
        ];
        input.plan.tasks.push(task('new'));
        input.blackboard.entries[1]!.tasks.push(run('run-b', createdAt, ['new']).tasks[0]!);
        input.plan.peerRelations = [
          {
            kind,
            targetRunId: 'run-a',
            taskKeys: ['billing', 'new'],
            upstreamTaskId: 'persisted-run-a-schema',
          },
        ];
        input.now = '2026-12-20T12:10:00.000Z';
        const original = structuredClone(input);

        const directive = applied(input);

        expect(directive.pacts).toHaveLength(1);
        expect(directive.pacts[0]!.pactId).not.toBe(input.pacts[0]!.pactId);
        expect(dependencyTerms(directive.pacts[0]!)).toEqual([
          dependencyTerms(input.pacts[0]!)[0],
          expect.objectContaining({ dependentTaskId: 'persisted-run-b-new' }),
        ]);
        expect(directive.dependencies).toEqual([
          expect.objectContaining({ dependentTaskId: 'persisted-run-b-new', state: 'waiting' }),
        ]);
        expect(input).toStrictEqual(original);
      },
    );

    it.each([
      'tenantId',
      'scopeId',
      'dependentRunId',
      'dependentTaskId',
      'upstreamRunId',
      'upstreamTaskId',
      'gitMode',
      'cancelled',
    ] as const)('does not reuse a mismatching dependency for changed terms (%s)', (field) => {
      const input = coordinated();
      if (field === 'cancelled') input.dependencies[0]!.state = 'cancelled';
      else if (field === 'gitMode') input.dependencies[0]!.gitMode = 'wait_only';
      else input.dependencies[0]![field] = 'other';
      input.plan.peerRelations = [
        {
          kind,
          targetRunId: 'run-a',
          taskKeys: ['billing'],
          upstreamTaskId: 'persisted-run-a-schema',
          reason: 'A different coordination decision',
        },
      ];
      expect(applied(input).dependencies).toEqual([
        expect.objectContaining({ dependentTaskId: 'persisted-run-b-billing', state: 'waiting' }),
      ]);
    });

    if (kind === 'deduplicate')
      it('does not reuse a whole-run deduplication pact whose task selection expands', () => {
        const input = coordinated(true);
        input.plan.tasks.push(task('new'));
        input.blackboard.entries[1]!.tasks.push(run('run-b', createdAt, ['new']).tasks[0]!);
        input.plan.peerRelations = [
          { kind, targetRunId: 'run-a', upstreamTaskId: 'persisted-run-a-schema' },
        ];
        const directive = applied(input);
        expect(directive.pacts[0]!.pactId).not.toBe(input.pacts[0]!.pactId);
        expect(directive.pacts[0]!.terms).toMatchObject({
          taskIds: ['persisted-run-b-billing', 'persisted-run-b-docs', 'persisted-run-b-new'],
        });
        expect(dependencyTerms(directive.pacts[0]!)).toEqual(dependencyTerms(input.pacts[0]!));
        expect(directive.dependencies).toEqual([]);
      });
  });

  describe('incoming accepted sequencing', () => {
    function incoming(options: { upstreamTaskId?: string; taskKeys?: string[] } = {}) {
      const input = context([{ kind: 'sequence', targetRunId: 'run-a', ...options }]);
      const directive = applied(input);
      input.pacts = directive.pacts;
      input.dependencies = directive.dependencies;
      input.runId = 'run-a';
      input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
      input.plan = {
        tasks: [
          { ...task('schema'), territory: ['src/billing'] },
          { ...task('prerequisite'), territory: ['src/prerequisite'] },
        ],
      };
      input.blackboard.entries[1]!.territory = ['src/billing'];
      for (const peerTask of input.blackboard.entries[1]!.tasks)
        peerTask.territory = ['src/billing'];
      input.pacts[0]!.expiresAt = '2026-12-19T12:00:00.000Z';
      return input;
    }

    it.each(['waiting', 'satisfied', 'upstream_failed'] as const)(
      'allows an older run amendment covered by an incoming whole-run %s sequence',
      (state) => {
        const input = incoming();
        input.dependencies[0]!.state = state;
        const original = structuredClone(input);

        expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
        expect(input).toStrictEqual(original);
      },
    );

    it('matches task-scoped upstream coverage by native ID and leaves new overlap unresolved', () => {
      const input = incoming({ upstreamTaskId: 'persisted-run-a-schema' });
      expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

      input.plan.tasks[1]!.territory = ['src/billing/new'];
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
      input.plan.tasks.pop();
      input.blackboard.entries[0]!.tasks[0]!.taskId = 'schema';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it.each(['territory', 'contracts'] as const)(
      'requires every overlapping peer %s declaration to be covered by the incoming wait',
      (field) => {
        const input = incoming({ taskKeys: ['billing'] });
        const declaration = field === 'territory' ? 'src/billing' : 'BillingLedger';
        input.plan.tasks[0]![field] = [declaration];
        const peer = input.blackboard.entries[1]!;
        peer.territory = [];
        for (const peerTask of peer.tasks) peerTask.territory = [];
        peer.tasks[0]![field] = [declaration];
        expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

        peer.tasks[1]![field] = [declaration];
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
        peer.tasks[1]![field] = [];
        peer[field] = [declaration];
        // The snapshot includes inherited declarations on each task.
        peer.tasks.push({
          ...run('run-b', createdAt, ['inheriting']).tasks[0]!,
          [field]: [...peer[field]],
        });
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each(['tenantId', 'scopeId', 'proposerRunId', 'targetRunId'] as const)(
      'does not reuse incoming pacts with mismatching %s',
      (field) => {
        const input = incoming();
        input.pacts[0]![field] = 'other';
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each(['proposed', 'countered', 'rejected', 'escalated', 'superseded'] as const)(
      'does not reuse %s incoming pacts',
      (state) => {
        const input = incoming();
        input.pacts[0]!.state = state;
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each([
      'missing',
      'cancelled',
      'tenantId',
      'scopeId',
      'dependentRunId',
      'dependentTaskId',
      'upstreamRunId',
      'upstreamTaskId',
      'gitMode',
    ] as const)('requires the scoped incoming dependency tuple (%s)', (invalid) => {
      const input = incoming();
      if (invalid === 'missing') input.dependencies = [];
      else if (invalid === 'cancelled') input.dependencies[0]!.state = 'cancelled';
      else if (invalid === 'gitMode') input.dependencies[0]!.gitMode = 'wait_only';
      else input.dependencies[0]![invalid] = 'other';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });
  });

  describe('incoming accepted deduplication', () => {
    function incoming(options: { upstreamTaskId?: string; taskKeys?: string[] } = {}) {
      const input = context([{ kind: 'deduplicate', targetRunId: 'run-a', ...options }]);
      const directive = applied(input);
      input.pacts = directive.pacts;
      input.dependencies = directive.dependencies;
      input.runId = 'run-a';
      input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
      input.plan = {
        tasks: [
          { ...task('schema'), territory: ['src/billing'] },
          { ...task('prerequisite'), territory: ['src/prerequisite'] },
        ],
      };
      input.blackboard.entries[0]!.tasks.push(run('run-a', createdAt, ['prerequisite']).tasks[0]!);
      input.blackboard.entries[1]!.tasks[0]!.territory = ['src/billing'];
      input.pacts[0]!.expiresAt = '2026-12-19T12:00:00.000Z';
      return input;
    }

    describe.each(['whole run', 'selected tasks'] as const)(
      '%s inherited coverage',
      (selection) => {
        it.each(['territory', 'contracts'] as const)(
          'preserves initial acceptance when the older run amends inherited %s',
          (field) => {
            const declaration = field === 'territory' ? 'src/billing' : 'BillingLedger';
            const input = context([
              {
                kind: 'deduplicate',
                targetRunId: 'run-a',
                ...(selection === 'selected tasks' ? { taskKeys: ['billing', 'docs'] } : {}),
              },
            ]);
            input.plan[field] = [declaration];
            input.blackboard.entries[0]!.tasks[0]![field] = [declaration];
            const directive = applied(input);
            input.pacts = directive.pacts;
            input.dependencies = directive.dependencies;
            const peer = input.blackboard.entries[1]!;
            peer[field] = [declaration];
            // Arbitration receives effective task declarations, including run inheritance.
            for (const peerTask of peer.tasks) peerTask[field] = [declaration];
            input.runId = 'run-a';
            input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
            input.plan = {
              tasks: [
                { ...task('schema'), [field]: [declaration] },
                { ...task('prerequisite'), territory: ['src/prerequisite'], contracts: [] },
              ],
            };

            expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

            peer.tasks.push({
              ...run('run-b', createdAt, ['uncovered']).tasks[0]!,
              [field]: [declaration],
            });
            expect(() => arbiter.evaluatePlan(input)).toThrowError(
              expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
            );
          },
        );
      },
    );

    it.each(['territory', 'contracts'] as const)(
      'preserves initial selected-task acceptance with explicit %s refining the run summary',
      (field) => {
        const declaration = field === 'territory' ? 'src/billing' : 'BillingLedger';
        const input = context([
          { kind: 'deduplicate', targetRunId: 'run-a', taskKeys: ['billing'] },
        ]);
        input.plan.territory = ['src/billing', 'docs'];
        input.plan.contracts = ['BillingLedger'];
        input.plan.tasks[0]!.territory = ['src/billing'];
        input.plan.tasks[0]!.contracts = ['BillingLedger'];
        input.plan.tasks[1]!.territory = ['docs'];
        input.plan.tasks[1]!.contracts = [];
        input.blackboard.entries[0]!.tasks[0]![field] = [declaration];
        const directive = applied(input);
        input.pacts = directive.pacts;
        input.dependencies = directive.dependencies;
        const peer = input.blackboard.entries[1]!;
        peer.territory = [...input.plan.territory];
        peer.contracts = [...input.plan.contracts];
        for (const peerTask of peer.tasks) {
          const definition = input.plan.tasks.find((planned) => planned.key === peerTask.key)!;
          peerTask.territory = [...definition.territory!];
          peerTask.contracts = [...definition.contracts!];
        }
        input.runId = 'run-a';
        input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
        input.plan = {
          tasks: [
            { ...task('schema'), [field]: [declaration] },
            { ...task('prerequisite'), territory: ['src/prerequisite'], contracts: [] },
          ],
        };

        expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

        peer.tasks[1]![field] = [declaration];
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each(['territory', 'contracts'] as const)(
      'does not resolve a peer run %s declaration without peer tasks',
      (field) => {
        const input = incoming();
        const declaration = field === 'territory' ? 'src/billing' : 'BillingLedger';
        input.plan.tasks[0]![field] = [declaration];
        const peer = input.blackboard.entries[1]!;
        peer[field] = [declaration];
        peer.tasks = [];

        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    describe.each(['whole run', 'selected task'] as const)('%s dependency', (selection) => {
      const taskKeys = selection === 'selected task' ? ['billing'] : undefined;

      it.each(['waiting', 'satisfied', 'upstream_failed'] as const)(
        'allows the older run amendment with accepted native task IDs and a %s dependency',
        (state) => {
          const input = incoming({ taskKeys });
          input.dependencies[0]!.state = state;
          const original = structuredClone(input);

          expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
          expect(input).toStrictEqual(original);
        },
      );

      it.each(['territory', 'contracts'] as const)(
        'does not cover new peer tasks with explicit or inherited overlapping %s',
        (field) => {
          const input = incoming({ taskKeys });
          const declaration = field === 'territory' ? 'src/billing' : 'BillingLedger';
          input.plan.tasks[0]![field] = [declaration];
          const peer = input.blackboard.entries[1]!;
          peer.tasks[0]![field] = [declaration];
          expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

          peer.tasks.push({
            ...run('run-b', createdAt, ['new']).tasks[0]!,
            [field]: [declaration],
          });
          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
          peer.tasks.pop();
          peer[field] = [declaration];
          peer.tasks.push({
            ...run('run-b', createdAt, ['inheriting']).tasks[0]!,
            [field]: [...peer[field]],
          });
          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );
    });

    it('matches upstream native IDs without covering unrelated upstream tasks', () => {
      const input = incoming({ upstreamTaskId: 'persisted-run-a-schema' });
      expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });

      input.plan.tasks[1]!.territory = ['src/billing/new'];
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
      input.plan.tasks.pop();
      input.blackboard.entries[0]!.tasks[0]!.taskId = 'schema';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it('does not confuse an accepted peer task ID with its proposal key', () => {
      const input = incoming();
      input.blackboard.entries[1]!.tasks[0]!.taskId = 'billing';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it('requires dependency coverage even when the peer task ID appears in accepted terms', () => {
      const input = incoming({ taskKeys: ['billing'] });
      const pact = input.pacts[0]!;
      if (pact.kind !== 'deduplicate') throw new Error('Expected deduplication pact');
      pact.terms.taskIds.push('persisted-run-b-docs');
      input.blackboard.entries[1]!.tasks[1]!.territory = ['src/billing'];
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });

    it.each(['tenantId', 'scopeId', 'proposerRunId', 'targetRunId'] as const)(
      'does not reuse incoming deduplication with mismatching %s',
      (field) => {
        const input = incoming();
        input.pacts[0]![field] = 'other';
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each(['proposed', 'countered', 'rejected', 'escalated', 'superseded'] as const)(
      'does not reuse %s incoming deduplication',
      (state) => {
        const input = incoming();
        input.pacts[0]!.state = state;
        expect(() => arbiter.evaluatePlan(input)).toThrowError(
          expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
        );
      },
    );

    it.each([
      'missing',
      'cancelled',
      'tenantId',
      'scopeId',
      'dependentRunId',
      'dependentTaskId',
      'upstreamRunId',
      'upstreamTaskId',
      'gitMode',
    ] as const)('requires the scoped incoming deduplication dependency tuple (%s)', (invalid) => {
      const input = incoming();
      if (invalid === 'missing') input.dependencies = [];
      else if (invalid === 'cancelled') input.dependencies[0]!.state = 'cancelled';
      else if (invalid === 'gitMode') input.dependencies[0]!.gitMode = 'wait_only';
      else input.dependencies[0]![invalid] = 'other';
      expect(() => arbiter.evaluatePlan(input)).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
      );
    });
  });

  describe.each(['sequence', 'deduplicate'] as const)(
    'incoming %s acceptance across unrelated upstream amendments',
    (kind) => {
      function incoming(field: 'territory' | 'contracts' = 'territory') {
        const declaration = field === 'territory' ? 'src/shared' : 'SharedApi';
        const additional = field === 'territory' ? 'src/other' : 'OtherApi';
        const input = context([
          {
            kind,
            targetRunId: 'run-a',
            taskKeys: ['billing'],
            upstreamTaskId: 'persisted-run-a-schema',
          },
        ]);
        const upstream = input.blackboard.entries[0]!;
        upstream.tasks.push(run('run-a', upstream.createdAt, ['other']).tasks[0]!);
        for (const upstreamTask of upstream.tasks) upstreamTask[field] = [declaration];
        input.plan.tasks[0]![field] = [declaration, additional];
        const accepted = applied(input);
        input.pacts = accepted.pacts;
        input.dependencies = accepted.dependencies;
        input.blackboard.entries[1]!.tasks[0]![field] = [declaration, additional];
        input.previousTasks = structuredClone(upstream.tasks);
        input.runId = upstream.runId;
        input.runCreatedAt = upstream.createdAt;
        input.plan = {
          tasks: [
            { ...task('schema'), [field]: [declaration] },
            { ...task('other'), [field]: [declaration], dependsOn: ['prerequisite'] },
            { ...task('prerequisite'), territory: ['src/prerequisite'], contracts: [] },
          ],
        };
        upstream.tasks.push(run('run-a', upstream.createdAt, ['prerequisite']).tasks[0]!);
        return input;
      }

      it.each(['territory', 'contracts'] as const)(
        'preserves initially accepted %s on a different upstream task without rewriting input',
        (field) => {
          const input = incoming(field);
          const original = structuredClone(input);

          expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
          expect(input).toStrictEqual(original);
        },
      );

      it.each([['src/shared/feature'], ['src//./shared/'], ['src/shared', 'docs/unrelated']])(
        'allows contained territory overlap after amendment: %j',
        (...territory) => {
          const input = incoming();
          input.plan.tasks[1]!.territory = territory;

          expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
        },
      );

      it.each(['territory', 'contracts'] as const)(
        'does not grandfather expanded %s overlap on the same persisted task',
        (field) => {
          const input = incoming(field);
          input.plan.tasks[1]![field] = field === 'territory' ? ['src'] : ['SharedApi', 'OtherApi'];

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );

      it.each(['territory', 'contracts'] as const)(
        'does not grandfather new %s overlap on an existing or new upstream task',
        (field) => {
          const input = incoming(field);
          input.previousTasks![1]![field] = [];

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );

          input.plan.tasks[1]![field] = [];
          input.plan.tasks[2]![field] = [field === 'territory' ? 'src/shared' : 'SharedApi'];
          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );

      it.each(['territory', 'contracts'] as const)(
        'requires accepted dependency coverage for every overlapping peer %s subject',
        (field) => {
          const input = incoming(field);
          input.blackboard.entries[1]!.tasks[1]![field] = [
            field === 'territory' ? 'src/shared' : 'SharedApi',
          ];

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );

      it.each(['missing snapshot', 'task ID', 'task key', 'missing upstream task'] as const)(
        'requires persisted native task identity for unchanged overlap: %s',
        (invalid) => {
          const input = incoming();
          if (invalid === 'missing snapshot') delete input.previousTasks;
          else if (invalid === 'task ID') input.previousTasks![1]!.taskId = 'other';
          else if (invalid === 'task key') input.previousTasks![1]!.key = 'renamed';
          else {
            input.blackboard.entries[0]!.tasks.shift();
            input.plan.tasks.shift();
          }

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );

      it.each([
        'missing',
        'cancelled',
        'tenantId',
        'scopeId',
        'dependentTaskId',
        'upstreamTaskId',
        'gitMode',
      ] as const)(
        'requires the accepted scoped dependency tuple for unchanged overlap: %s',
        (invalid) => {
          const input = incoming();
          if (invalid === 'missing') input.dependencies = [];
          else if (invalid === 'cancelled') input.dependencies[0]!.state = 'cancelled';
          else if (invalid === 'gitMode') input.dependencies[0]!.gitMode = 'wait_only';
          else input.dependencies[0]![invalid] = 'other';

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );

      it.each(['upstreamTaskId', 'dependentTaskId'] as const)(
        'rejects stale %s even when the accepted pact and dependency agree',
        (field) => {
          const input = incoming();
          dependencyTerms(input.pacts[0]!)[0]![field] = 'stale-task-id';
          input.dependencies[0]![field] = 'stale-task-id';

          expect(() => arbiter.evaluatePlan(input)).toThrowError(
            expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
          );
        },
      );
    },
  );

  it('leaves event negotiation explicitly unsupported', () => {
    expect(() =>
      arbiter.evaluateEvent({ ...context(), event: { kind: 'pact_timeout', pactId: 'pact' } }),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
  });
});
