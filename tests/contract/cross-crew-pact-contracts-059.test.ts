import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import {
  parseSharedInput,
  sharedCatalog,
  sharedDefinition,
  sharedSchema,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared';
import { compileCheck, conforms } from '../../src/contracts/validation';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import {
  CLASS_C_REASON_CATEGORIES,
  type SharedInputs,
  type SharedPactProposal,
  type SharedPlannerPactResponse,
  type SharedRunRecord,
} from '../../src/domain/shared';

const now = '2026-12-27T12:00:00.000Z';
const identity = {
  contractVersion: '1.0',
  correlationId: 'correlation',
  requestId: 'request',
  runId: 'run-b',
  sessionId: 'session',
  generation: 0,
  processInstanceId: 'process',
  assignmentId: 'assignment',
  token: 't'.repeat(43),
} as const;
const dependency = {
  dependentRunId: 'run-b',
  dependentTaskId: 'run-b:billing',
  upstreamRunId: 'run-a',
  upstreamTaskId: 'run-a:schema',
  gitMode: 'rebase_onto_peer',
} as const;
const proposals = [
  { kind: 'sequence', terms: { reason: 'Reuse schema', dependencies: [dependency] } },
  {
    kind: 'deduplicate',
    terms: { reason: 'Reuse billing task', taskIds: ['run-b:billing'], dependencies: [dependency] },
  },
  {
    kind: 'partition',
    terms: {
      reason: 'Separate files',
      partitions: [{ runId: 'run-b', taskIds: ['run-b:billing'], territory: ['src/billing'] }],
    },
  },
  { kind: 'shared_contract', terms: { reason: 'Share interface', contracts: ['Billing.record'] } },
] satisfies SharedPactProposal[];
const escalation = {
  reason: 'The issues disagree on the schema',
  reasonCategory: 'architecture_or_schema_boundary',
  question: 'Which schema is required?',
  impactedBoundary: 'Billing schema',
} as const;
const actions = [
  { action: 'accept' },
  { action: 'reject' },
  ...proposals.map((proposal) => ({ action: 'counter' as const, proposal })),
  { action: 'escalate', escalation },
] satisfies SharedPlannerPactResponse[];
const propose = {
  ...identity,
  expectedRevision: 0,
  targetRunId: 'run-a',
  proposal: proposals[0]!,
} satisfies SharedInputs['pact_propose'];
const respond = {
  ...identity,
  pactId: 'pact',
  expectedState: 'proposed',
  expectedRound: 1,
  action: 'accept',
} satisfies SharedInputs['pact_respond'];
const participants = [
  {
    runId: 'run-a',
    createdAt: now,
    tasks: [{ taskId: 'run-a:schema', territory: ['src/schema'], contracts: ['Billing.record'] }],
  },
  {
    runId: 'run-b',
    createdAt: now,
    tasks: [{ taskId: 'run-b:billing', territory: ['src/billing'], contracts: [] }],
  },
];
const pactIdentity = {
  pactId: 'pact',
  tenantId: 'tenant',
  scopeId: 'scope',
  proposerRunId: 'run-b',
  targetRunId: 'run-a',
  arbiterMode: 'hybrid',
  state: 'proposed',
  round: 1,
  expiresAt: now,
  createdAt: now,
  updatedAt: now,
} as const;

function expectSchema(name: string, value: unknown, valid: boolean) {
  const resolved = sharedDefinition(name);
  expect(conforms(resolved, value), `${name} resolved JSON Schema`).toBe(valid);
  expect(Value.Check(resolved, value), `${name} TypeBox`).toBe(valid);
  expect(compileCheck(resolved)(value), `${name} compiled TypeBox`).toBe(valid);
  const raw = Type.Unsafe({ $ref: `#/$defs/${name}`, $defs: sharedSchemaDefinitions });
  expect(conforms(raw, value), `${name} catalog JSON Schema`).toBe(valid);
}
function expectBadRequest(operation: 'pact_propose' | 'pact_respond', value: unknown) {
  expect(() => parseSharedInput(operation, value)).toThrowError(
    expect.objectContaining({ code: 'BAD_REQUEST' }),
  );
}

describe('059 pact request contracts', () => {
  it.each(proposals)('accepts a fenced $kind proposal', (proposal) => {
    const input = { ...propose, proposal };
    expectSchema('PactProposeInput', input, true);
    expect(parseSharedInput('pact_propose', input)).toStrictEqual(input);
  });

  it.each(actions)('accepts action $action at each open round', (action) => {
    for (const binding of [
      { expectedState: 'proposed', expectedRound: 1 },
      { expectedState: 'countered', expectedRound: 2 },
    ]) {
      const input = { ...respond, ...binding, ...action };
      expectSchema('PactRespondInput', input, true);
      expect(parseSharedInput('pact_respond', input)).toStrictEqual(input);
    }
  });

  it.each(['pact_propose', 'pact_respond'] as const)(
    'requires the complete envelope and assignment fencing for %s',
    (operation) => {
      const fixture = operation === 'pact_propose' ? propose : respond;
      for (const field of Object.keys(fixture)) {
        const incomplete: Record<string, unknown> = { ...fixture };
        delete incomplete[field];
        expectBadRequest(operation, incomplete);
        expect(conforms(sharedSchema(operation), incomplete)).toBe(false);
      }
      for (const patch of [
        { contractVersion: '2.0' },
        { correlationId: '' },
        { requestId: 7 },
        { generation: -1 },
        { generation: 0.5 },
        { generation: '0' },
        { token: 'short' },
        { assignmentId: '' },
        { runId: '' },
        { processInstanceId: '' },
      ])
        expectBadRequest(operation, { ...fixture, ...patch });
      for (const value of [null, [], 'pact']) expectBadRequest(operation, value);
    },
  );

  it('rejects invalid revision, target, state, and round bindings', () => {
    for (const patch of [{ expectedRevision: -1 }, { expectedRevision: 0.5 }, { targetRunId: '' }])
      expectBadRequest('pact_propose', { ...propose, ...patch });
    for (const patch of [
      { pactId: '' },
      { expectedState: 'accepted' },
      { expectedState: 'countered' },
      { expectedRound: 0 },
      { expectedRound: 2 },
      { expectedRound: 3 },
      { expectedRound: 1.5 },
    ])
      expectBadRequest('pact_respond', { ...respond, ...patch });
  });

  it.each([
    { action: 'unknown' },
    { action: 'accept', proposal: proposals[0] },
    { action: 'reject', escalation },
    { action: 'counter' },
    { action: 'counter', proposal: { kind: 'escalate', terms: escalation } },
    { action: 'counter', proposal: proposals[0], escalation },
    { action: 'escalate' },
    { action: 'escalate', escalation, proposal: proposals[0] },
    { action: 'escalate', escalation: { ...escalation, reasonCategory: 'tactical_impasse' } },
    { action: 'escalate', escalation: { ...escalation, reason: ' ' } },
    { action: 'escalate', escalation: { ...escalation, question: '' } },
    { action: 'escalate', escalation: { ...escalation, impactedBoundary: '\n' } },
  ])('rejects invalid action combinations: %j', (action) => {
    expectSchema('PlannerPactResponse', action, false);
    expectSchema('PactRespondInput', { ...respond, ...action }, false);
    expectBadRequest('pact_respond', { ...respond, ...action });
  });

  it.each([
    { kind: 'sequence', terms: { reason: 'Wait', dependencies: [] } },
    {
      kind: 'sequence',
      terms: { reason: 'Wait', dependencies: [{ ...dependency, dependentTaskId: '' }] },
    },
    {
      kind: 'sequence',
      terms: { reason: 'Wait', dependencies: [{ ...dependency, upstreamRunId: 4 }] },
    },
    {
      kind: 'sequence',
      terms: { reason: 'Wait', dependencies: [{ ...dependency, gitMode: 'merge' }] },
    },
    { kind: 'deduplicate', terms: { reason: 'Reuse', taskIds: [] } },
    { kind: 'deduplicate', terms: { reason: 'Reuse', taskIds: [''] } },
    { kind: 'partition', terms: { reason: 'Split', partitions: [{ runId: '', territory: [] }] } },
    {
      kind: 'partition',
      terms: { reason: 'Split', partitions: [{ runId: 'run-b', taskIds: [9], territory: [] }] },
    },
    { kind: 'shared_contract', terms: { reason: ' ', contracts: ['Billing'] } },
    { kind: 'shared_contract', terms: { reason: 'Share', contracts: [''] } },
    { kind: 'shared_contract', terms: { reason: 'Share', partitions: [] } },
    { kind: 'escalate', terms: escalation },
  ])('rejects malformed proposal terms: %j', (proposal) => {
    expectSchema('PlannerPactResponse', { action: 'counter', proposal }, false);
    expectBadRequest('pact_propose', { ...propose, proposal });
    expectBadRequest('pact_respond', { ...respond, action: 'counter', proposal });
  });

  it('allows task-scoped sequencing, deduplication without edges, and relinquished allocations', () => {
    for (const proposal of [
      {
        kind: 'sequence',
        terms: { reason: 'Wait', dependencies: [{ ...dependency, upstreamTaskId: undefined }] },
      },
      { kind: 'deduplicate', terms: { reason: 'Reuse', taskIds: ['run-b:billing'] } },
      { kind: 'partition', terms: { reason: 'Relinquish', partitions: [] } },
      {
        kind: 'partition',
        terms: { reason: 'Relinquish', partitions: [{ runId: 'run-b', territory: [] }] },
      },
      { kind: 'shared_contract', terms: { reason: 'Relinquish', contracts: [] } },
    ])
      expect(parseSharedInput('pact_propose', proposalInput(proposal))).toEqual(
        proposalInput(proposal),
      );
    const runOnly: Record<string, unknown> = { ...dependency };
    delete runOnly.dependentTaskId;
    expectBadRequest(
      'pact_propose',
      proposalInput({ kind: 'sequence', terms: { reason: 'Wait', dependencies: [runOnly] } }),
    );
  });

  it('normalizes partition territories without mutating input', () => {
    const proposal = {
      kind: 'partition',
      terms: {
        reason: 'Split',
        partitions: [
          { runId: 'run-b', territory: ['./src//billing/', 'src/billing', 'src/./Schema'] },
        ],
      },
    };
    const original = structuredClone(proposal);
    for (const operation of ['pact_propose', 'pact_respond'] as const) {
      const input =
        operation === 'pact_propose'
          ? { ...propose, proposal }
          : { ...respond, action: 'counter', proposal };
      expect(parseSharedInput(operation, input)).toMatchObject({
        proposal: {
          terms: { partitions: [{ runId: 'run-b', territory: ['src/billing', 'src/Schema'] }] },
        },
      });
    }
    expect(proposal).toEqual(original);
  });

  it.each([
    '',
    '.',
    './',
    '/src',
    'C:/src',
    '../src',
    'src/../other',
    'src\\file',
    'src/*',
    'src/?',
    'src/[ab]',
    'src/\0file',
  ])('rejects invalid nested territory %j', (territory) => {
    const proposal = {
      kind: 'partition',
      terms: { reason: 'Split', partitions: [{ runId: 'run-b', territory: [territory] }] },
    };
    expectSchema('PlannerPactResponse', { action: 'counter', proposal }, false);
    expectBadRequest('pact_propose', { ...propose, proposal });
    expectBadRequest('pact_respond', { ...respond, action: 'counter', proposal });
  });
});

function proposalInput(proposal: unknown) {
  return JSON.parse(JSON.stringify({ ...propose, proposal })) as unknown;
}

describe('059 authority-free Planner pact responses', () => {
  it.each(actions)('accepts standalone $action decisions', (action) => {
    expectSchema('PlannerPactResponse', action, true);
  });

  it.each(CLASS_C_REASON_CATEGORIES)('accepts Class C category %s', (reasonCategory) => {
    expectSchema(
      'PlannerPactResponse',
      { action: 'escalate', escalation: { ...escalation, reasonCategory } },
      true,
    );
  });

  it.each([
    ['reason', 2048],
    ['question', 2048],
    ['impactedBoundary', 512],
  ] as const)('counts Unicode code points consistently for %s', (field, limit) => {
    for (const [length, valid] of [
      [limit, true],
      [limit + 1, false],
    ] as const) {
      const action = {
        action: 'escalate',
        escalation: { ...escalation, [field]: '🧭'.repeat(length) },
      };
      expectSchema('PlannerPactResponse', action, valid);
      const input = { ...respond, ...action };
      if (valid) expect(parseSharedInput('pact_respond', input)).toEqual(input);
      else expectBadRequest('pact_respond', input);
    }
  });

  it('rejects transport authority and coordinator-owned ledger fields at every boundary', () => {
    const authority = {
      ...identity,
      pactId: 'pact',
      expectedState: 'proposed',
      expectedRound: 1,
      expectedRevision: 0,
      tenantId: 'tenant',
      scopeId: 'scope',
      targetRunId: 'run-a',
      proposerRunId: 'run-b',
      arbiterMode: 'hybrid',
      state: 'accepted',
      round: 1,
      decidedBy: 'operator',
      createdAt: now,
      updatedAt: now,
      expiresAt: now,
      participants,
      ownerNeeded: true,
      decisionClass: 'C',
      unexpected: true,
    };
    for (const [field, value] of Object.entries(authority)) {
      expectSchema('PlannerPactResponse', { action: 'accept', [field]: value }, false);
      if (!(field in propose)) expectBadRequest('pact_propose', { ...propose, [field]: value });
      if (!(field in respond)) expectBadRequest('pact_respond', { ...respond, [field]: value });
      expectBadRequest('pact_propose', {
        ...propose,
        proposal: { ...proposals[0], [field]: value },
      });
      expectBadRequest('pact_propose', {
        ...propose,
        proposal: { ...proposals[0], terms: { ...proposals[0]!.terms, [field]: value } },
      });
      expectSchema(
        'PlannerPactResponse',
        { action: 'escalate', escalation: { ...escalation, [field]: value } },
        false,
      );
    }
  });
});

describe('059 pact serialization and catalog', () => {
  it.each([...proposals, { kind: 'escalate', terms: escalation }] as const)(
    'serializes $kind pacts with optional durable negotiation subjects',
    (details) => {
      for (const terms of [details.terms, { ...details.terms, participants }]) {
        const pact = { ...pactIdentity, ...details, terms } as CrossCrewPact;
        const serialized = JSON.parse(JSON.stringify(pact));
        expectSchema('CrossCrewPact', serialized, true);
        expect(serialized).toEqual(pact);
      }
    },
  );

  it('rejects malformed durable participant/task snapshots and unknown output fields', () => {
    const pact = {
      ...pactIdentity,
      ...proposals[0],
      terms: { ...proposals[0]!.terms, participants },
    };
    for (const invalid of [
      [],
      [participants[0]],
      [{ ...participants[0], runId: '' }, participants[1]],
      [{ ...participants[0], createdAt: 4 }, participants[1]],
      [
        { ...participants[0], tasks: [{ taskId: '', territory: [], contracts: [] }] },
        participants[1],
      ],
      [
        {
          ...participants[0],
          tasks: [{ taskId: 'task', territory: ['../escape'], contracts: [] }],
        },
        participants[1],
      ],
      [
        {
          ...participants[0],
          tasks: [{ taskId: 'task', territory: [], contracts: [], state: 'done' }],
        },
        participants[1],
      ],
      [{ ...participants[0], token: identity.token }, participants[1]],
    ])
      expectSchema(
        'CrossCrewPact',
        { ...pact, terms: { ...pact.terms, participants: invalid } },
        false,
      );
    expectSchema('CrossCrewPact', { ...pact, token: identity.token }, false);
    expectSchema('CrossCrewPact', { ...pact, terms: { ...pact.terms, ownerNeeded: true } }, false);
    expectSchema(
      'CrossCrewPact',
      {
        ...pactIdentity,
        kind: 'partition',
        terms: { reason: 'Split', partitions: [{ runId: 'run-b', territory: ['../escape'] }] },
      },
      false,
    );
  });

  it.each(['pact_propose', 'pact_respond'] as const)(
    'maps %s exactly to its POST endpoint and strict schemas',
    (operation) => {
      const name = `postbox_shared_${operation}`;
      const matching = sharedCatalog.filter((tool) => tool.name === name);
      expect(matching).toHaveLength(1);
      const tool = matching[0]!;
      expect(tool).toMatchObject({
        http: {
          method: 'POST',
          path: `/v1/shared/pacts/${operation === 'pact_propose' ? 'propose' : 'respond'}`,
        },
        inputSchema: {
          $ref: `#/$defs/${operation === 'pact_propose' ? 'PactProposeInput' : 'PactRespondInput'}`,
        },
        outputSchema: { $ref: '#/$defs/CrossCrewPact' },
        deliveryPhase: '059',
      });
      const ajv = new Ajv({ strict: false, validateFormats: false });
      for (const schema of [tool.inputSchema, tool.outputSchema]) {
        expect(ajv.compile({ ...schema, $defs: sharedSchemaDefinitions })).toBeTypeOf('function');
      }
    },
  );

  it('retains the delivery recovery metadata from #198', () => {
    const metadata = {
      deliveryWriteClaims: ['delivery'],
      deliveryWriteClaimMetadata: {
        delivery: { claimedAt: now, attempts: 2, attemptId: 'attempt', verifiedAt: now },
      },
    } satisfies Pick<SharedRunRecord, 'deliveryWriteClaims' | 'deliveryWriteClaimMetadata'>;
    expect(JSON.parse(JSON.stringify(metadata))).toEqual(metadata);
  });
});
