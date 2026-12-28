import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  parseSharedInput,
  sharedCatalog,
  sharedDefinition,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared';
import { compileCheck, conforms } from '../../src/contracts/validation';
import type {
  SharedBulletinBatchIdentity,
  SharedCoordinationCompleteInput,
  SharedCoordinationCompletionReceipt,
  SharedOperation,
} from '../../src/domain/shared';

const now = '2026-12-28T12:00:00.000Z';
const execution = {
  runId: 'run',
  sessionId: 'session',
  generation: 0,
  processInstanceId: 'process',
};
const envelope = {
  contractVersion: '1.0',
  correlationId: 'correlation',
  requestId: 'request',
} as const;
const lease = { ...execution, assignmentId: 'assignment', token: 't'.repeat(43) };
const bulletinBatch = {
  batchId: 'batch',
  bulletinIds: ['bulletin-a', 'bulletin-b'],
} as const satisfies SharedBulletinBatchIdentity;
const bulletin = { coordinationKind: 'bulletin', bulletinBatch } as const;
const pact = { pactId: 'pact', pactRound: 1 };
const claim = {
  ...envelope,
  ...execution,
  kind: 'coordination',
  invitationMessageId: 'invitation',
};
const renewal = {
  ...envelope,
  ...lease,
  kind: 'coordination',
  expectedLeaseRevision: 0,
  renewSequence: 1,
  progressSequence: 0,
  processState: 'running',
};
const summary = {
  ...execution,
  workspaceId: 'workspace',
  assignmentId: 'assignment',
  kind: 'coordination',
  memberId: 'member',
  sessionId: 'session',
  generation: 0,
  state: 'active',
  leaseExpiresAt: now,
  leaseRevision: 0,
};
const assignment = {
  ...lease,
  kind: 'coordination',
  scopeId: 'scope',
  memberId: 'member',
  workspaceId: 'workspace',
  leaseExpiresAt: now,
  context: 'Inspect the claimed milestone batch',
  artifacts: [],
  leaseRevision: 0,
  progressSequence: 0,
  noProgressDeadlineAt: now,
  continuousDeadlineAt: now,
  renewBy: now,
  projectBlackboard: { scopeId: 'scope', generatedAt: now, entries: [] },
};
const notice = {
  messageId: 'invitation',
  correlationId: 'correlation',
  scopeId: 'scope',
  runId: 'run',
  summary: 'Peer milestones',
  createdAt: now,
};
const completion = {
  ...envelope,
  ...lease,
  ...bulletin,
  action: 'no_action',
} satisfies SharedCoordinationCompleteInput;
const receipt = {
  ...execution,
  assignmentId: 'assignment',
  ...bulletin,
  action: 'no_action',
  completedAt: now,
  replayed: false,
} satisfies SharedCoordinationCompletionReceipt;

function check(name: string, value: unknown, valid: boolean) {
  const schema = sharedDefinition(name);
  expect(conforms(schema, value, true), `${name}: resolved JSON schema`).toBe(valid);
  expect(Value.Check(schema, value), `${name}: TypeBox`).toBe(valid);
  expect(compileCheck(schema)(value), `${name}: compiled TypeBox`).toBe(valid);
  expect(
    conforms(Type.Unsafe({ $ref: `#/$defs/${name}`, $defs: sharedSchemaDefinitions }), value, true),
    `${name}: catalog JSON schema`,
  ).toBe(valid);
}
function bad(operation: SharedOperation, value: unknown) {
  expect(() => parseSharedInput(operation, value)).toThrowError(
    expect.objectContaining({ code: 'BAD_REQUEST' }),
  );
}

const surfaces = [
  ['ClaimInput', { ...claim, ...bulletin }, { ...claim, pactId: 'pact', expectedPactRound: 1 }],
  ['LeaseRenewInput', { ...renewal, ...bulletin }, { ...renewal, ...pact }],
  ['LeaseSummary', { ...summary, ...bulletin }, { ...summary, ...pact }],
  [
    'BusEnvelope',
    { ...notice, kind: 'coordination_request', ...bulletin },
    { ...notice, kind: 'coordination_request', ...pact },
  ],
  [
    'BusEnvelope',
    {
      ...notice,
      kind: 'coordination_assigned',
      assignmentKind: 'coordination',
      assignmentId: 'assignment',
      generation: 0,
      ...bulletin,
    },
    {
      ...notice,
      kind: 'coordination_assigned',
      assignmentKind: 'coordination',
      assignmentId: 'assignment',
      generation: 0,
      ...pact,
    },
  ],
  [
    'BusEnvelope',
    {
      ...notice,
      kind: 'assignment_fenced',
      assignmentKind: 'coordination',
      assignmentId: 'assignment',
      generation: 0,
      ...bulletin,
    },
    {
      ...notice,
      kind: 'assignment_fenced',
      assignmentKind: 'coordination',
      assignmentId: 'assignment',
      generation: 0,
      ...pact,
    },
  ],
] as const;

describe('059 bulletin batch identities', () => {
  it('pins the claimed batch and membership as readonly contract data', () => {
    expectTypeOf<SharedBulletinBatchIdentity>().toEqualTypeOf<{
      readonly batchId: string;
      readonly bulletinIds: readonly string[];
    }>();
    expectTypeOf<
      SharedCoordinationCompleteInput['bulletinBatch']
    >().toEqualTypeOf<SharedBulletinBatchIdentity>();
    check('BulletinBatchIdentity', bulletinBatch, true);
    check(
      'BulletinBatchIdentity',
      {
        batchId: 'batch',
        bulletinIds: Array.from({ length: 32 }, (_, i) => `bulletin-${i}`),
      },
      true,
    );
  });
  it.each(surfaces)(
    'separates bulletin and legacy pact identities in %s',
    (name, batchValue, pactValue) => {
      check(name, batchValue, true);
      check(name, pactValue, true);
      check(name, { ...pactValue, coordinationKind: 'pact' }, true);
      check(name, { ...batchValue, ...pact }, false);
      check(name, { ...pactValue, ...bulletin }, false);
      check(name, { ...batchValue, coordinationKind: 'pact' }, false);
      check(name, { ...pactValue, coordinationKind: 'bulletin' }, false);
      const implicitBatch: Record<string, unknown> = { ...batchValue };
      delete implicitBatch.coordinationKind;
      check(name, implicitBatch, false);
    },
  );

  it('accepts bulletin assignment views without a pact snapshot', () => {
    check('CoordinationAssignment', { ...assignment, ...bulletin }, true);
    check('AssignmentView', { ...assignment, ...bulletin }, true);
    check('CoordinationAssignment', { ...assignment, ...bulletin, ...pact }, false);
    check('CoordinationAssignment', { ...assignment, ...bulletin, pact: {} }, false);
  });

  it('preserves implicit and explicit pact assignment views with their required snapshot', () => {
    const snapshot = {
      pactId: 'pact',
      tenantId: 'tenant',
      scopeId: 'scope',
      proposerRunId: 'peer',
      targetRunId: 'run',
      arbiterMode: 'hybrid',
      state: 'proposed',
      round: 1,
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
      kind: 'shared_contract',
      terms: { reason: 'Shared interface', contracts: ['Billing.record'] },
    };
    for (const binding of [pact, { ...pact, coordinationKind: 'pact' }]) {
      check('CoordinationAssignment', { ...assignment, ...binding, pact: snapshot }, true);
      check('AssignmentView', { ...assignment, ...binding, pact: snapshot }, true);
      check('CoordinationAssignment', { ...assignment, ...binding }, false);
      check(
        'CoordinationAssignment',
        { ...assignment, ...binding, pact: snapshot, bulletinBatch },
        false,
      );
    }
  });

  it('preserves accepted claim and renewal payloads without adding defaults or mutating input', () => {
    for (const [operation, input] of [
      ['claim', { ...claim, ...bulletin }],
      ['claim', { ...claim, pactId: 'pact', expectedPactRound: 1 }],
      ['lease_renew', { ...renewal, ...bulletin }],
      ['lease_renew', { ...renewal, ...pact }],
    ] as const) {
      const original = structuredClone(input);
      expect(parseSharedInput(operation, input)).toStrictEqual(original);
      expect(input).toStrictEqual(original);
    }
  });

  it.each([
    undefined,
    null,
    {},
    { batchId: 'batch' },
    { bulletinIds: ['b'] },
    { ...bulletinBatch, batchId: '' },
    { ...bulletinBatch, bulletinIds: [] },
    { ...bulletinBatch, bulletinIds: ['b', 'b'] },
    { ...bulletinBatch, bulletinIds: [1] },
    { ...bulletinBatch, bulletinIds: [''] },
    { ...bulletinBatch, extra: true },
    { ...bulletinBatch, bulletinIds: Array.from({ length: 33 }, (_, i) => `b-${i}`) },
  ])('rejects malformed or unbounded batch identities: %j', (invalid) => {
    check('BulletinBatchIdentity', invalid, false);
    bad('claim', { ...claim, ...bulletin, bulletinBatch: invalid });
    bad('lease_renew', { ...renewal, ...bulletin, bulletinBatch: invalid });
    bad('coordination_complete', { ...completion, bulletinBatch: invalid });
  });

  it('keeps task, planning, and QA bindings outside bulletin coordination', () => {
    for (const patch of [
      { taskId: 'task' },
      { expectedAttempt: 0 },
      { expectedPlanningAttempt: 0 },
      { designReviewReceiptId: 'receipt' },
      { expectedIntegrationSha: 'a'.repeat(40) },
      { expectedPactRound: 1 },
    ])
      bad('claim', { ...claim, ...bulletin, ...patch });
    for (const patch of [
      { taskId: 'task' },
      { attempt: 0 },
      { planningAttempt: 0 },
      { expectedIntegrationSha: 'a'.repeat(40) },
      { pactRound: 1 },
      { processState: 'waiting' },
    ])
      bad('lease_renew', { ...renewal, ...bulletin, ...patch });
  });
});

describe('059 bulletin completion contract', () => {
  it('accepts only authority-free no_action for a bulletin Planner', () => {
    check('PlannerBulletinResponse', { action: 'no_action' }, true);
    check('PlannerPactResponse', { action: 'no_action' }, false);
    bad('pact_respond', {
      ...envelope,
      ...lease,
      pactId: 'pact',
      expectedState: 'proposed',
      expectedRound: 1,
      action: 'no_action',
    });
    for (const value of [
      { action: 'accept' },
      { action: 'reject' },
      { action: 'counter' },
      { action: 'escalate' },
      { action: 'no_action', ...bulletin },
      { action: 'no_action', reason: 'Done' },
      completion,
    ])
      check('PlannerBulletinResponse', value, false);
  });

  it('accepts the fenced completion request and receipt', () => {
    check('CoordinationCompleteInput', completion, true);
    expect(parseSharedInput('coordination_complete', completion)).toStrictEqual(completion);
    check('CoordinationCompletionReceipt', receipt, true);
    check('CoordinationCompletionReceipt', { ...receipt, replayed: true }, true);
    check('CoordinationCompletionReceipt', { ...receipt, token: lease.token }, false);
    check('CoordinationCompletionReceipt', { ...receipt, ...pact }, false);
  });

  it('requires a complete receipt for exactly one bulletin batch', () => {
    for (const field of Object.keys(receipt)) {
      const incomplete: Record<string, unknown> = { ...receipt };
      delete incomplete[field];
      check('CoordinationCompletionReceipt', incomplete, false);
    }
    for (const patch of [
      { completedAt: 0 },
      { completedAt: '' },
      { replayed: 'true' },
      { coordinationKind: 'pact' },
      { action: 'accept' },
      { bulletinBatch: { ...bulletinBatch, bulletinIds: [] } },
      { sessionId: '' },
      { generation: -1 },
      { taskId: 'task' },
    ])
      check('CoordinationCompletionReceipt', { ...receipt, ...patch }, false);
  });

  it('requires every envelope, execution, assignment, batch and action field', () => {
    for (const field of Object.keys(completion)) {
      const input: Record<string, unknown> = { ...completion };
      delete input[field];
      bad('coordination_complete', input);
    }
    for (const patch of [
      { contractVersion: '2.0' },
      { correlationId: '' },
      { requestId: '' },
      { runId: '' },
      { sessionId: '' },
      { generation: -1 },
      { generation: 0.5 },
      { processInstanceId: '' },
      { assignmentId: '' },
      { token: 'short' },
      { coordinationKind: 'pact' },
      { action: 'accept' },
      pact,
      { taskId: 'task' },
      { expectedRevision: 0 },
      { unexpected: true },
    ]) {
      check('CoordinationCompleteInput', { ...completion, ...patch }, false);
      bad('coordination_complete', { ...completion, ...patch });
    }
    for (const input of [null, [], 'complete']) bad('coordination_complete', input);
  });

  it('publishes exactly one MCP/POST contract through sharedCatalog', () => {
    const tools = sharedCatalog.filter(
      ({ name }) => name === 'postbox_shared_coordination_complete',
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      http: { method: 'POST', path: '/v1/shared/coordination/complete' },
      inputSchema: { $ref: '#/$defs/CoordinationCompleteInput' },
      outputSchema: { $ref: '#/$defs/CoordinationCompletionReceipt' },
      deliveryPhase: '059',
    });
  });
});
