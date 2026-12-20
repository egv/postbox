import { describe, expect, it } from 'vitest';
import type {
  BlackboardRunEntry,
  CrossCrewArbiter,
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

describe('059 HybridPeerArbiter synchronous policy', () => {
  it('implements the shared hybrid interface and allows disjoint declarations without extra work', () => {
    const input = context();
    input.plan.territory = ['src/billing'];
    input.plan.contracts = ['BillingLedger'];
    input.plan.tasks[1]!.territory = ['docs/billing'];
    input.blackboard.entries[0]!.territory = ['src/bill'];
    input.blackboard.entries[0]!.contracts = ['Invoices'];
    const original = structuredClone(input);

    expect(arbiter.mode).toBe('hybrid');
    expect(arbiter.evaluatePlan(input)).toStrictEqual({ kind: 'allow' });
    expect(input).toStrictEqual(original);
  });

  it.each([undefined, []])('allows legacy omissions and empty relations: %j', (relations) => {
    const input = context(relations);
    input.blackboard.entries[0]!.territory = ['src/billing'];
    input.blackboard.entries[0]!.contracts = ['BillingLedger'];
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

  it('leaves event negotiation explicitly unsupported', () => {
    expect(() =>
      arbiter.evaluateEvent({ ...context(), event: { kind: 'pact_timeout', pactId: 'pact' } }),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
  });
});
