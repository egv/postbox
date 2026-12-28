import Ajv from 'ajv';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  parseSharedInput,
  sharedCatalog,
  sharedDefinition,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared';
import { deflateRawSync } from 'node:zlib';
import { conforms } from '../../src/contracts/validation';
import {
  POSTBOX_C3_RESUME_PREFIX,
  POSTBOX_C3_RESUME_Z_PREFIX,
  POSTBOX_C3_WORK_CHECKS_PREFIX,
  POSTBOX_C3_WORK_CHECKS_Z_PREFIX,
  encodeC3ResumeHeader,
  encodeC3WorkChecksHeader,
  hasC3ResumeHeader,
  hasC3WorkChecksHeader,
  parseC3ResumeContext,
  parseC3WorkChecksContext,
} from '../../src/services/shared';
import {
  ASSERTION_FAILURE_REASONS,
  PASS_VERIFICATION_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
} from '../../src/domain/verification';

const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);
const shaC = 'c'.repeat(40);
const digest1 = '1'.repeat(64);
const digest2 = '2'.repeat(64);
const digest3 = '3'.repeat(64);
const digest4 = '4'.repeat(64);
const digest5 = '5'.repeat(64);
const digest6 = '6'.repeat(64);
const token = 'T'.repeat(43);
const isoTime = '2026-12-21T00:00:00.000Z';

const rawAjv = new Ajv({
  strict: false,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false,
  validateFormats: false,
});
rawAjv.addSchema({ $id: 'urn:test:shared', $defs: sharedSchemaDefinitions });

function rawAjvCheck(name: string, value: unknown): boolean {
  const validate = rawAjv.getSchema(`urn:test:shared#/$defs/${name}`);
  if (!validate) throw new Error(`missing raw Ajv schema for ${name}`);
  const result = validate(value);
  if (typeof result !== 'boolean') throw new Error('expected synchronous Ajv validation');
  return result;
}

function candidateIdentity() {
  return {
    kind: 'candidate',
    scopeId: 'scope-1',
    runId: 'run-1',
    taskId: 'task-1',
    workAttempt: 0,
    originalProducerMemberId: 'member-1',
    originalProducerUserId: 'user-1',
    baseSha: shaA,
    commitSha: shaB,
    treeSha: shaC,
    sourceDigest: digest1,
  };
}

function qaIdentity() {
  return {
    kind: 'integrated_qa',
    scopeId: 'scope-1',
    runId: 'run-1',
    qaAttempt: 1,
    integratedCommitSha: shaB,
    integratedTreeSha: shaC,
  };
}

function checkInput(
  target: Record<string, unknown> = candidateIdentity(),
  stage: string = target.kind === 'integrated_qa' ? 'qa' : 'work',
) {
  return {
    target,
    stage,
    checkId: 'check-alpha',
    profileVersion: '1.0.0',
    profileDigest: digest2,
    policyDigest: digest3,
    inputDigest: digest4,
    assignmentGeneration: 2,
    requiredChecksDigest: digest5,
  };
}

function checkResult(overrides: Record<string, unknown> = {}) {
  return {
    ...checkInput(),
    evidenceDigest: digest6,
    outcome: 'pass',
    reason: 'verified_pass',
    ...overrides,
  };
}

function envelope(requestId = 'req-1') {
  return {
    contractVersion: '1.0',
    correlationId: 'corr-1',
    requestId,
  };
}

function outcomeBase(overrides: Record<string, unknown> = {}) {
  return {
    ...envelope('req-outcome'),
    runId: 'run-1',
    sessionId: 'session-1',
    generation: 0,
    processInstanceId: 'proc-1',
    taskId: 'task-1',
    assignmentId: 'assign-1',
    attempt: 0,
    token,
    outcome: 'completed',
    sourceDigest: digest1,
    evidenceDigest: digest2,
    checks: [{ name: 'legacy-check', status: 'pass', evidenceDigest: digest3 }],
    artifacts: [
      {
        uri: 'https://example.com/artifact',
        digest: digest4,
        shareWithTaskIds: [],
        kind: 'evidence',
      },
    ],
    ...overrides,
  };
}

function reviewBase(overrides: Record<string, unknown> = {}) {
  return {
    ...envelope('req-review'),
    runId: 'run-1',
    sessionId: 'session-1',
    generation: 0,
    processInstanceId: 'proc-1',
    taskId: 'task-1',
    assignmentId: 'assign-2',
    attempt: 0,
    token,
    sourceDigest: digest1,
    evidenceDigest: digest2,
    decision: 'SHIP',
    feedback: 'Looks good',
    ...overrides,
  };
}

function qaBase(overrides: Record<string, unknown> = {}) {
  return {
    ...envelope('req-qa'),
    runId: 'run-1',
    attempt: 0,
    reviewedIntegrationSha: shaA,
    verdict: 'QA_PASS',
    criteriaChecks: [{ criterion: 'works', passed: true }],
    commandEvidence: [{ command: 'run-check', exitCode: 0 }],
    findings: [],
    sessionId: 'session-qa',
    generation: 0,
    processInstanceId: 'proc-qa',
    assignmentId: 'assign-qa',
    token,
    headSha: shaA,
    observedTreeSha: shaB,
    worktreeDirty: false,
    ...overrides,
  };
}

function expectValid(name: string, value: unknown) {
  const schema = sharedDefinition(name);
  expect(JSON.stringify(schema)).not.toContain('"$ref"');
  expect(Value.Check(schema, value)).toBe(true);
  expect(conforms(schema, value)).toBe(true);
  expect(rawAjvCheck(name, value)).toBe(true);
}

function expectInvalid(name: string, value: unknown) {
  const schema = sharedDefinition(name);
  expect(Value.Check(schema, value)).toBe(false);
  expect(conforms(schema, value)).toBe(false);
  expect(rawAjvCheck(name, value)).toBe(false);
}

function omit<T extends Record<string, unknown>>(value: T, key: string): Record<string, unknown> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

describe('verification shared contracts (A2)', () => {
  it('rejects missing pins and unknown verification reasons while old shared payloads still validate', () => {
    expectValid('VerificationCheckResult', checkResult());

    expectInvalid('VerificationCheckResult', omit(checkResult(), 'requiredChecksDigest'));
    expectInvalid('VerificationCheckResult', omit(checkResult(), 'policyDigest'));
    expectInvalid('VerificationCheckResult', omit(checkResult(), 'evidenceDigest'));
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'unavailable', reason: 'not_a_real_reason' }),
    );
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'skipped', reason: 'dependency_unavailable' }),
    );

    expectValid('Check', {
      name: 'legacy-check',
      status: 'pass',
      evidenceDigest: digest1,
    });
    expectValid('OutcomeInput', outcomeBase());
  });

  it('rejects contradictory opt-in verification results on Check, OutcomeInput, ReviewInput, and QaSubmitInput', () => {
    const workPass = checkResult({ stage: 'work', outcome: 'pass', reason: 'verified_pass' });
    const workFail = checkResult({
      stage: 'work',
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
    });
    const workUnavail = checkResult({
      stage: 'work',
      outcome: 'unavailable',
      reason: 'dependency_unavailable',
    });
    const workUnknown = checkResult({
      stage: 'work',
      outcome: 'unknown',
      reason: 'unknown_outcome',
    });

    const reviewPass = checkResult({ stage: 'review', outcome: 'pass', reason: 'verified_pass' });
    const reviewFail = checkResult({
      stage: 'review',
      outcome: 'assertion_failure',
      reason: 'assertion_failed',
    });
    const reviewUnavail = checkResult({
      stage: 'review',
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
    });
    const reviewUnknown = checkResult({
      stage: 'review',
      outcome: 'unknown',
      reason: 'missing_evidence',
    });

    const qaPass = checkResult({
      target: qaIdentity(),
      stage: 'qa',
      outcome: 'pass',
      reason: 'verified_pass',
    });
    const qaFail = checkResult({
      target: qaIdentity(),
      stage: 'qa',
      outcome: 'assertion_failure',
      reason: 'contract_or_output_mismatch',
    });
    const qaUnavail = checkResult({
      target: qaIdentity(),
      stage: 'qa',
      outcome: 'unavailable',
      reason: 'execution_timed_out',
    });
    const qaUnknown = checkResult({
      target: qaIdentity(),
      stage: 'qa',
      outcome: 'unknown',
      reason: 'mixed_observations',
    });

    // Check status vs verification outcome
    expectValid('Check', {
      name: 'c1',
      status: 'pass',
      evidenceDigest: digest6,
      verification: workPass,
    });
    expectValid('Check', {
      name: 'c1',
      status: 'fail',
      evidenceDigest: digest6,
      verification: workFail,
    });
    expectValid('Check', {
      name: 'c1',
      status: 'pending',
      evidenceDigest: digest6,
      verification: workUnavail,
    });
    expectValid('Check', {
      name: 'c1',
      status: 'pending',
      evidenceDigest: digest6,
      verification: workUnknown,
    });
    for (const bad of [workFail, workUnavail, workUnknown]) {
      expectInvalid('Check', {
        name: 'c1',
        status: 'pass',
        evidenceDigest: digest6,
        verification: bad,
      });
    }
    for (const bad of [workPass, workUnavail, workUnknown]) {
      expectInvalid('Check', {
        name: 'c1',
        status: 'fail',
        evidenceDigest: digest6,
        verification: bad,
      });
    }
    for (const bad of [workPass, workFail]) {
      expectInvalid('Check', {
        name: 'c1',
        status: 'pending',
        evidenceDigest: digest6,
        verification: bad,
      });
    }

    // OutcomeInput via schema + parseSharedInput
    expectValid(
      'OutcomeInput',
      outcomeBase({
        checks: [{ name: 'c1', status: 'pass', evidenceDigest: digest6, verification: workPass }],
        requiredChecksDigest: digest5,
        verificationResults: [workPass],
      }),
    );
    expectValid(
      'OutcomeInput',
      outcomeBase({
        outcome: 'failed',
        note: 'failed check',
        checks: [{ name: 'c1', status: 'fail', evidenceDigest: digest6, verification: workFail }],
        requiredChecksDigest: digest5,
        verificationResults: [workFail],
      }),
    );
    for (const badResults of [
      [],
      [workFail],
      [workUnavail],
      [workUnknown],
      [workPass, workFail],
      [workPass, workUnavail],
      [workPass, workUnknown],
      [reviewPass],
    ]) {
      const payload = outcomeBase({
        requiredChecksDigest: digest5,
        verificationResults: badResults,
      });
      expectInvalid('OutcomeInput', payload);
      expect(() => parseSharedInput('outcome', payload)).toThrow();
    }
    const completedWithBadCheck = outcomeBase({
      checks: [{ name: 'c1', status: 'fail', evidenceDigest: digest6, verification: workFail }],
    });
    expectInvalid('OutcomeInput', completedWithBadCheck);
    expect(() => parseSharedInput('outcome', completedWithBadCheck)).toThrow();

    const completedWithReviewCheck = outcomeBase({
      checks: [{ name: 'c1', status: 'pass', evidenceDigest: digest6, verification: reviewPass }],
    });
    expectInvalid('OutcomeInput', completedWithReviewCheck);
    expect(() => parseSharedInput('outcome', completedWithReviewCheck)).toThrow();

    // ReviewInput via schema + parseSharedInput
    expectValid(
      'ReviewInput',
      reviewBase({
        decision: 'SHIP',
        requiredChecksDigest: digest5,
        verificationResults: [reviewPass],
      }),
    );
    expectValid(
      'ReviewInput',
      reviewBase({
        decision: 'NEEDS_WORK',
        requiredChecksDigest: digest5,
        verificationResults: [reviewFail],
      }),
    );
    for (const badResults of [
      [],
      [reviewFail],
      [reviewUnavail],
      [reviewUnknown],
      [reviewPass, reviewFail],
      [reviewPass, reviewUnavail],
      [reviewPass, reviewUnknown],
      [workPass],
    ]) {
      const payload = reviewBase({
        decision: 'SHIP',
        requiredChecksDigest: digest5,
        verificationResults: badResults,
      });
      expectInvalid('ReviewInput', payload);
      expect(() => parseSharedInput('review', payload)).toThrow();
    }

    // QaSubmitInput via schema + parseSharedInput
    expectValid(
      'QaSubmitInput',
      qaBase({
        verdict: 'QA_PASS',
        requiredChecksDigest: digest5,
        verificationResults: [qaPass],
      }),
    );
    expectValid(
      'QaSubmitInput',
      qaBase({
        verdict: 'QA_FAIL',
        requiredChecksDigest: digest5,
        verificationResults: [qaFail],
      }),
    );
    for (const badResults of [
      [],
      [qaFail],
      [qaUnavail],
      [qaUnknown],
      [qaPass, qaFail],
      [qaPass, qaUnavail],
      [qaPass, qaUnknown],
      [workPass],
    ]) {
      const payload = qaBase({
        verdict: 'QA_PASS',
        requiredChecksDigest: digest5,
        verificationResults: badResults,
      });
      expectInvalid('QaSubmitInput', payload);
      expect(() => parseSharedInput('qa_submit', payload)).toThrow();
    }
  });

  it('exposes the 30-tool shared catalog and defines all A2 schema symbols', () => {
    // 21 original shared tools, blackboard, 4 verification tools, 2 pact tools, bulletin completion, and conflict reporting.
    expect(sharedCatalog).toHaveLength(30);
    expect(sharedCatalog.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'postbox_shared_pact_propose',
        'postbox_shared_pact_respond',
        'postbox_shared_coordination_complete',
        'postbox_shared_conflict_report',
      ]),
    );
    for (const name of [
      'VerificationStage',
      'VerificationCandidateIdentity',
      'VerificationQaIdentity',
      'VerificationTargetIdentity',
      'VerificationRequiredCheck',
      'VerificationRequiredChecksPin',
      'VerificationCheckInput',
      'VerificationCheckResult',
      'VerificationCandidateReceipt',
    ]) {
      expect(sharedSchemaDefinitions[name]).toBeDefined();
      expect(JSON.stringify(sharedDefinition(name))).not.toContain('"$ref"');
    }
  });

  it('validates candidate and integrated QA identities and rejects missing or cross-kind fields', () => {
    expectValid('VerificationCandidateIdentity', candidateIdentity());
    expectValid('VerificationQaIdentity', qaIdentity());
    expectValid('VerificationTargetIdentity', candidateIdentity());
    expectValid('VerificationTargetIdentity', qaIdentity());

    for (const field of [
      'kind',
      'scopeId',
      'runId',
      'taskId',
      'workAttempt',
      'originalProducerMemberId',
      'originalProducerUserId',
      'baseSha',
      'commitSha',
      'treeSha',
      'sourceDigest',
    ]) {
      expectInvalid('VerificationCandidateIdentity', omit(candidateIdentity(), field));
      expectInvalid('VerificationTargetIdentity', omit(candidateIdentity(), field));
    }

    for (const field of [
      'kind',
      'scopeId',
      'runId',
      'qaAttempt',
      'integratedCommitSha',
      'integratedTreeSha',
    ]) {
      expectInvalid('VerificationQaIdentity', omit(qaIdentity(), field));
      expectInvalid('VerificationTargetIdentity', omit(qaIdentity(), field));
    }

    expectInvalid('VerificationTargetIdentity', {
      ...candidateIdentity(),
      qaAttempt: 1,
    });
    expectInvalid('VerificationTargetIdentity', {
      ...qaIdentity(),
      taskId: 'task-1',
    });
    expectInvalid('VerificationCandidateIdentity', {
      ...candidateIdentity(),
      extraField: 'nope',
    });
    expectInvalid('VerificationQaIdentity', {
      ...qaIdentity(),
      extraField: 'nope',
    });
    expectInvalid('VerificationCandidateIdentity', {
      ...candidateIdentity(),
      workAttempt: -1,
    });
    expectInvalid('VerificationCandidateIdentity', {
      ...candidateIdentity(),
      baseSha: 'not-a-sha',
    });
  });

  it('validates opaque required checks pins and rejects duplicates or extra properties', () => {
    const reqCheck = {
      checkId: 'opaque-check-1',
      stage: 'review',
      profileVersion: '2026.1',
      profileDigest: digest2,
    };
    expectValid('VerificationRequiredCheck', reqCheck);
    expectValid('VerificationRequiredChecksPin', {
      requiredChecks: [reqCheck],
      requiredChecksDigest: digest5,
    });

    expectInvalid('VerificationRequiredCheck', omit(reqCheck, 'profileDigest'));
    expectInvalid('VerificationRequiredCheck', { ...reqCheck, stage: 'deploy' });
    expectInvalid('VerificationRequiredCheck', { ...reqCheck, extra: true });
    expectInvalid('VerificationRequiredChecksPin', {
      requiredChecks: [reqCheck, reqCheck],
      requiredChecksDigest: digest5,
    });
    expectInvalid('VerificationRequiredChecksPin', {
      requiredChecks: [reqCheck],
    });
  });

  it('binds stage ownership to target kind and validates VerificationCheckInput and VerificationCheckResult', () => {
    expectValid('VerificationCheckInput', checkInput(candidateIdentity(), 'work'));
    expectValid('VerificationCheckInput', checkInput(candidateIdentity(), 'review'));
    expectValid('VerificationCheckInput', checkInput(qaIdentity(), 'qa'));

    expectValid(
      'VerificationCheckResult',
      checkResult({ target: candidateIdentity(), stage: 'work' }),
    );
    expectValid(
      'VerificationCheckResult',
      checkResult({ target: candidateIdentity(), stage: 'review' }),
    );
    expectValid('VerificationCheckResult', checkResult({ target: qaIdentity(), stage: 'qa' }));

    // Cross-stage / target ownership violations must fail closed
    expectInvalid('VerificationCheckInput', checkInput(qaIdentity(), 'work'));
    expectInvalid('VerificationCheckInput', checkInput(qaIdentity(), 'review'));
    expectInvalid('VerificationCheckInput', checkInput(candidateIdentity(), 'qa'));
    expectInvalid('VerificationCheckResult', checkResult({ target: qaIdentity(), stage: 'work' }));
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ target: qaIdentity(), stage: 'review' }),
    );
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ target: candidateIdentity(), stage: 'qa' }),
    );

    for (const field of [
      'target',
      'stage',
      'checkId',
      'profileVersion',
      'profileDigest',
      'policyDigest',
      'inputDigest',
      'assignmentGeneration',
      'requiredChecksDigest',
    ]) {
      expectInvalid('VerificationCheckInput', omit(checkInput(), field));
      expectInvalid('VerificationCheckResult', omit(checkResult(), field));
    }

    expectInvalid('VerificationCheckInput', { ...checkInput(), assignmentGeneration: -1 });
    expectInvalid('VerificationCheckInput', { ...checkInput(), stage: 'publish' });
    expectInvalid('VerificationCheckInput', { ...checkInput(), extra: 'forbidden' });
    expectInvalid('VerificationCheckResult', { ...checkResult(), extra: 'forbidden' });
    expectInvalid('VerificationCheckResult', omit(checkResult(), 'evidenceDigest'));
    expectInvalid('VerificationCheckResult', omit(checkResult(), 'outcome'));
    expectInvalid('VerificationCheckResult', omit(checkResult(), 'reason'));

    for (const reason of PASS_VERIFICATION_REASONS) {
      expectValid('VerificationCheckResult', checkResult({ outcome: 'pass', reason }));
    }
    for (const reason of ASSERTION_FAILURE_REASONS) {
      expectValid('VerificationCheckResult', checkResult({ outcome: 'assertion_failure', reason }));
    }
    for (const reason of UNAVAILABLE_VERIFICATION_REASONS) {
      expectValid('VerificationCheckResult', checkResult({ outcome: 'unavailable', reason }));
    }
    for (const reason of UNKNOWN_VERIFICATION_REASONS) {
      expectValid('VerificationCheckResult', checkResult({ outcome: 'unknown', reason }));
    }

    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'pass', reason: 'assertion_failed' }),
    );
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'unavailable', reason: 'assertion_failed' }),
    );
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'assertion_failure', reason: 'verified_pass' }),
    );
    expectInvalid(
      'VerificationCheckResult',
      checkResult({ outcome: 'unknown', reason: 'dependency_unavailable' }),
    );
  });

  it('validates local-only scoped immutable candidate receipts and rejects unsafe or unscoped refs', () => {
    const validRef = `refs/postbox/candidates/scope-1/run-1/task-1/a0/${shaB}`;
    const receipt = {
      candidate: candidateIdentity(),
      ref: validRef,
      durability: 'local_only',
      preservedAt: isoTime,
      receiptDigest: digest6,
    };
    expectValid('VerificationCandidateReceipt', receipt);
    expectValid('VerificationCandidateReceipt', {
      ...receipt,
      ref: `refs/postbox/candidates/s/r/t/a12/${'a'.repeat(64)}`,
    });

    for (const field of ['candidate', 'ref', 'durability', 'preservedAt', 'receiptDigest']) {
      expectInvalid('VerificationCandidateReceipt', omit(receipt, field));
    }
    expectInvalid('VerificationCandidateReceipt', { ...receipt, durability: 'remote' });
    expectInvalid('VerificationCandidateReceipt', { ...receipt, extra: 'nope' });

    for (const badRef of [
      'refs/heads/main',
      'refs/postbox/candidates/',
      'refs/postbox/candidates/x',
      'refs/postbox/candidates/x.',
      `refs/postbox/candidates/scope-1/run-1/task-1/a0/${shaB}.`,
      `refs/postbox/candidates/scope-1./run-1/task-1/a0/${shaB}`,
      `refs/postbox/candidates/scope-1/run-1/task-1/attempt-0/${shaB}`,
      `refs/postbox/candidates/scope-1/run-1/task-1/a01/${shaB}`,
      'refs/postbox/candidates/scope-1/run-1/task-1/a0/not-a-sha',
      `refs/postbox/candidates/scope-1/run-1/task-1/${shaB}`,
      `refs/postbox/candidates/scope-1/run-1/a0/${shaB}`,
      `refs/postbox/candidates/../heads/main/task-1/a0/${shaB}`,
      `refs/postbox/candidates/scope-1//task-1/a0/${shaB}`,
      `refs/postbox/candidates/scope-1/run-1/task-1.lock/a0/${shaB}`,
      `refs/postbox/candidates/.hidden/run-1/task-1/a0/${shaB}`,
      `refs/postbox/candidates/bad ref/run-1/task-1/a0/${shaB}`,
    ]) {
      expectInvalid('VerificationCandidateReceipt', { ...receipt, ref: badRef });
    }
  });

  it('accepts legacy shared payloads unchanged and supports optional opt-in verification bindings', () => {
    const legacyScope = {
      ...envelope('req-scope'),
      scopeId: 'scope-1',
      expectedRevision: 0,
      integrationId: 'int-1',
      installationId: '123',
      repositoryId: '456',
      owner: 'org',
      repository: 'repo',
      eligibleLabel: 'postbox',
      allowedPoolIds: ['pool-a'],
      plannerPoolIds: ['pool-a'],
      requiredChecks: ['check-a'],
      maxConcurrent: 2,
      enabled: true,
      acceptedDesignReceiptId: 'design-1',
    };
    expectValid('ScopePutInput', legacyScope);

    const legacyPlan = {
      ...envelope('req-plan'),
      runId: 'run-1',
      expectedRevision: 0,
      designManifestDigest: digest1,
      designReviewReceiptId: 'design-1',
      expectedDesignRegistryRevision: 0,
      sessionId: 'session-1',
      generation: 0,
      processInstanceId: 'proc-1',
      planningAttempt: 0,
      assignmentId: 'assign-1',
      token,
      tasks: [
        {
          key: 't1',
          title: 'Task 1',
          description: 'Implement task 1',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: ['code'],
          reviewCapabilities: ['review'],
        },
      ],
    };
    expectValid('PlanInput', legacyPlan);

    const legacyReview = reviewBase();
    expectValid('ReviewInput', legacyReview);

    const legacyQa = qaBase();
    expectValid('QaSubmitInput', legacyQa);

    const workResult = checkResult({ target: candidateIdentity(), stage: 'work' });
    const reviewResult = checkResult({ target: candidateIdentity(), stage: 'review' });
    const qaResult = checkResult({ target: qaIdentity(), stage: 'qa' });

    expectValid('Check', {
      name: 'check-alpha',
      status: 'pass',
      evidenceDigest: digest6,
      verification: workResult,
    });
    expectInvalid('Check', {
      name: 'check-alpha',
      status: 'pass',
      evidenceDigest: digest6,
      verification: omit(workResult, 'policyDigest'),
    });

    expectValid(
      'OutcomeInput',
      outcomeBase({
        checks: [
          {
            name: 'check-alpha',
            status: 'pass',
            evidenceDigest: digest6,
            verification: workResult,
          },
        ],
        requiredChecksDigest: digest5,
        verificationResults: [workResult],
      }),
    );
    expectInvalid(
      'OutcomeInput',
      outcomeBase({
        verificationResults: [omit(workResult, 'reason')],
      }),
    );
    expectValid(
      'ReviewInput',
      reviewBase({
        requiredChecksDigest: digest5,
        verificationResults: [reviewResult],
      }),
    );
    expectValid(
      'QaSubmitInput',
      qaBase({
        requiredChecksDigest: digest5,
        verificationResults: [qaResult],
      }),
    );
  });
});

describe('verification readiness shared contracts (B3a)', () => {
  function readinessOffer(overrides: Record<string, unknown> = {}) {
    return {
      scopeId: 'scope-1',
      checkId: 'synthetic.alpha-check',
      profileVersion: '1.0.0',
      profileDigest: digest2,
      inputsDigest: digest3,
      requiredCapabilities: ['linux'],
      probedAt: '2026-12-21T00:00:00.000Z',
      expiresAt: '2026-12-21T00:02:00.000Z',
      probeDigest: digest4,
      ...overrides,
    };
  }

  function hostRegisterBase(overrides: Record<string, unknown> = {}) {
    return {
      ...envelope('req-register'),
      scopeId: 'scope-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      bootId: 'boot-1',
      roles: ['worker'],
      capabilities: ['linux'],
      workspaceIds: ['workspace-1'],
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'fake',
      ...overrides,
    };
  }

  function heartbeatBase(overrides: Record<string, unknown> = {}) {
    return {
      ...envelope('req-heartbeat'),
      scopeId: 'scope-1',
      sessionId: 'session-1',
      generation: 0,
      activity: 'idle',
      ...overrides,
    };
  }

  function sessionViewBase(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'session-1',
      scopeId: 'scope-1',
      userId: 'user-1',
      poolId: 'pool-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      generation: 0,
      expiresAt: isoTime,
      status: 'active',
      roles: ['worker'],
      ...overrides,
    };
  }

  it('validates additive readiness offers on HostRegisterInput, HeartbeatInput, and SessionView while preserving legacy payloads', () => {
    const offer = readinessOffer();
    expectValid('VerificationReadinessOffer', offer);
    expectValid('HostRegisterInput', hostRegisterBase());
    expectValid('HostRegisterInput', hostRegisterBase({ readiness: [offer] }));
    expectValid('HeartbeatInput', heartbeatBase());
    expectValid('HeartbeatInput', heartbeatBase({ readiness: [] }));
    expectValid('HeartbeatInput', heartbeatBase({ readiness: [offer] }));
    expectValid('SessionView', sessionViewBase());
    expectValid('SessionView', sessionViewBase({ readiness: [offer] }));

    const taglessOffer = readinessOffer({ requiredCapabilities: [] });
    expectValid('VerificationReadinessOffer', taglessOffer);
    expectValid('HostRegisterInput', hostRegisterBase({ readiness: [taglessOffer] }));
    expectValid('HeartbeatInput', heartbeatBase({ readiness: [taglessOffer] }));
    expectValid('SessionView', sessionViewBase({ readiness: [taglessOffer] }));
    expect(
      parseSharedInput('host_register', hostRegisterBase({ readiness: [taglessOffer] })),
    ).toMatchObject({ readiness: [taglessOffer] });
    expect(
      parseSharedInput('heartbeat', heartbeatBase({ readiness: [taglessOffer] })),
    ).toMatchObject({ readiness: [taglessOffer] });

    expect(
      parseSharedInput('host_register', hostRegisterBase({ readiness: [offer] })),
    ).toMatchObject({ readiness: [offer] });
    expect(parseSharedInput('heartbeat', heartbeatBase({ readiness: [offer] }))).toMatchObject({
      readiness: [offer],
    });
    expect(sharedCatalog).toHaveLength(30);
  });

  it('rejects malformed readiness offers with BAD_REQUEST on HostRegisterInput and HeartbeatInput', () => {
    const offer = readinessOffer();
    const badOffers: unknown[] = [
      omit(offer, 'profileDigest'),
      omit(offer, 'inputsDigest'),
      omit(offer, 'expiresAt'),
      omit(offer, 'probedAt'),
      omit(offer, 'probeDigest'),
      readinessOffer({ status: 'unready' }),
      readinessOffer({ status: 'ready' }),
      readinessOffer({ unexpected: true }),
      readinessOffer({ profileDigest: 'not-a-digest' }),
      readinessOffer({ inputsDigest: 'UPPER'.padEnd(64, 'a') }),
      readinessOffer({ probedAt: 'not-a-date' }),
      readinessOffer({ expiresAt: '2026-12-21' }),
      readinessOffer({ profileVersion: '1.0.0\nbad' }),
      readinessOffer({ profileVersion: '1.0.0 alpha' }),
      readinessOffer({ profileVersion: 'v'.repeat(129) }),
      readinessOffer({ requiredCapabilities: ['bad tag'] }),
      readinessOffer({ requiredCapabilities: ['bad\ntag'] }),
      readinessOffer({ requiredCapabilities: ['a'.repeat(65)] }),
      readinessOffer({ requiredCapabilities: ['linux', 'linux'] }),
      readinessOffer({ checkId: 'bad check id with spaces' }),
    ];

    for (const bad of badOffers) {
      expectInvalid('VerificationReadinessOffer', bad);
      expectInvalid('HostRegisterInput', hostRegisterBase({ readiness: [bad] }));
      expectInvalid('HeartbeatInput', heartbeatBase({ readiness: [bad] }));
      expect(() =>
        parseSharedInput('host_register', hostRegisterBase({ readiness: [bad] })),
      ).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
      expect(() => parseSharedInput('heartbeat', heartbeatBase({ readiness: [bad] }))).toThrow(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    }

    const tooMany = Array.from({ length: 33 }, (_, i) =>
      readinessOffer({ checkId: `synthetic.check-${i}` }),
    );
    expectInvalid('HostRegisterInput', hostRegisterBase({ readiness: tooMany }));
    expectInvalid('HeartbeatInput', heartbeatBase({ readiness: tooMany }));
    expectInvalid('HostRegisterInput', hostRegisterBase({ readiness: [offer, offer] }));
    expectInvalid('HeartbeatInput', heartbeatBase({ readiness: [offer, offer] }));
  });
});

describe('verification job storage and grant contracts (C1b)', () => {
  function verificationGrant(overrides: Record<string, unknown> = {}) {
    return {
      enabled: true,
      stages: ['work', 'review'],
      checkIds: ['synthetic.check'],
      profileDigests: [digest2],
      allowBundleRead: true,
      allowBundleUpload: false,
      ...overrides,
    };
  }

  function verificationGeneration(overrides: Record<string, unknown> = {}) {
    return {
      generation: 1,
      leaseId: 'lease-1',
      credentialId: 'cred-1',
      userId: 'user-1',
      poolId: 'pool-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      sessionId: 'session-1',
      sessionGeneration: 1,
      processInstanceId: 'proc-1',
      tokenHash: digest1,
      claimNonceHash: digest2,
      leaseRevision: 0,
      renewSequence: 0,
      leaseExpiresAt: isoTime,
      renewBy: isoTime,
      noProgressDeadlineAt: isoTime,
      continuousDeadlineAt: isoTime,
      probeDigest: digest3,
      environmentId: digest4,
      attemptFingerprint: digest5,
      state: 'active',
      createdAt: isoTime,
      updatedAt: isoTime,
      ...overrides,
    };
  }

  function verificationJobRecord(overrides: Record<string, unknown> = {}) {
    return {
      jobId: digest1,
      runId: 'run-1',
      scopeId: 'scope-1',
      stage: 'work',
      target: candidateIdentity(),
      checkId: 'synthetic.check',
      profileVersion: '1.0.0',
      profileDigest: digest2,
      policyDigest: digest3,
      inputsDigest: digest4,
      inputDigest: digest5,
      requiredChecksDigest: digest6,
      eligibilityGeneration: 1,
      state: 'pending',
      latestGeneration: 0,
      generations: [],
      recovery: {
        replacementsUsed: 0,
        maxReplacements: 1,
        failedEnvironments: [],
      },
      createdAt: isoTime,
      updatedAt: isoTime,
      ...overrides,
    };
  }

  it('validates C1b job, generation, recovery, and grant schemas while preserving legacy payloads', () => {
    expectValid('VerificationGrant', verificationGrant());
    expectInvalid('VerificationGrant', verificationGrant({ checkIds: ['*'] }));
    expectInvalid('VerificationGrant', verificationGrant({ extra: true }));

    expectValid('VerificationJobGeneration', verificationGeneration());
    expectInvalid('VerificationJobGeneration', verificationGeneration({ generation: 0 }));
    expectInvalid('VerificationJobGeneration', verificationGeneration({ state: 'completed' }));
    expectInvalid('VerificationJobGeneration', verificationGeneration({ claimNonceHash: 'bad' }));

    expectValid('VerificationJobRecord', verificationJobRecord());
    expectValid(
      'VerificationJobRecord',
      verificationJobRecord({
        stage: 'qa',
        target: qaIdentity(),
        latestGeneration: 1,
        state: 'leased',
        generations: [verificationGeneration()],
      }),
    );
    expectInvalid(
      'VerificationJobRecord',
      verificationJobRecord({ stage: 'qa', target: candidateIdentity() }),
    );
    expectInvalid(
      'VerificationJobRecord',
      verificationJobRecord({ stage: 'work', target: qaIdentity() }),
    );
    expectInvalid('VerificationJobRecord', omit(verificationJobRecord(), 'inputDigest'));
    expectInvalid('VerificationJobRecord', verificationJobRecord({ extra: true }));

    // Legacy non-opt-in payloads remain unchanged.
    expectValid('OutcomeInput', outcomeBase());
    expectValid('ReviewInput', reviewBase());
    expectValid('QaSubmitInput', qaBase());
  });
});

describe('C3 deferred_verification OutcomeInput and waitReason contract', () => {
  function deferredBase() {
    return {
      ...envelope('req-defer'),
      runId: 'run-1',
      sessionId: 'session-1',
      generation: 1,
      taskId: 'task-1',
      assignmentId: 'assign-1',
      attempt: 0,
      token,
      processInstanceId: 'proc-1',
      outcome: 'deferred_verification',
      baseSha: shaA,
      commitSha: shaB,
      treeSha: shaC,
      sourceDigest: digest1,
      evidenceDigest: digest2,
      transferKey: 'vbundle-key-1',
      unavailableCheckIds: ['synthetic.worker.check'],
    };
  }

  it('accepts valid deferred_verification OutcomeInput with optional policyDigest and requiredChecksDigest', () => {
    expectValid('OutcomeInput', deferredBase());
    expectValid('OutcomeInput', {
      ...deferredBase(),
      policyDigest: digest3,
      requiredChecksDigest: digest4,
      note: 'host A missing facility',
    });
  });

  it('rejects deferred_verification missing any required field or empty unavailableCheckIds', () => {
    for (const field of [
      'baseSha',
      'commitSha',
      'treeSha',
      'sourceDigest',
      'evidenceDigest',
      'transferKey',
      'unavailableCheckIds',
    ] as const) {
      const payload = deferredBase() as Record<string, unknown>;
      delete payload[field];
      expectInvalid('OutcomeInput', payload);
    }
    expectInvalid('OutcomeInput', { ...deferredBase(), unavailableCheckIds: [] });
    expectInvalid('OutcomeInput', {
      ...deferredBase(),
      unavailableCheckIds: ['dup.check', 'dup.check'],
    });
    expectInvalid('OutcomeInput', { ...deferredBase(), baseSha: 'not-a-sha' });
    expectInvalid('OutcomeInput', { ...deferredBase(), commitSha: 'not-a-sha' });
    expectInvalid('OutcomeInput', { ...deferredBase(), treeSha: 'not-a-sha' });
  });

  it('rejects cross-variant fields across deferred_verification, completed, and failed', () => {
    // deferred_verification must reject checks, artifacts, blocker
    expectInvalid('OutcomeInput', {
      ...deferredBase(),
      checks: [{ name: 'test', status: 'pass', evidenceDigest: digest2 }],
    });
    expectInvalid('OutcomeInput', {
      ...deferredBase(),
      artifacts: [
        {
          kind: 'source',
          uri: 'https://artifacts.example/source',
          digest: digest1,
          shareWithTaskIds: ['task-1'],
        },
      ],
    });
    expectInvalid('OutcomeInput', {
      ...deferredBase(),
      blocker: {
        classification: 'execution_failure',
        reason: 'nope',
        affectedTaskIds: ['task-1'],
        evidenceDigest: digest2,
      },
    });
    // completed and failed must reject deferral-only fields
    for (const field of [
      ['baseSha', shaA],
      ['commitSha', shaB],
      ['treeSha', shaC],
      ['transferKey', 'vbundle-key-1'],
      ['unavailableCheckIds', ['synthetic.worker.check']],
      ['policyDigest', digest3],
    ] as const) {
      expectInvalid('OutcomeInput', { ...outcomeBase(), [field[0]]: field[1] });
      expectInvalid('OutcomeInput', {
        ...envelope('req-fail'),
        runId: 'run-1',
        sessionId: 'session-1',
        generation: 1,
        taskId: 'task-1',
        assignmentId: 'assign-1',
        attempt: 0,
        token,
        processInstanceId: 'proc-1',
        outcome: 'failed',
        note: 'assertion failure',
        evidenceDigest: digest2,
        [field[0]]: field[1],
      });
    }
  });

  it('accepts waiting_on_verification_checks on RunView/StatusView waitReason and rejects unknown values', () => {
    const baseStatus = {
      runId: 'run-1',
      scopeId: 'scope-1',
      parentIssueId: 'issue-1',
      parentIssueNumber: 1,
      state: 'executing',
      revision: 1,
      planningAttempt: 0,
      planningState: 'planned',
      requiredChecks: ['test'],
      tasks: [],
      members: [],
      leases: [],
      waitReason: 'waiting_on_verification_checks',
    };
    const schema = rawAjv.getSchema('urn:test:shared#/$defs/StatusView');
    expect(schema).toBeDefined();
    // Validate the waitReason property schema directly so unrelated StatusView fixture fields do not mask it.
    const waitReasonSchema = (
      (sharedDefinition('StatusView') as Record<string, unknown>).properties as Record<
        string,
        unknown
      >
    ).waitReason;
    expect(Value.Check(waitReasonSchema as never, baseStatus.waitReason)).toBe(true);
    expect(Value.Check(waitReasonSchema as never, 'waiting_on_bogus')).toBe(false);
  });
});

describe('verification receipt and attestation contracts (C2)', () => {
  function reprobeReceipt(overrides: Record<string, unknown> = {}) {
    return {
      probeDigest: digest1,
      probedAt: isoTime,
      expiresAt: '2026-12-21T00:05:00.000Z',
      profileDigest: digest2,
      inputsDigest: digest3,
      status: 'ready',
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      receiptDigest: digest4,
      ...overrides,
    };
  }

  function attestation(overrides: Record<string, unknown> = {}) {
    return {
      keyId: 'verifier-key-1',
      algorithm: 'ed25519',
      nonce: 'N'.repeat(43),
      issuedAt: isoTime,
      executorRef: 'synthetic-executor:v1',
      sandboxBoundaryId: 'sandbox-boundary-1',
      environmentId: digest5,
      inputBundleDigest: digest1,
      reprobeReceiptDigest: digest4,
      evidenceBundleDigest: digest6,
      attestationDigest: digest2,
      signature: Buffer.alloc(64, 9).toString('base64'),
      ...overrides,
    };
  }

  function evidenceManifest() {
    return [{ kind: 'synthetic_log', digests: { output: digest6 } }];
  }

  function reportEnvelope(overrides: Record<string, unknown> = {}) {
    return {
      jobId: digest1,
      generation: 1,
      leaseId: 'lease-1',
      token,
      result: checkResult(),
      reprobe: reprobeReceipt(),
      attestation: attestation(),
      evidence: evidenceManifest(),
      ...overrides,
    };
  }

  function reportInput(overrides: Record<string, unknown> = {}) {
    return {
      ...envelope('req-report'),
      runId: 'run-1',
      sessionId: 'session-1',
      generation: 1,
      sessionGeneration: 0,
      processInstanceId: 'proc-1',
      jobId: digest1,
      leaseId: 'lease-1',
      token,
      result: checkResult(),
      reprobe: reprobeReceipt(),
      attestation: attestation(),
      evidence: evidenceManifest(),
      ...overrides,
    };
  }

  it('validates VerificationReprobeReceipt, VerificationAttestation, VerificationReportEnvelope, and VerificationReportInput', () => {
    expectValid('VerificationReprobeReceipt', reprobeReceipt());
    expectValid(
      'VerificationReprobeReceipt',
      reprobeReceipt({
        status: 'unavailable',
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
        trusted: true,
      }),
    );
    expectValid(
      'VerificationReprobeReceipt',
      reprobeReceipt({
        status: 'unknown',
        outcome: 'unknown',
        reason: 'untrusted_observation',
        trusted: false,
      }),
    );
    expectInvalid(
      'VerificationReprobeReceipt',
      reprobeReceipt({ status: 'ready', outcome: 'unavailable', reason: 'dependency_unavailable' }),
    );
    expectInvalid(
      'VerificationReprobeReceipt',
      reprobeReceipt({
        status: 'unknown',
        outcome: 'unavailable',
        reason: 'dependency_unavailable',
      }),
    );
    expectInvalid(
      'VerificationReprobeReceipt',
      reprobeReceipt({ status: 'unavailable', outcome: 'pass', reason: 'verified_pass' }),
    );
    expectInvalid('VerificationReprobeReceipt', omit(reprobeReceipt(), 'receiptDigest'));
    expectInvalid('VerificationReprobeReceipt', reprobeReceipt({ extra: true }));

    expectValid('VerificationAttestation', attestation());
    expectInvalid('VerificationAttestation', attestation({ algorithm: 'hs256' }));
    expectInvalid('VerificationAttestation', omit(attestation(), 'nonce'));
    expectInvalid('VerificationAttestation', omit(attestation(), 'signature'));
    expectInvalid('VerificationAttestation', attestation({ extra: true }));

    expectValid('VerificationReportEnvelope', reportEnvelope());
    expectInvalid('VerificationReportEnvelope', omit(reportEnvelope(), 'attestation'));
    expectInvalid('VerificationReportEnvelope', omit(reportEnvelope(), 'reprobe'));
    expectInvalid('VerificationReportEnvelope', omit(reportEnvelope(), 'evidence'));
    expectInvalid('VerificationReportEnvelope', reportEnvelope({ extra: true }));

    expectValid('VerificationReportInput', reportInput());
    expectInvalid('VerificationReportInput', omit(reportInput(), 'sessionGeneration'));
    expectInvalid('VerificationReportInput', reportInput({ extra: true }));
    expect(parseSharedInput('verification_report', reportInput())).toMatchObject({
      jobId: digest1,
      generation: 1,
    });
    expect(() =>
      parseSharedInput('verification_report', omit(reportInput(), 'attestation')),
    ).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));

    // GrantPutInput and HostRegisterInput support optional C2 fields while legacy payloads validate unchanged.
    expectValid('GrantPutInput', {
      ...envelope('req-grant'),
      scopeId: 'scope-1',
      poolId: 'pool-1',
      expectedRevision: 0,
      roles: ['worker'],
      capabilities: ['ts'],
      workspaces: [{ id: 'ws-1', repositoryId: '20', isolation: 'isolated' }],
      maxConcurrent: 1,
      enabled: true,
      verificationGrant: {
        enabled: true,
        stages: ['work'],
        checkIds: ['synthetic.check'],
        profileDigests: [digest2],
        allowBundleRead: true,
        allowBundleUpload: false,
      },
    });
    expectValid('HostRegisterInput', {
      ...envelope('req-reg'),
      scopeId: 'scope-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      bootId: 'boot-1',
      roles: ['worker'],
      capabilities: ['ts'],
      workspaceIds: ['ws-1'],
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'fake',
      protocolCapabilities: ['verification-jobs-v1'],
    });
    expectValid('OutcomeInput', outcomeBase());
    expectValid('ReviewInput', reviewBase());
    expectValid('QaSubmitInput', qaBase());
  });
});

describe('C3 attempt8 bounded header codec round-trip', () => {
  it('rejects oversized 630-path work header, UTF-8 byte-ceiling overflow, and raw >131072 bytes while round-tripping valid plain/compressed headers', () => {
    const policyDigest = 'a'.repeat(64);
    const paths630 = [
      'tracked.txt',
      ...Array.from({ length: 630 }, (_, i) => 'src/' + 'x'.repeat(210) + i + '.ts'),
    ];
    expect(() =>
      encodeC3WorkChecksHeader({
        checkIds: [],
        policyDigest,
        pathRules: [{ paths: paths630, checkIds: ['synthetic.check'] }],
      }),
    ).toThrow(/exceeds maximum/i);

    const paths100 = [
      'tracked.txt',
      ...Array.from({ length: 100 }, (_, i) => 'src/' + 'x'.repeat(210) + i + '.ts'),
    ];
    const encoded100 = encodeC3WorkChecksHeader({
      checkIds: [],
      policyDigest,
      pathRules: [{ paths: paths100, checkIds: ['synthetic.check'] }],
    });
    expect(encoded100.startsWith(POSTBOX_C3_WORK_CHECKS_Z_PREFIX)).toBe(true);
    expect(Buffer.byteLength(encoded100 + '\n\n', 'utf8')).toBeLessThanOrEqual(8192);
    expect(parseC3WorkChecksContext(encoded100)).toEqual({
      checkIds: [],
      policyDigest,
      pathRules: [{ paths: paths100, checkIds: ['synthetic.check'] }],
    });

    // UTF-8 multi-byte plain header: char length <= 8192 but UTF-8 bytes > 8192 must compress (not emit plain >8192 bytes)
    const multibytePath = 'src/' + 'é'.repeat(4000) + '.ts';
    const encodedUtf8 = encodeC3WorkChecksHeader({
      checkIds: ['synthetic.check'],
      policyDigest,
      pathRules: [{ paths: [multibytePath], checkIds: ['synthetic.check'] }],
    });
    expect(Buffer.byteLength(encodedUtf8 + '\n\n', 'utf8')).toBeLessThanOrEqual(8192);
    expect(encodedUtf8.startsWith(POSTBOX_C3_WORK_CHECKS_Z_PREFIX)).toBe(true);
    expect(parseC3WorkChecksContext(encodedUtf8)).toEqual({
      checkIds: ['synthetic.check'],
      policyDigest,
      pathRules: [{ paths: [multibytePath], checkIds: ['synthetic.check'] }],
    });

    // Exact plain budget edge: header.length + 2 === 8192 uses plain; 8193 compresses
    const baseCtx = { checkIds: ['c'], policyDigest };
    const basePlain = POSTBOX_C3_WORK_CHECKS_PREFIX + JSON.stringify(baseCtx);
    const padNeed =
      8192 -
      2 -
      (basePlain.length +
        JSON.stringify({ pathRules: [{ paths: [''], checkIds: ['c'] }] }).length -
        1);
    const exactPath = 'p'.repeat(padNeed);
    const exactEncoded = encodeC3WorkChecksHeader({
      checkIds: ['c'],
      policyDigest,
      pathRules: [{ paths: [exactPath], checkIds: ['c'] }],
    });
    expect(exactEncoded.startsWith(POSTBOX_C3_WORK_CHECKS_PREFIX)).toBe(true);
    expect(exactEncoded.length + 2).toBe(8192);
    expect(parseC3WorkChecksContext(exactEncoded)?.pathRules?.[0]?.paths).toEqual([exactPath]);

    const overByOne = encodeC3WorkChecksHeader({
      checkIds: ['c'],
      policyDigest,
      pathRules: [{ paths: [exactPath + 'q'], checkIds: ['c'] }],
    });
    expect(overByOne.startsWith(POSTBOX_C3_WORK_CHECKS_Z_PREFIX)).toBe(true);
    expect(parseC3WorkChecksContext(overByOne)?.pathRules?.[0]?.paths).toEqual([exactPath + 'q']);

    // Malformed / truncated / inflate-bomb headers parse as null
    expect(hasC3WorkChecksHeader('Plain task description')).toBe(false);
    expect(hasC3ResumeHeader('Plain task description')).toBe(false);
    expect(hasC3WorkChecksHeader(POSTBOX_C3_WORK_CHECKS_PREFIX + '{bad')).toBe(true);
    expect(hasC3WorkChecksHeader(POSTBOX_C3_WORK_CHECKS_Z_PREFIX + 'AAAA')).toBe(true);
    expect(hasC3ResumeHeader(POSTBOX_C3_RESUME_PREFIX + '{bad')).toBe(true);
    expect(hasC3ResumeHeader(POSTBOX_C3_RESUME_Z_PREFIX + 'AAAA')).toBe(true);
    expect(parseC3WorkChecksContext(POSTBOX_C3_WORK_CHECKS_PREFIX + '{bad')).toBeNull();
    expect(parseC3WorkChecksContext(POSTBOX_C3_WORK_CHECKS_Z_PREFIX + 'AAAA')).toBeNull();
    const bomb =
      POSTBOX_C3_WORK_CHECKS_Z_PREFIX +
      deflateRawSync(
        Buffer.from(
          JSON.stringify({
            checkIds: [],
            policyDigest,
            pathRules: [{ paths: paths630, checkIds: ['c'] }],
          }),
          'utf8',
        ),
        { level: 9 },
      ).toString('base64url');
    expect(parseC3WorkChecksContext(bomb)).toBeNull();
    expect(parseC3ResumeContext(POSTBOX_C3_RESUME_PREFIX + '{bad')).toBeNull();
    expect(parseC3ResumeContext(POSTBOX_C3_RESUME_Z_PREFIX + 'AAAA')).toBeNull();
  });

  it('preserves 31-check compact resume header round-trip and rejects >131072 raw resume payload', () => {
    const checks = Array.from(
      { length: 31 },
      (_, i) => 'synthetic.check.' + String(i).padStart(2, '0'),
    );
    const proofs = checks.map((checkId, i) => {
      const jobId = i.toString(16).padStart(64, '0');
      const evidenceDigest = (i + 100).toString(16).padStart(64, '0');
      return {
        checkId,
        jobId,
        generation: 1,
        evidenceRef: 'vjob-evidence:' + jobId + ':g1:' + evidenceDigest,
        evidenceDigest,
      };
    });
    const encoded31 = encodeC3ResumeHeader({
      waitingCandidateId: 'wc-31',
      originalAssignmentId: 'asgn-31',
      resumeState: 'checks_passed',
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: '1'.repeat(64),
      policyDigest: '2'.repeat(64),
      requiredChecks: checks,
      requiredChecksDigest: '3'.repeat(64),
      verificationJobIds: proofs.map((p) => p.jobId),
      acceptedCheckProofs: proofs,
    });
    expect(Buffer.byteLength(encoded31 + '\n\n', 'utf8')).toBeLessThanOrEqual(8192);
    const parsed31 = parseC3ResumeContext(encoded31);
    expect(parsed31).not.toBeNull();
    expect(parsed31!.acceptedCheckProofs).toHaveLength(31);
    expect(parsed31!.requiredChecks).toEqual(checks);

    // Oversized resume (>131072 raw bytes) must throw instead of returning null-decoding header
    const hugeRef = 'r'.repeat(140_000);
    expect(() =>
      encodeC3ResumeHeader({
        waitingCandidateId: 'wc-huge',
        originalAssignmentId: 'asgn-huge',
        resumeState: 'checks_passed',
        baseSha: 'a'.repeat(40),
        commitSha: 'b'.repeat(40),
        treeSha: 'c'.repeat(40),
        sourceDigest: '1'.repeat(64),
        policyDigest: '2'.repeat(64),
        requiredChecks: ['c1'],
        requiredChecksDigest: '3'.repeat(64),
        verificationJobIds: ['4'.repeat(64)],
        acceptedCheckProofs: [
          {
            checkId: 'c1',
            jobId: '4'.repeat(64),
            generation: 1,
            evidenceRef: hugeRef,
            evidenceDigest: '5'.repeat(64),
          },
        ],
      }),
    ).toThrow(/exceeds maximum/i);
  });

  it('rejects semantically empty work headers, unsupported versions (plain/compressed), and invalid resume shapes while keeping valid path-only headers', () => {
    const policyDigest = 'a'.repeat(64);
    const zWork = (obj: unknown) =>
      POSTBOX_C3_WORK_CHECKS_Z_PREFIX +
      deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 9 }).toString('base64url');
    const zResume = (obj: unknown) =>
      POSTBOX_C3_RESUME_Z_PREFIX +
      deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 9 }).toString('base64url');

    // Semantically empty work payloads (plain & compressed, with or without pathRules: [])
    const emptyWorkPayloads = [
      { checkIds: [], policyDigest },
      { checkIds: [], policyDigest, pathRules: [] },
      { checkIds: ['synthetic.check'], policyDigest, pathRules: [] },
    ];
    for (const payload of emptyWorkPayloads) {
      expect(
        parseC3WorkChecksContext(POSTBOX_C3_WORK_CHECKS_PREFIX + JSON.stringify(payload)),
      ).toBeNull();
      expect(parseC3WorkChecksContext(zWork(payload))).toBeNull();
    }
    expect(() => encodeC3WorkChecksHeader({ checkIds: [], policyDigest })).toThrow();
    expect(() => encodeC3WorkChecksHeader({ checkIds: [], policyDigest, pathRules: [] })).toThrow();

    // Unsupported version / unknown keys on work payloads (even with nonempty data)
    const unsupportedWorkPayloads = [
      { v: 99, checkIds: [], policyDigest, pathRules: [] },
      {
        v: 99,
        checkIds: ['synthetic.check'],
        policyDigest,
        pathRules: [{ paths: ['tracked.txt'], checkIds: ['synthetic.check'] }],
      },
      { v: 2, checkIds: ['synthetic.check'], policyDigest },
      { checkIds: ['synthetic.check'], policyDigest, extraField: true },
      {
        checkIds: [],
        policyDigest,
        pathRules: [{ paths: ['tracked.txt'], checkIds: ['synthetic.check'], v: 99 }],
      },
    ];
    for (const payload of unsupportedWorkPayloads) {
      expect(
        parseC3WorkChecksContext(POSTBOX_C3_WORK_CHECKS_PREFIX + JSON.stringify(payload)),
      ).toBeNull();
      expect(parseC3WorkChecksContext(zWork(payload))).toBeNull();
    }

    // Valid path-only work header (checkIds: [] with nonempty pathRules) still round-trips
    const pathOnlyEncoded = encodeC3WorkChecksHeader({
      checkIds: [],
      policyDigest,
      pathRules: [{ paths: ['tracked.txt'], checkIds: ['synthetic.check'] }],
    });
    expect(parseC3WorkChecksContext(pathOnlyEncoded)).toEqual({
      checkIds: [],
      policyDigest,
      pathRules: [{ paths: ['tracked.txt'], checkIds: ['synthetic.check'] }],
    });

    // Unsupported version / unknown keys / semantically empty resume payloads (plain & compressed)
    const baseResume = {
      waitingCandidateId: 'wc-1',
      originalAssignmentId: 'asgn-1',
      resumeState: 'checks_passed',
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: '1'.repeat(64),
      policyDigest,
      requiredChecks: ['synthetic.check'],
      requiredChecksDigest: '2'.repeat(64),
      verificationJobIds: ['3'.repeat(64)],
    };
    const badResumes = [
      { ...baseResume, v: 99 },
      { ...baseResume, v: 1 },
      { ...baseResume, extraField: 'nope' },
      { ...baseResume, requiredChecks: [], verificationJobIds: [] },
      {
        v: 2,
        w: 'wc-2',
        a: 'asgn-2',
        s: 1,
        b: 'a'.repeat(40),
        c: 'b'.repeat(40),
        t: 'c'.repeat(40),
        sd: Buffer.alloc(32, 1).toString('base64url'),
        pd: Buffer.alloc(32, 2).toString('base64url'),
        rd: Buffer.alloc(32, 3).toString('base64url'),
        p: [],
        extra: true,
      },
    ];
    for (const payload of badResumes) {
      expect(parseC3ResumeContext(POSTBOX_C3_RESUME_PREFIX + JSON.stringify(payload))).toBeNull();
      expect(parseC3ResumeContext(zResume(payload))).toBeNull();
    }
    // Valid non-v2 resume still round-trips
    expect(parseC3ResumeContext(POSTBOX_C3_RESUME_PREFIX + JSON.stringify(baseResume))).toEqual(
      baseResume,
    );
  });

  it('enforces state-dependent semantic consistency on C3 resume headers (V2 and long form, plain and compressed) while preserving legacy proofless parse and valid failure shapes', () => {
    const policyDigest = 'a'.repeat(64);
    const job1 = '1'.repeat(64);
    const job2 = '2'.repeat(64);
    const job3 = '3'.repeat(64);
    const ev1 = '4'.repeat(64);
    const ev2 = '5'.repeat(64);
    const ev3 = '6'.repeat(64);
    const sdB64 = Buffer.alloc(32, 0x11).toString('base64url');
    const pdB64 = Buffer.alloc(32, 0x22).toString('base64url');
    const rdB64 = Buffer.alloc(32, 0x33).toString('base64url');
    const j1B64 = Buffer.from(job1, 'hex').toString('base64url');
    const j2B64 = Buffer.from(job2, 'hex').toString('base64url');
    const e1B64 = Buffer.from(ev1, 'hex').toString('base64url');
    const e2B64 = Buffer.from(ev2, 'hex').toString('base64url');
    const p1 = {
      checkId: 'check.one',
      jobId: job1,
      generation: 1,
      evidenceRef: 'vjob-evidence:' + job1 + ':g1:' + ev1,
      evidenceDigest: ev1,
    };
    const p2 = {
      checkId: 'check.two',
      jobId: job2,
      generation: 1,
      evidenceRef: 'vjob-evidence:' + job2 + ':g1:' + ev2,
      evidenceDigest: ev2,
    };
    const p3 = {
      checkId: 'check.three',
      jobId: job3,
      generation: 1,
      evidenceRef: 'vjob-evidence:' + job3 + ':g1:' + ev3,
      evidenceDigest: ev3,
    };
    const zResume = (obj: unknown) =>
      POSTBOX_C3_RESUME_Z_PREFIX +
      deflateRawSync(Buffer.from(JSON.stringify(obj), 'utf8'), { level: 9 }).toString('base64url');
    const plainResume = (obj: unknown) => POSTBOX_C3_RESUME_PREFIX + JSON.stringify(obj);

    const baseV2 = {
      v: 2,
      w: 'wc-v2',
      a: 'asgn-v2',
      s: 1,
      b: 'a'.repeat(40),
      c: 'b'.repeat(40),
      t: 'c'.repeat(40),
      sd: sdB64,
      pd: pdB64,
      rd: rdB64,
      p: [['check.one', j1B64, 1, e1B64]],
    };
    const invalidV2 = [
      // s:1 with empty proofs and failed job IDs
      { ...baseV2, s: 1, p: [], f: [j1B64] },
      // s:1 with valid proof AND failed job IDs
      { ...baseV2, s: 1, f: [j1B64] },
      // s:1 with empty f array
      { ...baseV2, s: 1, f: [] },
      // s:1 with duplicate checkId in p
      {
        ...baseV2,
        s: 1,
        p: [
          ['check.one', j1B64, 1, e1B64],
          ['check.one', j2B64, 1, e2B64],
        ],
      },
      // s:1 with duplicate jobId in p
      {
        ...baseV2,
        s: 1,
        p: [
          ['check.one', j1B64, 1, e1B64],
          ['check.two', j1B64, 1, e2B64],
        ],
      },
      // s:0 with pass proofs and no failed job IDs (state flip)
      { ...baseV2, s: 0 },
      // s:0 with contradictory overlap between p and f
      { ...baseV2, s: 0, f: [j1B64] },
      // s:0 with empty p and failed job ID
      { ...baseV2, s: 0, p: [], f: [j1B64] },
    ];
    for (const payload of invalidV2) {
      expect(parseC3ResumeContext(plainResume(payload))).toBeNull();
      expect(parseC3ResumeContext(zResume(payload))).toBeNull();
    }
    // Valid multi-check V2 pass parses cleanly
    const validV2Multi = {
      ...baseV2,
      p: [
        ['check.one', j1B64, 1, e1B64],
        ['check.two', j2B64, 1, e2B64],
      ],
    };
    expect(parseC3ResumeContext(plainResume(validV2Multi))?.acceptedCheckProofs).toHaveLength(2);
    expect(parseC3ResumeContext(zResume(validV2Multi))?.acceptedCheckProofs).toHaveLength(2);

    const baseV1 = {
      waitingCandidateId: 'wc-v1',
      originalAssignmentId: 'asgn-v1',
      resumeState: 'checks_passed' as const,
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: '1'.repeat(64),
      policyDigest,
      requiredChecks: ['check.one', 'check.two'],
      requiredChecksDigest: '9'.repeat(64),
      verificationJobIds: [job1, job2],
    };
    const invalidV1 = [
      // checks_passed with failedJobIds (with or without proofs)
      { ...baseV1, acceptedCheckProofs: [p1, p2], failedJobIds: [job1] },
      { ...baseV1, failedJobIds: [job1] },
      { ...baseV1, acceptedCheckProofs: [p1, p2], failedJobIds: [] },
      // checks_passed with empty proofs
      { ...baseV1, acceptedCheckProofs: [] },
      // checks_passed with duplicate requiredChecks / verificationJobIds
      {
        ...baseV1,
        requiredChecks: ['check.one', 'check.one'],
        acceptedCheckProofs: [p1, { ...p2, checkId: 'check.one' }],
      },
      {
        ...baseV1,
        verificationJobIds: [job1, job1],
        acceptedCheckProofs: [p1, { ...p2, jobId: job1 }],
      },
      // checks_passed with mismatched check/job cardinality
      {
        ...baseV1,
        requiredChecks: ['check.one'],
        acceptedCheckProofs: [p1],
      },
      // checks_passed with missing proof
      { ...baseV1, acceptedCheckProofs: [p1] },
      // checks_passed with extra proof
      { ...baseV1, acceptedCheckProofs: [p1, p2, p3] },
      // checks_passed with duplicate proof checkId / jobId
      { ...baseV1, acceptedCheckProofs: [p1, { ...p2, checkId: 'check.one' }] },
      { ...baseV1, acceptedCheckProofs: [p1, { ...p2, jobId: job1 }] },
      // checks_passed with wrong proof checkId / jobId
      { ...baseV1, acceptedCheckProofs: [p1, { ...p2, checkId: 'check.other' }] },
      { ...baseV1, acceptedCheckProofs: [p1, { ...p2, jobId: job3 }] },
      // checks_failed without failedJobIds (including pass-only proofs)
      { ...baseV1, resumeState: 'checks_failed', acceptedCheckProofs: [p1, p2] },
      { ...baseV1, resumeState: 'checks_failed' },
      // checks_failed with empty / duplicate / unknown failedJobIds
      { ...baseV1, resumeState: 'checks_failed', failedJobIds: [] },
      { ...baseV1, resumeState: 'checks_failed', failedJobIds: [job1, job1] },
      { ...baseV1, resumeState: 'checks_failed', failedJobIds: [job3] },
      // checks_failed with contradictory overlap between acceptedCheckProofs and failedJobIds
      {
        ...baseV1,
        resumeState: 'checks_failed',
        acceptedCheckProofs: [p1],
        failedJobIds: [job1],
      },
      // checks_failed with empty / duplicate / unknown proofs
      {
        ...baseV1,
        resumeState: 'checks_failed',
        acceptedCheckProofs: [],
        failedJobIds: [job1],
      },
      {
        ...baseV1,
        resumeState: 'checks_failed',
        requiredChecks: ['check.one', 'check.two', 'check.three'],
        verificationJobIds: [job1, job2, job3],
        acceptedCheckProofs: [p1, { ...p2, checkId: 'check.one' }],
        failedJobIds: [job3],
      },
      {
        ...baseV1,
        resumeState: 'checks_failed',
        requiredChecks: ['check.one', 'check.two', 'check.three'],
        verificationJobIds: [job1, job2, job3],
        acceptedCheckProofs: [p1, { ...p2, jobId: job1 }],
        failedJobIds: [job3],
      },
      {
        ...baseV1,
        resumeState: 'checks_failed',
        acceptedCheckProofs: [p3],
        failedJobIds: [job1],
      },
      // checks_failed with duplicate requiredChecks / verificationJobIds
      {
        ...baseV1,
        resumeState: 'checks_failed',
        requiredChecks: ['check.one', 'check.one'],
        failedJobIds: [job1],
      },
      {
        ...baseV1,
        resumeState: 'checks_failed',
        verificationJobIds: [job1, job1],
        failedJobIds: [job1],
      },
    ];
    for (const payload of invalidV1) {
      expect(parseC3ResumeContext(plainResume(payload))).toBeNull();
      expect(parseC3ResumeContext(zResume(payload))).toBeNull();
    }

    // Valid coordinator subset-failure shape (long form, no pass proofs)
    const coordSubsetFail = {
      ...baseV1,
      resumeState: 'checks_failed' as const,
      failedJobIds: [job1],
    };
    expect(parseC3ResumeContext(plainResume(coordSubsetFail))).toEqual(coordSubsetFail);
    expect(parseC3ResumeContext(zResume(coordSubsetFail))).toEqual(coordSubsetFail);

    // Valid long-form checks_failed with partial disjoint proof
    const partialDisjointFail = {
      ...baseV1,
      resumeState: 'checks_failed' as const,
      acceptedCheckProofs: [p1],
      failedJobIds: [job2],
    };
    expect(parseC3ResumeContext(plainResume(partialDisjointFail))).toEqual(partialDisjointFail);
    expect(parseC3ResumeContext(zResume(partialDisjointFail))).toEqual(partialDisjointFail);

    // Valid long-form checks_passed with full 1-to-1 proofs
    const validV1Pass = { ...baseV1, acceptedCheckProofs: [p1, p2] };
    expect(parseC3ResumeContext(plainResume(validV1Pass))).toEqual(validV1Pass);
    expect(parseC3ResumeContext(zResume(validV1Pass))).toEqual(validV1Pass);

    // Legacy proofless long-form checks_passed continues to parse (never authorized for runner delivery)
    expect(parseC3ResumeContext(plainResume(baseV1))).toEqual(baseV1);
    expect(parseC3ResumeContext(zResume(baseV1))).toEqual(baseV1);

    // Encoder rejects inconsistent payloads loudly
    expect(() =>
      encodeC3ResumeHeader({ ...baseV1, acceptedCheckProofs: [p1, p2], failedJobIds: [job1] }),
    ).toThrow(/round-trip/i);
    expect(() => encodeC3ResumeHeader({ ...baseV1, acceptedCheckProofs: [p1] })).toThrow(
      /round-trip/i,
    );
    expect(() =>
      encodeC3ResumeHeader({
        ...baseV1,
        resumeState: 'checks_failed',
        acceptedCheckProofs: [p1, p2],
      }),
    ).toThrow(/round-trip/i);
    expect(() =>
      encodeC3ResumeHeader({
        ...baseV1,
        resumeState: 'checks_failed',
        acceptedCheckProofs: [p1],
        failedJobIds: [job1],
      }),
    ).toThrow(/round-trip/i);
  });
});
