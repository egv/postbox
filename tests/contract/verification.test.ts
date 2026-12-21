import Ajv from 'ajv';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  parseSharedInput,
  sharedCatalog,
  sharedDefinition,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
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

  it('keeps the 21-tool shared catalog unchanged and defines all A2 schema symbols', () => {
    expect(sharedCatalog).toHaveLength(21);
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
    expect(sharedCatalog).toHaveLength(21);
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
