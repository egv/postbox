import { Type, type TSchema } from '@sinclair/typebox';
import { TypeCompiler, TypeCompilerTypeGuardError } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseSharedInput,
  sharedCorrelationId,
  sharedDefinition,
  sharedOperations,
  sharedSchema,
} from '../../src/contracts/shared';
import { compileCheck, conforms } from '../../src/contracts/validation';
import { PostboxError } from '../../src/domain/errors';
import type { SharedOperation } from '../../src/domain/shared';

// TypeBox re-exports Check through a non-configurable getter. Preserve its real
// implementation on a spyable object so request-time traversal can be observed.
vi.mock('@sinclair/typebox/value', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sinclair/typebox/value')>();
  return { ...actual, Value: { ...actual.Value } };
});

const digest = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const token = 't'.repeat(43);
const time = '2026-12-24T00:00:00.000Z';
const envelope = { contractVersion: '1.0', correlationId: 'correlation', requestId: 'request' };
const run = { ...envelope, runId: 'run' };
const session = { ...run, sessionId: 'session', generation: 0 };
const assignment = { ...session, assignmentId: 'assignment', token, processInstanceId: 'process' };
const planning = {
  ...assignment,
  expectedRevision: 0,
  designManifestDigest: digest,
  designReviewReceiptId: 'receipt',
  planningAttempt: 0,
  expectedDesignRegistryRevision: 0,
};
const task = {
  key: 'task',
  title: 'Implement contract',
  description: 'Preserve the accepted payloads',
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
};
const checkResult = {
  target: {
    kind: 'candidate',
    scopeId: 'scope',
    runId: 'run',
    taskId: 'task',
    workAttempt: 0,
    originalProducerMemberId: 'member',
    originalProducerUserId: 'user',
    baseSha: sha,
    commitSha: sha,
    treeSha: sha,
    sourceDigest: digest,
  },
  stage: 'work',
  checkId: 'test',
  profileVersion: '1',
  profileDigest: digest,
  policyDigest: digest,
  inputDigest: digest,
  assignmentGeneration: 0,
  requiredChecksDigest: digest,
  evidenceDigest: digest,
  outcome: 'pass',
  reason: 'verified_pass',
};
const verificationSession = {
  ...run,
  sessionId: 'session',
  sessionGeneration: 0,
  processInstanceId: 'process',
  jobId: digest,
};
const verificationLease = { ...verificationSession, generation: 1, leaseId: 'lease', token };

// Enumerate independently: adding an operation must add a reviewed wire fixture.
const fixtures = {
  admit: { ...envelope, scopeId: 'scope', parentIssueId: '1', parentIssueNumber: 1 },
  plan: { ...planning, tasks: [task] },
  reconcile: run,
  scope_put: {
    ...envelope,
    scopeId: 'scope',
    expectedRevision: 0,
    integrationId: 'integration',
    installationId: '1',
    repositoryId: '2',
    owner: 'owner',
    repository: 'repository',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: 1,
    enabled: true,
    plannerPoolIds: [],
    acceptedDesignReceiptId: 'receipt',
  },
  grant_put: {
    ...envelope,
    scopeId: 'scope',
    poolId: 'pool',
    expectedRevision: 0,
    roles: ['worker'],
    capabilities: [],
    workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'exclusive' }],
    maxConcurrent: 1,
    enabled: true,
  },
  host_register: {
    ...envelope,
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    roles: ['worker'],
    capabilities: [],
    workspaceIds: ['workspace'],
    maxConcurrent: 1,
    runnerType: 'cli',
    provider: 'provider',
  },
  heartbeat: {
    ...envelope,
    scopeId: 'scope',
    sessionId: 'session',
    generation: 0,
    activity: 'working',
  },
  blackboard: { ...envelope, scopeId: 'scope' },
  conflict_report: {
    ...assignment,
    authority: 'review',
    scopeId: 'scope',
    taskId: 'task',
    attempt: 0,
    sourceDigest: digest,
    baseSha: sha,
    reviewedSha: sha,
    integratedSha: sha,
    peerRunId: 'peer-run',
    paths: ['src/shared.ts'],
  },
  pact_propose: {
    ...assignment,
    expectedRevision: 0,
    targetRunId: 'peer',
    proposal: {
      kind: 'partition',
      terms: {
        reason: 'Split scope',
        partitions: [{ runId: 'run', territory: ['src/local'] }],
      },
    },
  },
  pact_respond: {
    ...assignment,
    pactId: 'pact',
    expectedState: 'proposed',
    expectedRound: 1,
    action: 'accept',
  },
  coordination_complete: {
    ...assignment,
    coordinationKind: 'bulletin',
    bulletinBatch: { batchId: 'batch', bulletinIds: ['bulletin'] },
    action: 'no_action',
  },
  status: { contractVersion: '1.0', correlationId: 'correlation', runId: 'run' },
  claim: {
    ...session,
    kind: 'work',
    processInstanceId: 'process',
    invitationMessageId: 'invitation',
    taskId: 'task',
    expectedAttempt: 0,
  },
  lease_renew: {
    ...assignment,
    kind: 'work',
    expectedLeaseRevision: 0,
    renewSequence: 1,
    progressSequence: 0,
    processState: 'running',
    taskId: 'task',
    attempt: 0,
  },
  outcome: {
    ...assignment,
    taskId: 'task',
    attempt: 0,
    outcome: 'failed',
    evidenceDigest: digest,
    note: 'Execution stopped',
  },
  review: {
    ...assignment,
    taskId: 'task',
    attempt: 0,
    sourceDigest: digest,
    evidenceDigest: digest,
    decision: 'SHIP',
    feedback: 'Ready to ship',
  },
  recover: {
    ...run,
    expectedRevision: 0,
    assignmentId: 'assignment',
    proofKind: 'verified_stop',
    proofEvidenceDigest: digest,
    note: 'Stopped',
    expectedLeaseRevision: 0,
  },
  inbox: {
    contractVersion: '1.0',
    correlationId: 'correlation',
    scopeId: 'scope',
    sessionId: 'session',
    generation: 0,
    waitMs: 0,
    limit: 1,
    role: 'worker',
  },
  inbox_ack: {
    ...envelope,
    scopeId: 'scope',
    sessionId: 'session',
    generation: 0,
    messageIds: ['message'],
    role: 'worker',
  },
  change_request: {
    ...run,
    blocker: {
      classification: 'execution_failure',
      reason: 'Unable to continue',
      affectedTaskIds: ['task'],
      evidenceDigest: digest,
    },
  },
  change_decide: {
    ...run,
    changeRequestId: 'change',
    expectedRevision: 0,
    decision: 'approved',
    reason: 'Proceed',
  },
  change_amend: { ...planning, changeRequestId: 'change', newTasks: [task], addDependencies: [] },
  question_ask: {
    ...run,
    question: 'Which public behavior is required?',
    reasonCategory: 'spec_contradiction',
    impactedBoundary: 'Public contract',
  },
  question_sync: run,
  qa_submit: {
    ...assignment,
    attempt: 0,
    reviewedIntegrationSha: sha,
    verdict: 'QA_PASS',
    criteriaChecks: [],
    commandEvidence: [],
    findings: [],
    headSha: sha,
    observedTreeSha: sha,
    worktreeDirty: false,
  },
  verification_inbox: { ...envelope, scopeId: 'scope', sessionId: 'session', sessionGeneration: 0 },
  verification_claim: {
    ...verificationSession,
    scopeId: 'scope',
    expectedEligibilityGeneration: 1,
  },
  verification_renew: { ...verificationLease, expectedLeaseRevision: 0, renewSequence: 1 },
  verification_report: {
    ...verificationLease,
    result: checkResult,
    reprobe: {
      probeDigest: digest,
      probedAt: time,
      expiresAt: time,
      profileDigest: digest,
      inputsDigest: digest,
      status: 'ready',
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      receiptDigest: digest,
    },
    attestation: {
      keyId: 'key',
      algorithm: 'ed25519',
      nonce: 'nonce',
      issuedAt: time,
      executorRef: 'executor',
      sandboxBoundaryId: 'sandbox',
      environmentId: digest,
      inputBundleDigest: digest,
      reprobeReceiptDigest: digest,
      evidenceBundleDigest: digest,
      attestationDigest: digest,
      signature: 'signature',
    },
    evidence: [{ kind: 'log', digests: { stdout: digest } }],
  },
} satisfies Record<SharedOperation, Record<string, unknown>>;

const questionError =
  'Invalid GitHub question. Provide a Class C reason and impacted boundary. Record tactical choices as Class B decisions.';
function expectBadRequest(
  operation: SharedOperation,
  input: unknown,
  message = 'invalid shared request',
) {
  let error: unknown;
  try {
    parseSharedInput(operation, input);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(PostboxError);
  expect(error).toMatchObject({ name: 'PostboxError', code: 'BAD_REQUEST', message });
}
function baseObject(schema: TSchema): TSchema {
  return schema.allOf ? baseObject(schema.allOf[0] as TSchema) : schema;
}
function expectParity(operation: SharedOperation, input: unknown, expected: boolean) {
  const schema = sharedSchema(operation);
  expect(Value.Check(schema, input)).toBe(expected);
  expect(compileCheck(schema)(input)).toBe(expected);
}
afterEach(() => vi.restoreAllMocks());

describe('precompiled shared operation schemas', () => {
  it('covers exactly every shared operation', () => {
    expect(Object.keys(fixtures).sort()).toEqual([...sharedOperations].sort());
  });
  it('keeps publication recovery separate from completed-review assignment authority', () => {
    const recovery: Record<string, unknown> = {
      ...fixtures.conflict_report,
      authority: 'publication_recovery',
    };
    for (const key of ['assignmentId', 'processInstanceId', 'token']) delete recovery[key];
    expectParity('conflict_report', recovery, true);
    expect(parseSharedInput('conflict_report', recovery)).toEqual(recovery);
    for (const key of ['assignmentId', 'processInstanceId', 'token'] as const) {
      const mixed = { ...recovery, [key]: fixtures.conflict_report[key] };
      expectParity('conflict_report', mixed, false);
      expectBadRequest('conflict_report', mixed);
      const incomplete: Record<string, unknown> = { ...fixtures.conflict_report };
      delete incomplete[key];
      expectParity('conflict_report', incomplete, false);
      expectBadRequest('conflict_report', incomplete);
    }
  });
  describe.each(Object.entries(fixtures) as [SharedOperation, Record<string, unknown>][])(
    '%s',
    (operation, fixture) => {
      it('accepts its explicit wire fixture identically without changing the caller', () => {
        const input = structuredClone(fixture);
        expectParity(operation, input, true);
        expect(parseSharedInput(operation, input)).toEqual(fixture);
        expect(input).toEqual(fixture);
      });
      it('rejects omitted required fields, wrong field types, extra properties and nonobjects', () => {
        const schema = baseObject(sharedSchema(operation));
        for (const key of schema.required as string[]) {
          const incomplete = { ...fixture };
          delete incomplete[key];
          expectParity(operation, incomplete, false);
          expectBadRequest(
            operation,
            incomplete,
            operation === 'question_ask' ? questionError : undefined,
          );
        }
        for (const [key, value] of Object.entries(fixture)) {
          expectParity(
            operation,
            { ...fixture, [key]: typeof value === 'string' ? 123 : 'wrong type' },
            false,
          );
        }
        for (const invalid of [null, [], false, 1, 'request', { ...fixture, unexpected: true }]) {
          expectParity(operation, invalid, false);
          expectBadRequest(
            operation,
            invalid,
            operation === 'question_ask' ? questionError : undefined,
          );
        }
      });
      it('preserves ID length boundaries and literal values', () => {
        for (const length of [0, 1, 128, 129]) {
          expectParity(
            operation,
            { ...fixture, correlationId: 'c'.repeat(length) },
            length > 0 && length <= 128,
          );
        }
        expectParity(operation, { ...fixture, contractVersion: '2.0' }, false);
      });
    },
  );
});

describe('compiled schema boundaries and combinations', () => {
  it('compares numeric, collection, uniqueness and nested additional-property boundaries', () => {
    for (const maxConcurrent of [0, 1, 32, 33, 1.5]) {
      expectParity(
        'scope_put',
        { ...fixtures.scope_put, maxConcurrent },
        [1, 32].includes(maxConcurrent),
      );
    }
    for (const waitMs of [-1, 0, 25_000, 25_001]) {
      expectParity('inbox', { ...fixtures.inbox, waitMs }, waitMs >= 0 && waitMs <= 25_000);
    }
    for (const limit of [0, 1, 100, 101]) {
      expectParity('inbox', { ...fixtures.inbox, limit }, limit >= 1 && limit <= 100);
    }
    for (const count of [0, 1, 100, 101]) {
      const tasks = Array.from({ length: count }, (_, index) => ({
        ...task,
        key: `task-${index}`,
      }));
      expectParity('plan', { ...fixtures.plan, tasks }, count > 0 && count <= 100);
    }
    expectParity('plan', { ...fixtures.plan, tasks: [task, task] }, false);
    expectParity('plan', { ...fixtures.plan, tasks: [{ ...task, unexpected: true }] }, false);
    expectParity(
      'inbox_ack',
      { ...fixtures.inbox_ack, messageIds: ['duplicate', 'duplicate'] },
      false,
    );
    expectParity(
      'verification_report',
      { ...fixtures.verification_report, evidence: [{ kind: 'log', digests: {} }] },
      false,
    );
  });
  it('preserves unions, intersections and conditional required/forbidden fields', () => {
    const claim = { ...session, processInstanceId: 'process', invitationMessageId: 'invitation' };
    for (const variant of [
      { kind: 'planning', expectedPlanningAttempt: 0, designReviewReceiptId: 'receipt' },
      { kind: 'work', taskId: 'task', expectedAttempt: 0 },
      { kind: 'review', taskId: 'task', expectedAttempt: 0, expectedSourceDigest: digest },
      { kind: 'qa', expectedAttempt: 0, expectedIntegrationSha: sha },
    ])
      expectParity('claim', { ...claim, ...variant }, true);
    expectParity('claim', { ...claim, kind: 'qa', expectedAttempt: 0 }, false);
    expectParity(
      'claim',
      { ...claim, kind: 'qa', expectedAttempt: 0, expectedIntegrationSha: sha, taskId: 'task' },
      false,
    );
    expectParity('claim', { ...fixtures.claim, kind: 'review' }, false);
    expectParity('blackboard', { ...fixtures.blackboard, sessionId: 'session' }, false);
    expectParity('blackboard', { ...fixtures.blackboard, generation: 0 }, false);
    expectParity(
      'blackboard',
      { ...fixtures.blackboard, sessionId: 'session', generation: 0 },
      true,
    );
    expectParity('grant_put', { ...fixtures.grant_put, roles: [], capabilities: ['qa'] }, true);
    expectParity('grant_put', { ...fixtures.grant_put, roles: [], capabilities: [] }, false);
    expectParity('review', { ...fixtures.review, decision: 'BLOCKED_VERIFICATION' }, false);
    expectParity(
      'review',
      { ...fixtures.review, decision: 'BLOCKED_VERIFICATION', unavailableCheckIds: ['test'] },
      true,
    );
    expectParity(
      'verification_report',
      { ...fixtures.verification_report, result: { ...checkResult, reason: 'assertion_failed' } },
      false,
    );
    expectParity(
      'verification_report',
      { ...fixtures.verification_report, result: { ...checkResult, stage: 'qa' } },
      false,
    );
    expectParity(
      'verification_report',
      {
        ...fixtures.verification_report,
        result: {
          ...checkResult,
          stage: 'qa',
          target: {
            kind: 'integrated_qa',
            scopeId: 'scope',
            runId: 'run',
            qaAttempt: 0,
            integratedCommitSha: sha,
            integratedTreeSha: sha,
          },
        },
      },
      true,
    );
  });
});

describe.each(['plan', 'change_amend'] as const)('%s custom validation', (operation) => {
  const field = operation === 'plan' ? 'tasks' : 'newTasks';
  it('retains Unicode code-point length checks for task titles and contracts', () => {
    const unicode = {
      ...fixtures[operation],
      [field]: [{ ...task, title: '😀'.repeat(200) }],
      contracts: ['😀'.repeat(256)],
    };
    expectParity(operation, unicode, false);
    expect(conforms(sharedSchema(operation), unicode)).toBe(true);
    expect(parseSharedInput(operation, unicode)).toEqual(unicode);
    expectBadRequest(operation, { ...unicode, [field]: [{ ...task, title: '😀'.repeat(201) }] });
    expectBadRequest(operation, { ...unicode, contracts: ['😀'.repeat(257)] });
    for (const text of ['a'.repeat(256), '😀'.repeat(256), '\ud800'.repeat(256)]) {
      expect(
        parseSharedInput(operation, { ...fixtures[operation], contracts: [text] }),
      ).toHaveProperty('contracts', [text]);
    }
  });
  it('normalizes declarations at every level without mutating input', () => {
    const territory = ['./src//feature/', 'src/feature'];
    const relation = { kind: 'partition', targetRunId: 'peer', territory };
    const declarations = { territory, peerRelations: [relation] };
    const input = {
      ...fixtures[operation],
      ...declarations,
      [field]: [{ ...task, ...declarations }],
    };
    const original = structuredClone(input);
    const normalized = {
      territory: ['src/feature'],
      peerRelations: [{ ...relation, territory: ['src/feature'] }],
    };
    expect(parseSharedInput(operation, input)).toEqual({
      ...input,
      ...normalized,
      [field]: [{ ...task, ...normalized }],
    });
    expect(input).toEqual(original);
    for (const invalid of [
      { territory: ['../escape'] },
      { peerRelations: [{ ...relation, territory: ['../escape'] }] },
      { [field]: [{ ...task, territory: ['../escape'] }] },
      { [field]: [{ ...task, peerRelations: [{ ...relation, territory: ['../escape'] }] }] },
    ])
      expectBadRequest(
        operation,
        { ...fixtures[operation], ...invalid },
        'invalid territory prefix',
      );
  });
});

describe('shared custom validation and errors', () => {
  it('validates tactical decisions as code points before trimming each field', () => {
    const decisions = [{ what: '😀'.repeat(512), why: ' reason ', alternative: ' alternative ' }];
    const schema = sharedDefinition('TacticalDecisions');
    expect(Value.Check(schema, decisions)).toBe(false);
    expect(conforms(schema, decisions)).toBe(true);
    const input = { ...fixtures.outcome, decisions };
    expect(parseSharedInput('outcome', input)).toEqual({
      ...input,
      decisions: [{ what: decisions[0]!.what, why: 'reason', alternative: 'alternative' }],
    });
    expect(input.decisions[0]!.why).toBe(' reason ');
    for (const field of ['what', 'why', 'alternative']) {
      for (const value of ['', '   ', '😀'.repeat(513), 1]) {
        expectBadRequest('outcome', {
          ...fixtures.outcome,
          decisions: [{ what: 'what', why: 'why', alternative: 'alternative', [field]: value }],
        });
      }
    }
    for (const invalid of [
      null,
      {},
      [{ what: 'what', why: 'why' }],
      [{ what: 'what', why: 'why', alternative: 'alternative', extra: true }],
      Array.from({ length: 13 }, () => ({ what: 'what', why: 'why', alternative: 'alternative' })),
    ]) {
      expectBadRequest('outcome', { ...fixtures.outcome, decisions: invalid });
    }
    expectBadRequest('outcome', { ...input, token: '' });
    expect(parseSharedInput('outcome', { ...fixtures.outcome, decisions: [] })).toHaveProperty(
      'decisions',
      [],
    );
  });
  it('retains explicit verification policy key validation, including hidden own keys', () => {
    const pin = { profileVersion: '1', profileDigest: digest };
    const valid = {
      ...fixtures.scope_put,
      verificationPolicy: { rules: [], checks: { 'check/unit:v1': pin } },
    };
    expect(parseSharedInput('scope_put', valid)).toBe(valid);
    for (const key of ['__proto__', 'constructor', 'prototype', 'bad key', '', 'x'.repeat(129)]) {
      for (const enumerable of [true, false]) {
        const checks = Object.defineProperty({}, key, { value: pin, enumerable });
        expectBadRequest('scope_put', {
          ...fixtures.scope_put,
          verificationPolicy: { rules: [], checks },
        });
      }
    }
    for (const checks of [null, [], 'invalid']) {
      expectBadRequest('scope_put', {
        ...fixtures.scope_put,
        verificationPolicy: { rules: [], checks },
      });
    }
  });
  it('retains the exact question guidance', () => {
    expectBadRequest(
      'question_ask',
      { ...fixtures.question_ask, reasonCategory: 'tactical' },
      questionError,
    );
  });
  it('preserves correlation ID acceptance without coercion or trimming', () => {
    const schema = sharedDefinition('Id');
    for (const value of [
      undefined,
      null,
      0,
      true,
      [],
      {},
      '',
      ' ',
      'id',
      'x'.repeat(128),
      'x'.repeat(129),
      '😀'.repeat(64),
      '😀'.repeat(65),
    ]) {
      const valid = typeof value === 'string' && Value.Check(schema, value);
      expect(compileCheck(schema)(value)).toBe(Value.Check(schema, value));
      expect(sharedCorrelationId(value)).toBe(valid ? value : undefined);
    }
  });
});

describe('validator compilation lifecycle', () => {
  it('caches supported checks by schema identity without request-time Value.Check', () => {
    const schema = Type.Object(
      { value: Type.Integer({ minimum: 0 }) },
      { additionalProperties: false },
    );
    const compile = vi.spyOn(TypeCompiler, 'Compile');
    const fallback = vi.spyOn(Value, 'Check');
    const check = compileCheck(schema);
    for (let index = 0; index < 3; index++) {
      expect(compileCheck(schema)).toBe(check);
      expect(check({ value: index })).toBe(true);
      expect(check({ value: -1 })).toBe(false);
    }
    expect(compile).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });
  it('caches an unsupported-schema fallback and preserves Value.Check results', () => {
    // TypeBox can check this object, but the compiler rejects control-character property names.
    const schema = Type.Object({ ['line\nbreak']: Type.String() }, { additionalProperties: false });
    expect(() => TypeCompiler.Compile(schema)).toThrow(TypeCompilerTypeGuardError);
    const samples = [
      { ['line\nbreak']: 'valid' },
      { ['line\nbreak']: 42 },
      {},
      { ['line\nbreak']: 'valid', extra: true },
    ];
    const expected = samples.map((value) => Value.Check(schema, value));
    const compile = vi.spyOn(TypeCompiler, 'Compile');
    const fallback = vi.spyOn(Value, 'Check');
    const check = compileCheck(schema);
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(compileCheck(schema)).toBe(check);
      samples.forEach((value, index) => expect(check(value)).toBe(expected[index]));
    }
    expect(compile).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(samples.length * 2);
  });
  it('propagates unexpected compiler failures instead of silently falling back', () => {
    const schema = Type.String();
    const failure = new Error('compiler unavailable');
    vi.spyOn(TypeCompiler, 'Compile').mockImplementationOnce(() => {
      throw failure;
    });
    const fallback = vi.spyOn(Value, 'Check');
    expect(() => compileCheck(schema)).toThrow(failure);
    expect(fallback).not.toHaveBeenCalled();
  });
  it('precompiles every operation and the correlation ID once on module load and reuses them', async () => {
    vi.resetModules();
    const compile = vi.spyOn(TypeCompiler, 'Compile');
    const fresh = await import('../../src/contracts/shared');
    expect(compile).toHaveBeenCalledTimes(sharedOperations.length + 1);
    const compiledSchemas = compile.mock.calls.map(([schema]) => schema);
    for (const operation of sharedOperations) {
      expect(
        compiledSchemas.filter((schema) => schema === fresh.sharedSchema(operation)),
      ).toHaveLength(1);
    }
    const fallback = vi.spyOn(Value, 'Check');
    for (let repeat = 0; repeat < 2; repeat++) {
      for (const operation of sharedOperations) {
        expect(fresh.parseSharedInput(operation, fixtures[operation])).toEqual(fixtures[operation]);
        expect(() => fresh.parseSharedInput(operation, {})).toThrow();
      }
      expect(
        fresh.parseSharedInput('outcome', {
          ...fixtures.outcome,
          decisions: [{ what: 'what', why: 'why', alternative: 'alternative' }],
        }),
      ).toHaveProperty('decisions');
      expect(fresh.sharedCorrelationId('correlation')).toBe('correlation');
      expect(fresh.sharedCorrelationId('')).toBeUndefined();
    }
    expect(compile).toHaveBeenCalledTimes(sharedOperations.length + 1);
    expect(fallback).not.toHaveBeenCalled();
  });
});
