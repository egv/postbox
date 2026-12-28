import { describe, expect, it } from 'vitest';
import type {
  BlackboardRunEntry,
  CrossCrewArbiter,
  CrossCrewEvent,
  CrossCrewEventContext,
  CrossCrewEscalationTerms,
  CrossCrewPactDetails,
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

  it.each([false, true])(
    'reinstates cancelled dependency terms during amendment with bilateral negotiation %s',
    (bilateralNegotiation) => {
      const policy = new HybridPeerArbiter({ bilateralNegotiation });
      const input = context([
        {
          kind: 'sequence',
          targetRunId: 'run-a',
          taskKeys: ['billing'],
          gitMode: 'rebase_onto_peer',
          reason: 'Initial sequencing',
        },
      ]);
      const evaluate = () => {
        const result = policy.evaluatePlan(input);
        if (result.kind !== 'apply_pact') throw new Error('Expected unilateral sequence');
        return result;
      };
      const initial = evaluate();
      input.pacts = initial.pacts.map((pact) => ({ ...pact, state: 'superseded' }));
      input.dependencies = initial.dependencies.map((dependency) => ({
        ...dependency,
        state: 'cancelled',
      }));
      input.plan.peerRelations![0]!.reason = 'Reinstate sequencing after impasse';
      input.now = '2026-12-20T12:01:00.000Z';
      const history = structuredClone(input.dependencies);
      const renewed = evaluate();
      expect(renewed.dependencies).toHaveLength(1);
      expect(renewed.dependencies[0]).toMatchObject({
        dependentRunId: 'run-b',
        dependentTaskId: 'persisted-run-b-billing',
        upstreamRunId: 'run-a',
        gitMode: 'rebase_onto_peer',
        state: 'waiting',
      });
      expect(renewed.dependencies[0]!.depId).not.toBe(initial.dependencies[0]!.depId);
      expect(evaluate()).toEqual(renewed);
      expect(input.dependencies).toEqual(history);
      // Foreign history must not change this scope's deterministic identity.
      input.dependencies = [
        ...input.dependencies,
        { ...history[0]!, depId: 'foreign-tenant', tenantId: 'other' },
        { ...history[0]!, depId: 'foreign-scope', scopeId: 'other' },
      ];
      expect(evaluate()).toEqual(renewed);
      input.dependencies = [
        ...input.dependencies,
        { ...renewed.dependencies[0]!, state: 'cancelled' },
      ];
      input.pacts = [...input.pacts, { ...renewed.pacts[0]!, state: 'superseded' }];
      input.plan.peerRelations![0]!.reason = 'Reinstate sequencing again';
      const repeated = evaluate();
      expect(repeated.dependencies[0]!.depId).not.toBe(initial.dependencies[0]!.depId);
      expect(repeated.dependencies[0]!.depId).not.toBe(renewed.dependencies[0]!.depId);
      expect(evaluate()).toEqual(repeated);
    },
  );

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

describe('059 HybridPeerArbiter bilateral negotiation policy', () => {
  const bilateral = new HybridPeerArbiter({ bilateralNegotiation: true });
  const deadline = '2026-12-20T12:01:30.000Z';
  const counterProposal: CrossCrewPactDetails = {
    kind: 'shared_contract',
    terms: { reason: 'Agree on the common API', contracts: ['BillingLedger'] },
  };
  const escalation: CrossCrewEscalationTerms = {
    reason: 'The plans require incompatible schema ownership',
    reasonCategory: 'architecture_or_schema_boundary',
    question: 'Which run owns the billing schema?',
    impactedBoundary: 'BillingLedger public schema',
  };

  function overlapping(kind?: 'partition' | 'shared_contract') {
    const input = context(
      kind === undefined
        ? undefined
        : [
            {
              kind,
              targetRunId: 'run-a',
              territory: ['src/billing'],
              contracts: ['BillingLedger'],
            },
          ],
    );
    input.plan.tasks[0]!.territory = ['src/billing'];
    input.plan.tasks[0]!.contracts = ['BillingLedger'];
    input.plan.tasks[1]!.territory = ['docs'];
    input.plan.tasks[1]!.contracts = [];
    input.blackboard.entries[0]!.tasks[0]!.territory = ['src/billing'];
    input.blackboard.entries[0]!.tasks[0]!.contracts = ['BillingLedger'];
    input.blackboard.entries[0]!.tasks.push({
      ...run('run-a', '2026-12-20T10:00:00.000Z', ['unrelated']).tasks[0]!,
      territory: ['src/unrelated'],
    });
    for (const local of input.blackboard.entries[1]!.tasks) {
      const planned = input.plan.tasks.find(({ key }) => key === local.key)!;
      local.territory = [...planned.territory!];
      local.contracts = [...planned.contracts!];
    }
    return input;
  }

  function proposed(input = overlapping()) {
    const result = bilateral.evaluatePlan(input);
    expect(result.kind).toBe('negotiate_pact');
    if (result.kind !== 'negotiate_pact') throw new Error('Expected proposed negotiation');
    return result;
  }

  function response(
    input: CrossCrewPlanContext,
    pact: CrossCrewPact,
    action: 'accept' | 'counter' | 'reject' | 'escalate',
    time = '2026-12-20T12:00:20.000Z',
  ): CrossCrewEventContext {
    const event: CrossCrewEvent = {
      kind: 'pact_response',
      pactId: pact.pactId,
      expectedState: pact.state,
      expectedRound: pact.round,
      action,
      ...(action === 'counter' ? { proposal: structuredClone(counterProposal) } : {}),
      ...(action === 'escalate' ? { escalation: structuredClone(escalation) } : {}),
    } as CrossCrewEvent;
    return {
      ...input,
      now: time,
      runId: pact.round === 1 ? pact.targetRunId : pact.proposerRunId,
      pacts: [pact],
      event,
    };
  }

  function eventApplied(input: CrossCrewEventContext) {
    const result = bilateral.evaluateEvent(input);
    expect(result.kind).toBe('apply_pact');
    if (result.kind !== 'apply_pact') throw new Error('Expected pact transition');
    return result;
  }

  function countered(input = overlapping('partition')) {
    const pact = proposed(input).pacts[0]!;
    const result = bilateral.evaluateEvent(response(input, pact, 'counter'));
    expect(result.kind).toBe('negotiate_pact');
    if (result.kind !== 'negotiate_pact') throw new Error('Expected round two negotiation');
    return result;
  }

  function timeout(input: CrossCrewPlanContext, pact: CrossCrewPact, time = deadline) {
    return {
      ...input,
      now: time,
      pacts: [pact],
      event: { kind: 'pact_timeout', pactId: pact.pactId } as const,
    };
  }

  it.each(['partition', 'shared_contract', undefined] as const)(
    'proposes round one for %s and holds only the overlapping native task ID',
    (kind) => {
      const input = overlapping(kind);
      const original = structuredClone(input);
      const result = proposed(input);
      expect(result.recipientRole).toBe('planner');
      expect(result.blockedTaskIds).toEqual(['persisted-run-b-billing']);
      expect(result.dependencies).toEqual([]);
      expect(result.pacts).toHaveLength(1);
      expect(result.pacts[0]).toMatchObject({
        kind: kind ?? 'sequence',
        proposerRunId: 'run-b',
        targetRunId: 'run-a',
        state: 'proposed',
        round: 1,
        expiresAt: deadline,
        createdAt: now,
        updatedAt: now,
      });
      expect(input).toStrictEqual(original);
    },
  );

  it('stores both participants and their exact overlap scopes inside terms JSON', () => {
    const pact = proposed().pacts[0]!;
    const terms = JSON.parse(JSON.stringify(pact.terms));
    expect(terms.participants).toEqual([
      {
        runId: 'run-a',
        createdAt: '2026-12-20T10:00:00.000Z',
        tasks: [
          {
            taskId: 'persisted-run-a-schema',
            territory: ['src/billing'],
            contracts: ['BillingLedger'],
          },
        ],
      },
      {
        runId: 'run-b',
        createdAt,
        tasks: [
          {
            taskId: 'persisted-run-b-billing',
            territory: ['src/billing'],
            contracts: ['BillingLedger'],
          },
        ],
      },
    ]);
    expect(terms).toStrictEqual(pact.terms);
  });

  it('deduplicates identical task and run declarations without changing ordering', () => {
    const input = overlapping('shared_contract');
    const first = proposed(input);
    input.plan.tasks[0]!.peerRelations = structuredClone(input.plan.peerRelations);
    input.blackboard.entries.reverse();
    expect(proposed(input)).toStrictEqual(first);
  });

  it('keeps accepted unilateral records alongside the pending bilateral proposal', () => {
    const input = overlapping('partition');
    input.plan.peerRelations!.push({ kind: 'sequence', targetRunId: 'run-a', taskKeys: ['docs'] });
    const result = proposed(input);
    expect(result.pacts.map(({ state }) => state).sort()).toEqual(['accepted', 'proposed']);
    expect(result.dependencies).toEqual([
      expect.objectContaining({ dependentTaskId: 'persisted-run-b-docs', upstreamRunId: 'run-a' }),
    ]);
    expect(result.blockedTaskIds).toEqual(['persisted-run-b-billing']);
  });

  it('preserves the complete unilateral directive when bilateral negotiation is enabled', () => {
    const input = context([
      { kind: 'sequence', targetRunId: 'run-a', taskKeys: ['billing', 'docs'] },
      { kind: 'deduplicate', targetRunId: 'run-a', taskKeys: ['billing'] },
    ]);
    expect(bilateral.evaluatePlan(input)).toStrictEqual(arbiter.evaluatePlan(input));
  });

  it.each(['partition', 'shared_contract', undefined] as const)(
    'accepts round-one %s terms without inventing different terms',
    (kind) => {
      const input = overlapping(kind);
      const pact = proposed(input).pacts[0]!;
      const event = response(input, pact, 'accept');
      const original = structuredClone(event);
      const result = eventApplied(event);
      expect(result.pacts).toEqual([
        expect.objectContaining({
          pactId: pact.pactId,
          kind: pact.kind,
          terms: pact.terms,
          state: 'accepted',
          round: 1,
          expiresAt: deadline,
          createdAt: now,
          updatedAt: event.now,
        }),
      ]);
      expect(result.dependencies).toHaveLength(kind === undefined ? 1 : 0);
      expect(event).toStrictEqual(original);
    },
  );

  it('permits one counter and preserves the original deadline and participant scopes', () => {
    const input = overlapping('partition');
    const first = proposed(input).pacts[0]!;
    const result = countered(input);
    expect(result.recipientRole).toBe('planner');
    expect(result.blockedTaskIds).toEqual(['persisted-run-a-schema']);
    expect(result.dependencies).toEqual([]);
    expect(result.pacts[0]).toMatchObject({
      pactId: first.pactId,
      kind: 'shared_contract',
      state: 'countered',
      round: 2,
      expiresAt: deadline,
      createdAt: now,
      terms: { ...counterProposal.terms, participants: first.terms.participants },
    });
  });

  it('accepts a round-two counter without extending its deadline', () => {
    const input = overlapping('partition');
    const pact = countered(input).pacts[0]!;
    const result = eventApplied(response(input, pact, 'accept', '2026-12-20T12:01:29.999Z'));
    expect(result.pacts[0]).toMatchObject({
      state: 'accepted',
      round: 2,
      expiresAt: deadline,
      terms: pact.terms,
    });
    expect(result.dependencies).toEqual([]);
  });

  it('records a round-one rejection and falls back when its unchanged deadline expires', () => {
    const input = overlapping('partition');
    const pact = proposed(input).pacts[0]!;
    const result = eventApplied(response(input, pact, 'reject'));
    expect(result.pacts[0]).toMatchObject({ state: 'rejected', round: 1, expiresAt: deadline });
    expect(result.dependencies).toEqual([]);
    const fallback = eventApplied(timeout(input, result.pacts[0]!));
    expect(fallback.pacts[0]).toMatchObject({ kind: 'sequence', state: 'accepted' });
    expect(fallback.dependencies[0]).toMatchObject({ dependentTaskId: 'persisted-run-b-billing' });
  });

  it.each(['counter', 'reject'] as const)(
    'resolves a round-two %s as canonical sequencing',
    (action) => {
      const input = overlapping('partition');
      const pact = countered(input).pacts[0]!;
      const result = eventApplied(response(input, pact, action));
      expect(result.pacts[0]).toMatchObject({
        kind: 'sequence',
        state: 'accepted',
        round: 2,
        expiresAt: deadline,
      });
      expect(result.dependencies).toEqual([
        expect.objectContaining({
          dependentRunId: 'run-b',
          dependentTaskId: 'persisted-run-b-billing',
          upstreamRunId: 'run-a',
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
    },
  );

  it.each(['2026-12-20T12:01:30.000Z', '2026-12-20T12:01:30.001Z'])(
    'expires at the inclusive boundary %s',
    (time) => {
      const input = overlapping('partition');
      const pact = proposed(input).pacts[0]!;
      const result = eventApplied(timeout(input, pact, time));
      expect(result.pacts[0]).toMatchObject({ kind: 'sequence', state: 'accepted' });
      expect(result.dependencies).toHaveLength(1);
      expect(result.dependencies[0]).toMatchObject({
        dependentTaskId: 'persisted-run-b-billing',
        gitMode: 'rebase_onto_peer',
      });
    },
  );

  it('does not expire one millisecond before the deadline', () => {
    const input = overlapping();
    const pact = proposed(input).pacts[0]!;
    expect(bilateral.evaluateEvent(timeout(input, pact, '2026-12-20T12:01:29.999Z'))).toEqual({
      kind: 'allow',
    });
  });

  it.each(['accept', 'counter', 'reject', 'escalate'] as const)(
    'applies expiry before a late %s response',
    (action) => {
      const input = overlapping('partition');
      const pact = proposed(input).pacts[0]!;
      const result = eventApplied(response(input, pact, action, deadline));
      expect(result.pacts[0]).toMatchObject({ kind: 'sequence', state: 'accepted' });
      expect(result.dependencies[0]).toMatchObject({
        dependentRunId: 'run-b',
        upstreamRunId: 'run-a',
      });
    },
  );

  it.each([
    ['2026-12-20T10:00:00.000Z', createdAt, 'run-b', 'persisted-run-b-billing'],
    [createdAt, createdAt, 'run-b', 'persisted-run-b-billing'],
    ['2026-12-20T12:00:00.000+01:00', createdAt, 'run-b', 'persisted-run-b-billing'],
    ['2026-12-20T10:00:00.000Z', '2026-12-20T09:00:00.000Z', 'run-a', 'persisted-run-a-schema'],
  ])(
    'orders peer %s and proposer %s canonically on timeout',
    (peerCreated, localCreated, dependentRunId, dependentTaskId) => {
      const input = overlapping('partition');
      input.runCreatedAt = localCreated;
      input.blackboard.entries[0]!.createdAt = peerCreated;
      input.blackboard.entries[1]!.createdAt = localCreated;
      const pact = proposed(input).pacts[0]!;
      const persisted: CrossCrewPact = JSON.parse(JSON.stringify(pact));
      const event = timeout(input, persisted);
      event.blackboard = { ...input.blackboard, entries: [] };
      const result = eventApplied(event);
      expect(result.dependencies).toEqual([
        expect.objectContaining({
          dependentRunId,
          dependentTaskId,
          upstreamRunId: dependentRunId === 'run-a' ? 'run-b' : 'run-a',
          gitMode: 'rebase_onto_peer',
        }),
      ]);
      expect(dependencyTerms(result.pacts[0]!)).toEqual([
        expect.objectContaining({ dependentRunId, dependentTaskId }),
      ]);
    },
  );

  it('proposes canonical sequence terms even when the older run initiates negotiation', () => {
    const input = overlapping();
    input.runCreatedAt = '2026-12-20T09:00:00.000Z';
    input.blackboard.entries[1]!.createdAt = input.runCreatedAt;
    const pact = proposed(input).pacts[0]!;
    expect(pact.proposerRunId).toBe('run-b');
    expect(dependencyTerms(pact)).toEqual([
      expect.objectContaining({
        dependentRunId: 'run-a',
        dependentTaskId: 'persisted-run-a-schema',
        upstreamRunId: 'run-b',
      }),
    ]);
    expect(eventApplied(response(input, pact, 'accept')).dependencies[0]).toMatchObject({
      dependentRunId: 'run-a',
      upstreamRunId: 'run-b',
    });
  });

  it.each([1, 2] as const)('escalates a validated Class C decision in round %s', (round) => {
    const input = overlapping('partition');
    const pact = (round === 1 ? proposed(input) : countered(input)).pacts[0]!;
    const result = eventApplied(response(input, pact, 'escalate'));
    expect(result.pacts[0]).toMatchObject({
      kind: 'escalate',
      state: 'escalated',
      round,
      expiresAt: deadline,
      terms: { ...escalation, participants: pact.terms.participants },
    });
    expect(result.dependencies).toEqual([]);
  });

  it.each(['reason', 'question', 'impactedBoundary', 'reasonCategory'] as const)(
    'rejects invalid Class C escalation %s',
    (field) => {
      const input = overlapping();
      const pact = proposed(input).pacts[0]!;
      const event = response(input, pact, 'escalate');
      if (event.event.kind !== 'pact_response' || event.event.action !== 'escalate')
        throw new Error('Expected escalation');
      Object.assign(event.event.escalation, {
        [field]: field === 'reasonCategory' ? 'tactical_preference' : '   ',
      });
      expect(() => bilateral.evaluateEvent(event)).toThrow();
    },
  );

  it.each(['expectedState', 'expectedRound', 'actor', 'scope', 'tenant', 'pactId'] as const)(
    'rejects a response with mismatching %s without mutating input',
    (field) => {
      const input = overlapping();
      const pact = proposed(input).pacts[0]!;
      const event = response(input, pact, 'accept');
      if (event.event.kind !== 'pact_response') throw new Error('Expected response');
      if (field === 'expectedState') event.event.expectedState = 'countered';
      if (field === 'expectedRound') event.event.expectedRound = 2;
      if (field === 'actor') event.runId = pact.proposerRunId;
      if (field === 'scope') event.scopeId = 'other';
      if (field === 'tenant') event.tenantId = 'other';
      if (field === 'pactId') event.event.pactId = 'missing';
      const original = structuredClone(event);
      expect(() => bilateral.evaluateEvent(event)).toThrow();
      expect(event).toStrictEqual(original);
    },
  );

  it('requires the original proposer to answer a counter', () => {
    const input = overlapping('partition');
    const pact = countered(input).pacts[0]!;
    const event = response(input, pact, 'accept');
    event.runId = pact.targetRunId;
    expect(() => bilateral.evaluateEvent(event)).toThrow();
  });

  it('does not apply a second response to a rejected round-one proposal', () => {
    const input = overlapping();
    const rejected = eventApplied(response(input, proposed(input).pacts[0]!, 'reject')).pacts[0]!;
    expect(() => bilateral.evaluateEvent(response(input, rejected, 'accept'))).toThrow();
  });

  it.each(['partition', 'shared_contract'] as const)(
    'recognizes accepted %s scopes after serialization and deadline without reopening unchanged amendments',
    (kind) => {
      const input = overlapping(kind);
      const pact = proposed(input).pacts[0]!;
      const accepted = eventApplied(response(input, pact, 'accept'));
      input.pacts = JSON.parse(JSON.stringify(accepted.pacts));
      input.dependencies = accepted.dependencies;
      input.now = '2026-12-21T12:00:00.000Z';
      const original = structuredClone(input);
      expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
      expect(input).toStrictEqual(original);
      delete input.plan.peerRelations;
      expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
      input.runId = 'run-a';
      input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
      input.plan = {
        tasks: [{ ...task('schema'), territory: ['src/billing'], contracts: ['BillingLedger'] }],
      };
      expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
    },
  );

  it('does not let accepted bilateral scopes silently cover a newly overlapping task', () => {
    const input = overlapping('shared_contract');
    const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
    input.pacts = accepted.pacts;
    delete input.plan.peerRelations;
    input.plan.tasks[1]!.territory = ['src/billing'];
    input.plan.tasks[1]!.contracts = ['BillingLedger'];
    const result = proposed(input);
    expect(result.blockedTaskIds).toEqual(['persisted-run-b-docs']);
  });

  it('does not treat expanded overlap on an accepted task as an unchanged amendment', () => {
    const input = overlapping('partition');
    input.blackboard.entries[0]!.tasks[0]!.territory.push('src/extra');
    const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
    input.pacts = accepted.pacts;
    delete input.plan.peerRelations;
    input.plan.tasks[0]!.territory = ['src'];
    expect(proposed(input).blockedTaskIds).toEqual(['persisted-run-b-billing']);
  });

  it('reuses accepted canonical sequencing when the older run originally proposed it', () => {
    const input = overlapping();
    input.runCreatedAt = '2026-12-20T09:00:00.000Z';
    input.blackboard.entries[1]!.createdAt = input.runCreatedAt;
    const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
    input.pacts = accepted.pacts;
    input.dependencies = accepted.dependencies;
    expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
    input.runId = 'run-a';
    input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
    input.plan = {
      tasks: [{ ...task('schema'), territory: ['src/billing'], contracts: ['BillingLedger'] }],
    };
    expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
  });

  it('breaks equal timestamps by runId when the lexically older run proposes', () => {
    const input = overlapping('partition');
    const peer = input.blackboard.entries[0]!;
    peer.runId = 'run-z';
    peer.createdAt = createdAt;
    input.plan.peerRelations![0]!.targetRunId = peer.runId;
    const pact = proposed(input).pacts[0]!;
    const result = eventApplied(timeout(input, pact));
    expect(result.dependencies).toEqual([
      expect.objectContaining({
        dependentRunId: 'run-z',
        dependentTaskId: 'persisted-run-a-schema',
        upstreamRunId: 'run-b',
      }),
    ]);
    expect(result.pacts[0]).toMatchObject({ proposerRunId: 'run-b', targetRunId: 'run-z' });
  });

  it('reuses timeout fallback scopes on both sides when the older run proposed the partition', () => {
    const input = overlapping('partition');
    input.runCreatedAt = '2026-12-20T09:00:00.000Z';
    input.blackboard.entries[1]!.createdAt = input.runCreatedAt;
    const event = timeout(input, proposed(input).pacts[0]!);
    const original = structuredClone(event);
    const accepted = eventApplied(event);
    expect(event).toStrictEqual(original);
    input.pacts = JSON.parse(JSON.stringify(accepted.pacts));
    input.dependencies = accepted.dependencies;
    delete input.plan.peerRelations;
    expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
    input.runId = 'run-a';
    input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
    input.plan = {
      tasks: [{ ...task('schema'), territory: ['src/billing'], contracts: ['BillingLedger'] }],
    };
    expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
  });

  it('retains the original deadline when round two times out', () => {
    const input = overlapping('partition');
    const pact = countered(input).pacts[0]!;
    expect(bilateral.evaluateEvent(timeout(input, pact, '2026-12-20T12:01:29.999Z'))).toEqual({
      kind: 'allow',
    });
    const result = eventApplied(timeout(input, pact));
    expect(result.pacts[0]).toMatchObject({
      kind: 'sequence',
      state: 'accepted',
      round: 2,
      expiresAt: deadline,
    });
    expect(result.dependencies[0]).toMatchObject({
      dependentTaskId: 'persisted-run-b-billing',
      gitMode: 'rebase_onto_peer',
    });
  });

  it('keeps explicitly configured deterministic sequencing compatibility', () => {
    const compatible = new HybridPeerArbiter({
      bilateralNegotiation: true,
      deterministicOverlapSequencing: true,
    });
    const input = overlapping();
    const result = compatible.evaluatePlan(input);
    expect(result.kind).toBe('apply_pact');
    if (result.kind !== 'apply_pact') throw new Error('Expected deterministic sequence');
    expect(result.pacts[0]).toMatchObject({ kind: 'sequence', state: 'accepted' });
    expect(result.dependencies[0]).toMatchObject({
      dependentTaskId: 'persisted-run-b-billing',
      gitMode: 'wait_only',
    });
    input.runCreatedAt = '2026-12-20T09:00:00.000Z';
    input.blackboard.entries[1]!.createdAt = input.runCreatedAt;
    expect(compatible.evaluatePlan(input)).toEqual({ kind: 'allow' });
  });

  it.each(['territory', 'contracts'] as const)(
    'does not reuse accepted scopes when the peer expands the intersecting %s',
    (field) => {
      const input = overlapping('shared_contract');
      const extra = field === 'territory' ? 'src/extra' : 'ExtraLedger';
      input.plan.tasks[0]![field]!.push(extra);
      const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
      input.pacts = accepted.pacts;
      delete input.plan.peerRelations;
      input.blackboard.entries[0]!.tasks[0]![field].push(extra);
      expect(proposed(input).blockedTaskIds).toEqual(['persisted-run-b-billing']);
    },
  );

  it.each(['local', 'peer'] as const)(
    'does not reuse accepted scopes when a %s task receives a different persisted ID',
    (participant) => {
      const input = overlapping('shared_contract');
      const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
      input.pacts = accepted.pacts;
      delete input.plan.peerRelations;
      input.blackboard.entries[participant === 'local' ? 1 : 0]!.tasks[0]!.taskId = 'replacement';
      expect(proposed(input).blockedTaskIds).toEqual([
        participant === 'local' ? 'replacement' : 'persisted-run-b-billing',
      ]);
    },
  );

  it('allows narrower overlap and disjoint additions under the accepted bilateral scope', () => {
    const input = overlapping('partition');
    const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
    input.pacts = accepted.pacts;
    delete input.plan.peerRelations;
    input.plan.tasks[0]!.territory = ['src/billing/narrower', 'src/disjoint'];
    input.plan.tasks[0]!.contracts = [];
    expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
  });

  it.each(['accepted', 'escalated', 'superseded'] as const)(
    'does not reopen a terminal %s pact on timeout',
    (state) => {
      const input = overlapping('partition');
      const pact = proposed(input).pacts[0]!;
      const terminal: CrossCrewPact =
        state === 'superseded'
          ? { ...pact, state }
          : eventApplied(response(input, pact, state === 'accepted' ? 'accept' : 'escalate'))
              .pacts[0]!;
      const event = timeout(input, terminal);
      const original = structuredClone(event);
      expect(bilateral.evaluateEvent(event)).toEqual({ kind: 'allow' });
      expect(event).toStrictEqual(original);
    },
  );

  it('preserves a matching satisfied dependency when fallback accepts the same obligation', () => {
    const input = overlapping();
    const pact = proposed(input).pacts[0]!;
    const previouslyAccepted = eventApplied(response(input, pact, 'accept'));
    input.dependencies = previouslyAccepted.dependencies.map((dependency) => ({
      ...dependency,
      state: 'satisfied',
      satisfiedBranch: 'peer-delivery',
      satisfiedSha: 'a'.repeat(40),
    }));
    const event = timeout(input, pact);
    const original = structuredClone(event);
    const result = eventApplied(event);
    expect(result.pacts[0]).toMatchObject({ kind: 'sequence', state: 'accepted' });
    expect(result.dependencies).toEqual([]);
    expect(event).toStrictEqual(original);
  });

  it.each(['partition', 'shared_contract'] as const)(
    'keeps accepted %s coverage for harmless amendments that retain the original declaration',
    (kind) => {
      const input = overlapping(kind);
      const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
      input.pacts = accepted.pacts;
      input.plan.tasks[0]!.territory = ['src/billing/narrower', 'src/disjoint'];
      input.plan.tasks[0]!.contracts!.push('DisjointLedger');
      expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
    },
  );

  it.each([1, 2] as const)(
    'reuses a pending round-%s pact when the other participant submits an unchanged amendment',
    (round) => {
      const input = overlapping('partition');
      const pending = (round === 1 ? proposed(input) : countered(input)).pacts[0]!;
      input.pacts = [pending];
      input.now = '2026-12-20T12:01:00.000Z';
      input.runId = 'run-a';
      input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
      input.plan = {
        tasks: [{ ...task('schema'), territory: ['src/billing'], contracts: ['BillingLedger'] }],
      };
      const result = proposed(input);
      expect(result.pacts).toEqual([pending]);
      expect(result.blockedTaskIds).toEqual(['persisted-run-a-schema']);
    },
  );

  it('rejects a sequence counter that leaves all overlapping work without an obligation', () => {
    const input = overlapping('partition');
    const event = response(input, proposed(input).pacts[0]!, 'counter');
    if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
      throw new Error('Expected counter');
    event.event.proposal = {
      kind: 'sequence',
      terms: { reason: 'Sequence the shared work', dependencies: [] },
    };
    expect(() => bilateral.evaluateEvent(event)).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
  });

  it('resolves omitted partition counter task selections through the durable overlap scopes', () => {
    const input = overlapping('shared_contract');
    const first = proposed(input).pacts[0]!;
    const event = response(input, first, 'counter');
    if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
      throw new Error('Expected counter');
    event.event.proposal = {
      kind: 'partition',
      terms: {
        reason: 'Divide ownership of the billing implementation',
        partitions: [
          { runId: 'run-a', territory: ['src/billing/schema'] },
          { runId: 'run-b', territory: ['src/billing/client'] },
        ],
      },
    };
    const result = bilateral.evaluateEvent(event);
    if (result.kind !== 'negotiate_pact') throw new Error('Expected partition counter');
    expect(result.pacts[0]).toMatchObject({
      kind: 'partition',
      state: 'countered',
      round: 2,
      expiresAt: deadline,
      terms: {
        participants: first.terms.participants,
        partitions: [
          {
            runId: 'run-a',
            taskIds: ['persisted-run-a-schema'],
            territory: ['src/billing/schema'],
          },
          {
            runId: 'run-b',
            taskIds: ['persisted-run-b-billing'],
            territory: ['src/billing/client'],
          },
        ],
      },
    });
    expect(eventApplied(response(input, result.pacts[0]!, 'accept')).dependencies).toEqual([]);
  });

  it.each(['participant scopes', 'unrelated task', 'reversed direction'] as const)(
    'rejects a counter that changes %s',
    (invalid) => {
      const input = overlapping();
      const first = proposed(input).pacts[0]!;
      const event = response(input, first, 'counter');
      if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
        throw new Error('Expected counter');
      event.event.proposal = {
        kind: 'sequence',
        terms: structuredClone(first.terms) as Extract<
          CrossCrewPactDetails,
          { kind: 'sequence' }
        >['terms'],
      };
      if (invalid === 'participant scopes')
        event.event.proposal.terms.participants![1]!.createdAt = now;
      else if (invalid === 'unrelated task')
        event.event.proposal.terms.dependencies[0]!.dependentTaskId = 'persisted-run-b-docs';
      else
        Object.assign(event.event.proposal.terms.dependencies[0]!, {
          dependentRunId: 'run-a',
          dependentTaskId: 'persisted-run-a-schema',
          upstreamRunId: 'run-b',
        });
      const original = structuredClone(event);
      expect(() => bilateral.evaluateEvent(event)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
      expect(event).toStrictEqual(original);
    },
  );

  it.each(['2026-12-20T12:00:40.000Z', '2026-12-20T12:10:00.000Z'])(
    'restores missing accepted dependency terms without reopening or replacing the agreement at %s',
    (time) => {
      const input = overlapping('partition');
      const event = response(input, proposed(input).pacts[0]!, 'counter');
      if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
        throw new Error('Expected counter');
      event.event.proposal = {
        kind: 'sequence',
        terms: {
          reason: 'Use the specifically agreed peer prerequisite',
          dependencies: [
            {
              dependentRunId: 'run-b',
              dependentTaskId: 'persisted-run-b-billing',
              upstreamRunId: 'run-a',
              upstreamTaskId: 'persisted-run-a-schema',
              gitMode: 'wait_only',
            },
          ],
        },
      };
      const counter = bilateral.evaluateEvent(event);
      if (counter.kind !== 'negotiate_pact') throw new Error('Expected countered pact');
      const accepted = eventApplied(response(input, counter.pacts[0]!, 'accept'));
      input.pacts = accepted.pacts;
      input.dependencies = [];
      input.now = time;
      const result = bilateral.evaluatePlan(input);
      expect(result.kind).toBe('apply_pact');
      if (result.kind !== 'apply_pact') throw new Error('Expected dependency restoration');
      expect(result.pacts[0]).toMatchObject({
        pactId: accepted.pacts[0]!.pactId,
        state: 'accepted',
        kind: 'sequence',
        terms: accepted.pacts[0]!.terms,
        expiresAt: deadline,
        round: 2,
      });
      expect(result.dependencies).toEqual([
        expect.objectContaining(dependencyTerms(accepted.pacts[0]!)[0]!),
      ]);
    },
  );

  describe('bilateral agreement regression coverage', () => {
    function asOtherParticipant(input: CrossCrewPlanContext) {
      input.runId = 'run-a';
      input.runCreatedAt = input.blackboard.entries[0]!.createdAt;
      input.plan = {
        tasks: [{ ...task('schema'), territory: ['src/billing'], contracts: ['BillingLedger'] }],
      };
      return input;
    }

    function acceptedDeduplication(
      dependencies: 'omitted' | 'empty',
      olderProposer = false,
      additionalOverlappingTask = false,
    ) {
      const input = overlapping('partition');
      if (olderProposer) {
        input.runCreatedAt = '2026-12-20T09:00:00.000Z';
        input.blackboard.entries[1]!.createdAt = input.runCreatedAt;
      }
      if (additionalOverlappingTask) {
        if (olderProposer) {
          input.blackboard.entries[0]!.tasks[1]!.territory = ['src/billing'];
        } else {
          input.plan.tasks[1]!.territory = ['src/billing'];
          input.blackboard.entries[1]!.tasks[1]!.territory = ['src/billing'];
        }
      }
      const pact = proposed(input).pacts[0]!;
      const event = response(input, pact, 'counter');
      if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
        throw new Error('Expected counter');
      event.event.proposal = {
        kind: 'deduplicate',
        terms: {
          reason: 'Reuse the older participant implementation',
          taskIds: [olderProposer ? 'persisted-run-a-schema' : 'persisted-run-b-billing'],
          ...(dependencies === 'empty' ? { dependencies: [] } : {}),
        },
      };
      const counter = bilateral.evaluateEvent(event);
      if (counter.kind !== 'negotiate_pact') throw new Error('Expected deduplication counter');
      const accepted = eventApplied(response(input, counter.pacts[0]!, 'accept'));
      input.pacts = JSON.parse(JSON.stringify(accepted.pacts));
      input.dependencies = accepted.dependencies;
      delete input.plan.peerRelations;
      return input;
    }

    it('projects counter details from a full typed pact without replacing ledger metadata', () => {
      const input = overlapping('partition');
      const pact = proposed(input).pacts[0]!;
      const event = response(input, pact, 'counter');
      if (event.event.kind !== 'pact_response' || event.event.action !== 'counter')
        throw new Error('Expected counter');
      const fullPact: Extract<CrossCrewPact, { kind: 'shared_contract' }> = {
        ...pact,
        kind: 'shared_contract',
        terms: { reason: 'Agree on the common API', contracts: ['BillingLedger'] },
        pactId: 'replacement-pact',
        tenantId: 'replacement-tenant',
        scopeId: 'replacement-scope',
        proposerRunId: 'replacement-proposer',
        targetRunId: 'replacement-target',
        arbiterMode: 'team_lead',
        expiresAt: '2026-12-21T12:01:30.000Z',
        createdAt: '2026-12-19T12:00:00.000Z',
        decidedBy: 'replacement-decider',
      };
      event.event.proposal = fullPact;
      const original = structuredClone(event);
      const result = bilateral.evaluateEvent(event);
      if (result.kind !== 'negotiate_pact') throw new Error('Expected countered pact');
      const counter = result.pacts[0]!;
      expect(counter).toMatchObject({
        pactId: pact.pactId,
        tenantId: pact.tenantId,
        scopeId: pact.scopeId,
        proposerRunId: pact.proposerRunId,
        targetRunId: pact.targetRunId,
        arbiterMode: pact.arbiterMode,
        expiresAt: pact.expiresAt,
        createdAt: pact.createdAt,
        state: 'countered',
        round: 2,
        updatedAt: event.now,
      });
      expect(counter.decidedBy).toBe(pact.decidedBy);
      expect(event).toStrictEqual(original);
      expect(bilateral.evaluateEvent(timeout(input, counter, '2026-12-20T12:01:29.999Z'))).toEqual({
        kind: 'allow',
      });
      expect(eventApplied(timeout(input, counter)).pacts[0]).toMatchObject({
        kind: 'sequence',
        state: 'accepted',
        expiresAt: deadline,
      });
    });

    describe.each(['partition', 'shared_contract'] as const)(
      'opposite participant %s declaration',
      (kind) => {
        function declaredFromOtherParticipant() {
          const input = overlapping(kind);
          const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
          input.pacts = accepted.pacts;
          asOtherParticipant(input);
          input.plan.peerRelations = [
            {
              kind,
              targetRunId: 'run-b',
              territory: ['src/billing'],
              contracts: ['BillingLedger'],
            },
          ];
          return input;
        }

        it('does not reuse changed declared agreement terms', () => {
          const input = declaredFromOtherParticipant();
          const relation = input.plan.peerRelations![0]!;
          if (kind === 'shared_contract') relation.contracts = ['ChangedLedger'];
          else relation.territory = ['src/billing/different'];
          const result = proposed(input);
          expect(result.pacts[0]!.pactId).not.toBe(input.pacts[0]!.pactId);
        });

        it('does not reuse an explicitly changed decision reason', () => {
          const input = declaredFromOtherParticipant();
          input.plan.peerRelations![0]!.reason = 'A different coordination agreement';
          expect(proposed(input).pacts[0]!.pactId).not.toBe(input.pacts[0]!.pactId);
        });

        it('does not extend the reverse declaration to a newly added overlapping task', () => {
          const input = declaredFromOtherParticipant();
          input.plan.tasks.push({
            ...task('new'),
            territory: ['src/billing'],
            contracts: ['BillingLedger'],
          });
          input.blackboard.entries[0]!.tasks.push({
            ...run('run-a', input.runCreatedAt, ['new']).tasks[0]!,
            territory: ['src/billing'],
            contracts: ['BillingLedger'],
          });
          expect(proposed(input).blockedTaskIds).toContain('persisted-run-a-new');
        });

        it('does not grandfather expanded overlap under the unchanged reverse declaration', () => {
          const input = overlapping(kind);
          input.plan.tasks[0]!.territory!.push('src/extra');
          input.blackboard.entries[1]!.tasks[0]!.territory.push('src/extra');
          const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
          input.pacts = accepted.pacts;
          asOtherParticipant(input);
          input.plan.tasks[0]!.territory = ['src'];
          input.plan.peerRelations = [
            {
              kind,
              targetRunId: 'run-b',
              territory: ['src/billing'],
              contracts: ['BillingLedger'],
            },
          ];
          expect(proposed(input).blockedTaskIds).toEqual(['persisted-run-a-schema']);
        });

        it.each([undefined, 'Share the billing implementation'])(
          'reuses the accepted agreement with reason %s',
          (reason) => {
            const input = overlapping(kind);
            input.plan.peerRelations![0]!.reason = reason;
            const accepted = eventApplied(response(input, proposed(input).pacts[0]!, 'accept'));
            input.pacts = JSON.parse(JSON.stringify(accepted.pacts));
            asOtherParticipant(input);
            input.plan.peerRelations = [
              {
                kind,
                targetRunId: 'run-b',
                territory: ['src/billing'],
                contracts: ['BillingLedger'],
                ...(reason === undefined ? {} : { reason }),
              },
            ];
            const original = structuredClone(input);
            expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
            expect(input).toStrictEqual(original);
          },
        );
      },
    );

    describe.each(['omitted', 'empty'] as const)(
      'accepted deduplication with %s dependencies',
      (dependencies) => {
        it.each([false, true])(
          'covers only selected deduplication IDs when olderProposer=%s',
          (olderProposer) => {
            const input = acceptedDeduplication(dependencies, olderProposer, true);
            expect(proposed(input).blockedTaskIds).toEqual([
              olderProposer ? 'persisted-run-b-billing' : 'persisted-run-b-docs',
            ]);
            asOtherParticipant(input);
            if (olderProposer)
              input.plan.tasks.push({
                ...task('unrelated'),
                territory: ['src/billing'],
                contracts: [],
              });
            expect(proposed(input).blockedTaskIds).toEqual([
              olderProposer ? 'persisted-run-a-unrelated' : 'persisted-run-a-schema',
            ]);
          },
        );

        it('does not let a deduplication acceptance cover a new task', () => {
          const input = acceptedDeduplication(dependencies);
          input.plan.tasks.push({ ...task('new'), territory: ['src/billing'], contracts: [] });
          input.blackboard.entries[1]!.tasks.push({
            ...run('run-b', input.runCreatedAt, ['new']).tasks[0]!,
            territory: ['src/billing'],
            contracts: [],
          });
          expect(proposed(input).blockedTaskIds).toEqual(['persisted-run-b-new']);
        });

        it('does not let a deduplication acceptance cover expanded overlap on a selected task', () => {
          const input = acceptedDeduplication(dependencies);
          input.blackboard.entries[0]!.tasks[0]!.territory.push('src/extra');
          input.plan.tasks[0]!.territory = ['src'];
          expect(proposed(input).blockedTaskIds).toEqual(['persisted-run-b-billing']);
        });

        it.each([false, true])(
          'covers unchanged amendments on both sides when olderProposer=%s',
          (olderProposer) => {
            const input = acceptedDeduplication(dependencies, olderProposer);
            input.now = '2026-12-21T12:00:00.000Z';
            expect(input.dependencies).toEqual([]);
            const original = structuredClone(input);
            expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
            expect(input).toStrictEqual(original);
            asOtherParticipant(input);
            expect(bilateral.evaluatePlan(input)).toEqual({ kind: 'allow' });
          },
        );
      },
    );
  });
});
