import { describe, expect, it } from 'vitest';
import { parseSharedInput, sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import type {
  CrossCrewArbiter,
  CrossCrewContext,
  CrossCrewDeclarations,
  CrossCrewDependency,
  CrossCrewPact,
  ProjectBlackboardSnapshot,
} from '../../src/domain/cross-crew';
import type { SharedPlanTask } from '../../src/domain/shared';

const task = {
  key: 'billing',
  title: 'Billing contract',
  description: 'Declare the billing interface',
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
} satisfies SharedPlanTask;
const identity = {
  contractVersion: '1.0',
  correlationId: 'correlation',
  requestId: 'request',
  runId: 'run-b',
  expectedRevision: 0,
  designManifestDigest: 'a'.repeat(64),
  designReviewReceiptId: 'receipt',
  expectedDesignRegistryRevision: 0,
  sessionId: 'session',
  generation: 0,
  assignmentId: 'assignment',
  token: 't'.repeat(43),
  planningAttempt: 0,
  processInstanceId: 'process',
};
const declarations = {
  territory: ['./src//billing/', 'src/billing', 'src/./Billing/file.ts'],
  contracts: ['BillingLedger.recordCharge', 'POST /v1/invoices'],
  peerRelations: [{ kind: 'sequence', targetRunId: 'run-a' }],
} satisfies CrossCrewDeclarations;
const normalizedTerritory = ['src/billing', 'src/Billing/file.ts'];

describe.each(['plan', 'change_amend'] as const)('059 %s declarations', (operation) => {
  const taskField = operation === 'plan' ? 'tasks' : 'newTasks';
  const legacy = {
    ...identity,
    [taskField]: [task],
    ...(operation === 'change_amend' ? { changeRequestId: 'change', addDependencies: [] } : {}),
  };

  it('preserves legacy payloads without adding declaration defaults', () => {
    expect(parseSharedInput(operation, legacy)).toStrictEqual(legacy);
  });

  it('preserves optional legacy task fields alongside declarations', () => {
    const declaredTask = {
      ...task,
      role: 'dev',
      existingIssueId: '123',
      selectedMemberId: 'member-123',
      territory: ['./src//billing/'],
    };
    const input = {
      ...legacy,
      [taskField]: [declaredTask],
    };
    expect(parseSharedInput(operation, input)).toStrictEqual({
      ...input,
      [taskField]: [{ ...declaredTask, territory: ['src/billing'] }],
    });
  });

  it('still rejects missing legacy fields and undeclared properties', () => {
    const incomplete: Record<string, unknown> = { ...legacy };
    delete incomplete.runId;
    for (const input of [incomplete, { ...legacy, unexpected: true }]) {
      expect(() => parseSharedInput(operation, input)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    }
  });

  it('normalizes run and task territory without mutating caller data', () => {
    const input = { ...legacy, ...declarations, [taskField]: [{ ...task, ...declarations }] };
    const original = structuredClone(input);
    expect(parseSharedInput(operation, input)).toStrictEqual({
      ...input,
      territory: normalizedTerritory,
      [taskField]: [{ ...task, ...declarations, territory: normalizedTerritory }],
    });
    expect(input).toStrictEqual(original);
  });

  it('preserves explicitly empty declarations', () => {
    const empty = { territory: [], contracts: [], peerRelations: [] };
    const input = { ...legacy, ...empty, [taskField]: [{ ...task, ...empty }] };
    expect(parseSharedInput(operation, input)).toStrictEqual(input);
  });

  it('accepts relation terms and normalizes their territory at run and task level', () => {
    const relation = {
      kind: 'partition',
      targetRunId: 'run-a',
      taskKeys: ['billing'],
      upstreamTaskId: 'run-a:schema',
      gitMode: 'wait_only',
      reason: 'Separate interface work from storage work',
      territory: declarations.territory,
      contracts: declarations.contracts,
    };
    const peerRelations = [{ ...relation, territory: normalizedTerritory }];
    const input = {
      ...legacy,
      peerRelations: [relation],
      [taskField]: [{ ...task, peerRelations: [relation] }],
    };
    const original = structuredClone(input);
    expect(parseSharedInput(operation, input)).toStrictEqual({
      ...legacy,
      peerRelations,
      [taskField]: [{ ...task, peerRelations }],
    });
    expect(input).toStrictEqual(original);
  });

  it.each(['sequence', 'deduplicate', 'partition', 'shared_contract'])(
    'accepts the declared %s relation without negotiating it',
    (kind) => {
      const peerRelations = [{ kind, targetRunId: 'run-a' }];
      const input = { ...legacy, peerRelations, [taskField]: [{ ...task, peerRelations }] };
      expect(parseSharedInput(operation, input)).toStrictEqual(input);
    },
  );

  describe.each(['run', 'task', 'relation', 'task relation'] as const)('%s metadata', (level) => {
    const withFields = (fields: Record<string, unknown>) =>
      level === 'run'
        ? { ...legacy, ...fields }
        : level === 'task'
          ? { ...legacy, [taskField]: [{ ...task, ...fields }] }
          : level === 'relation'
            ? { ...legacy, peerRelations: [{ kind: 'sequence', targetRunId: 'run-a', ...fields }] }
            : {
                ...legacy,
                [taskField]: [
                  {
                    ...task,
                    peerRelations: [{ kind: 'sequence', targetRunId: 'run-a', ...fields }],
                  },
                ],
              };

    it.each([
      '',
      '.',
      './',
      '///',
      '/src',
      'C:/src',
      'C:src',
      '\\\\server\\share',
      'src\\file',
      'src/../file',
      '../src',
      'src/*',
      'src/?',
      'src/[abc]',
      'src/\0file',
    ])('maps invalid territory prefix %j to BAD_REQUEST', (prefix) => {
      expect(() => parseSharedInput(operation, withFields({ territory: [prefix] }))).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    });

    it.each([
      { territory: 'src' },
      { territory: [42] },
      { territory: null },
      { contracts: 'BillingLedger' },
      { contracts: [42] },
      { contracts: null },
      { contracts: [''] },
      { contracts: ['   '] },
      { contracts: ['x'.repeat(257)] },
      { contracts: ['🔧'.repeat(257)] },
      { contracts: Array.from({ length: 33 }, (_, index) => `contract-${index}`) },
    ])('rejects malformed or oversized declarations: %j', (fields) => {
      expect(() => parseSharedInput(operation, withFields(fields))).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    });

    it('accepts 32 contracts of 256 characters, including Unicode', () => {
      const contracts = Array.from({ length: 32 }, (_, index) =>
        index === 0 ? '🔧'.repeat(256) : String.fromCharCode(64 + index).repeat(256),
      );
      const input = withFields({ contracts });
      expect(parseSharedInput(operation, input)).toStrictEqual(input);
    });

    it('preserves contract labels exactly without path normalization or deduplication', () => {
      const input = withFields({
        contracts: [
          ' POST /v1//invoices ',
          'BillingLedger.recordCharge',
          'BillingLedger.recordCharge',
        ],
      });
      expect(parseSharedInput(operation, input)).toStrictEqual(input);
    });
  });

  describe.each(['run', 'task'] as const)('%s relations', (level) => {
    it.each(
      [
        {},
        null,
        [{ kind: 'escalate', targetRunId: 'run-a' }],
        [{ kind: 'unknown', targetRunId: 'run-a' }],
        [{ kind: 'sequence' }],
        [{ targetRunId: 'run-a' }],
        [{ kind: 'sequence', targetRunId: '' }],
        [{ kind: 'sequence', targetRunId: 'run-a', extra: true }],
        [{ kind: 'sequence', targetRunId: 'run-a', gitMode: 'merge' }],
        [{ kind: 'sequence', targetRunId: 'run-a', taskKeys: 'billing' }],
        [{ kind: 'sequence', targetRunId: 'run-a', taskKeys: [''] }],
        [{ kind: 'sequence', targetRunId: 'run-a', taskKeys: ['billing', 'billing'] }],
        [{ kind: 'sequence', targetRunId: 'run-a', upstreamTaskId: 42 }],
        [{ kind: 'sequence', targetRunId: 'run-a', upstreamTaskId: '' }],
        [{ kind: 'sequence', targetRunId: 'run-a', reason: 42 }],
        [{ kind: 'sequence', targetRunId: 'run-a', reason: '   ' }],
        [{ kind: 'sequence', targetRunId: 'run-a', reason: 'x'.repeat(2049) }],
      ].map((peerRelations) => ({ peerRelations })),
    )('rejects malformed peerRelations: %j', ({ peerRelations }) => {
      const input =
        level === 'run'
          ? { ...legacy, peerRelations }
          : { ...legacy, [taskField]: [{ ...task, peerRelations }] };
      expect(() => parseSharedInput(operation, input)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    });
  });
});

describe.each(['TaskInput', 'PlannerProposal'] as const)('059 %s schema', (name) => {
  const legacy = name === 'TaskInput' ? task : { tasks: [task] };

  it('retains the unchanged legacy declaration', () => {
    expect(conforms(sharedDefinition(name), legacy)).toBe(true);
  });

  it('retains required legacy fields and rejects undeclared properties', () => {
    const incomplete: Record<string, unknown> = { ...legacy };
    delete incomplete[name === 'TaskInput' ? 'key' : 'tasks'];
    expect(conforms(sharedDefinition(name), incomplete)).toBe(false);
    expect(conforms(sharedDefinition(name), { ...legacy, unexpected: true })).toBe(false);
  });

  it('accepts optional declarations and retains nested task declarations', () => {
    const input =
      name === 'TaskInput'
        ? { ...task, ...declarations }
        : { ...declarations, tasks: [{ ...task, ...declarations }] };
    expect(conforms(sharedDefinition(name), input)).toBe(true);
  });

  it.each([
    { contracts: ['x'.repeat(257)] },
    { contracts: Array.from({ length: 33 }, (_, index) => `contract-${index}`) },
    { territory: [42] },
    { peerRelations: [{ kind: 'escalate', targetRunId: 'run-a' }] },
  ])('rejects invalid declarations: %j', (fields) => {
    expect(conforms(sharedDefinition(name), { ...legacy, ...fields })).toBe(false);
  });
});

it('supports a typed arbiter replacement with complete records and no service dependencies', () => {
  const now = '2026-12-20T12:00:00.000Z';
  const blackboard: ProjectBlackboardSnapshot = { scopeId: 'scope', generatedAt: now, entries: [] };
  const dependency: CrossCrewDependency = {
    depId: 'dependency',
    tenantId: 'tenant',
    scopeId: 'scope',
    dependentRunId: 'run-b',
    dependentTaskId: 'run-b:billing',
    upstreamRunId: 'run-a',
    upstreamTaskId: 'run-a:schema',
    gitMode: 'rebase_onto_peer',
    state: 'satisfied',
    satisfiedBranch: 'postbox/run-run-a',
    satisfiedSha: 'a'.repeat(40),
    createdAt: now,
    updatedAt: now,
  };
  const pact: CrossCrewPact = {
    pactId: 'pact',
    tenantId: 'tenant',
    scopeId: 'scope',
    proposerRunId: 'run-b',
    targetRunId: 'run-a',
    arbiterMode: 'team_lead',
    kind: 'sequence',
    state: 'accepted',
    round: 2,
    expiresAt: '2026-12-20T12:10:00.000Z',
    terms: { reason: 'Reuse the shipped peer schema', dependencies: [dependency] },
    decidedBy: 'cross-crew:team_lead',
    createdAt: now,
    updatedAt: now,
  };
  const context: CrossCrewContext = {
    tenantId: 'tenant',
    scopeId: 'scope',
    runId: 'run-b',
    runCreatedAt: now,
    now,
    pactTimeoutSeconds: 600,
    blackboard,
    pacts: [pact],
    dependencies: [dependency],
  };
  const arbiter: CrossCrewArbiter = {
    mode: 'team_lead',
    evaluatePlan({ plan }) {
      return plan.peerRelations?.length
        ? { kind: 'apply_pact', pacts: [pact], dependencies: [dependency] }
        : { kind: 'allow' };
    },
    evaluateEvent({ event, pacts, dependencies }) {
      return event.kind === 'pact_timeout'
        ? {
            kind: 'negotiate_pact',
            pacts: [...pacts],
            dependencies: [...dependencies],
            blockedTaskIds: ['run-b:billing'],
            recipientRole: 'team_lead',
          }
        : { kind: 'allow' };
    },
  };
  expect(arbiter.evaluatePlan({ ...context, plan: { tasks: [task] } })).toEqual({ kind: 'allow' });
  expect(arbiter.evaluatePlan({ ...context, plan: { ...declarations, tasks: [task] } })).toEqual({
    kind: 'apply_pact',
    pacts: [pact],
    dependencies: [dependency],
  });
  expect(
    arbiter.evaluateEvent({ ...context, event: { kind: 'pact_timeout', pactId: pact.pactId } }),
  ).toEqual({
    kind: 'negotiate_pact',
    pacts: [pact],
    dependencies: [dependency],
    blockedTaskIds: ['run-b:billing'],
    recipientRole: 'team_lead',
  });
});
