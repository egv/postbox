import { Kind, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import Ajv from 'ajv';
import ajvPackage from 'ajv/package.json';
import { describe, expect, it } from 'vitest';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import {
  parseSharedInput as validateSharedInput,
  sharedDefinition,
  sharedSchema,
} from '../../src/contracts/shared';
import {
  sharedCatalog,
  sharedOperationDefinitions,
  sharedOperations,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared-schema';
import { conforms } from '../../src/contracts/validation';
import type { SharedInputs, VerificationCheckResult } from '../../src/domain/shared';
import type { ReviewFinding } from '../../src/domain/wave1-types';

const digest = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const assignment = {
  contractVersion: '1.0' as const,
  correlationId: 'correlation',
  requestId: 'request',
  runId: 'run',
  sessionId: 'session',
  generation: 0,
  processInstanceId: 'process',
  assignmentId: 'assignment',
  token: 't'.repeat(43),
  attempt: 0,
};
const finding = {
  id: 'finding',
  severity: 'P1',
  filePath: 'src/contracts/shared-schema.ts',
  line: 42,
  inDiff: true,
  title: 'Preserve the required blocker',
  detail: 'A change request must carry its complete blocker context.',
  class: 'standard',
  disposition: 'blocking',
  deleteOrSimplifyTarget: 'Remove redundant schema conversion',
  sourceRedFlagCode: 'NEW_SOURCE_WITHOUT_TESTS',
} satisfies ReviewFinding;
const reviewResult = {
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
  stage: 'review',
  checkId: 'test',
  profileVersion: '1',
  profileDigest: digest,
  policyDigest: digest,
  inputDigest: digest,
  assignmentGeneration: 0,
  requiredChecksDigest: digest,
  evidenceDigest: digest,
  outcome: 'assertion_failure',
  reason: 'assertion_failed',
} satisfies VerificationCheckResult;
const qaResult = {
  ...reviewResult,
  target: {
    kind: 'integrated_qa',
    scopeId: 'scope',
    runId: 'run',
    qaAttempt: 0,
    integratedCommitSha: sha,
    integratedTreeSha: sha,
  },
  stage: 'qa',
} satisfies VerificationCheckResult;

function compileAllSharedSchemas() {
  const ajv = new Ajv({ strict: false, validateFormats: false });
  return {
    operations: new Map(
      sharedOperations.map((operation) => [operation, ajv.compile(sharedSchema(operation))]),
    ),
    catalog: new Map(
      sharedCatalog.map((tool) => [
        tool.name,
        {
          input: ajv.compile({ ...tool.inputSchema, $defs: sharedSchemaDefinitions }),
          output: ajv.compile({ ...tool.outputSchema, $defs: sharedSchemaDefinitions }),
          resolvedOutput: ajv.compile(
            sharedDefinition(tool.outputSchema.$ref.replace('#/$defs/', '')),
          ),
        },
      ]),
    ),
  };
}

describe('shared TypeBox schema definitions', () => {
  it('builds extended definitions with TypeBox Kind metadata without adding schema IDs', () => {
    const legacy = catalog.$defs as Record<string, unknown>;
    const built = Object.entries(sharedSchemaDefinitions).filter(
      ([name, schema]) => schema !== legacy[name],
    );
    expect(built.length).toBeGreaterThan(0);
    for (const [name, schema] of built) {
      expect((schema as TSchema)[Kind], name).toBeTypeOf('string');
    }
    expect(JSON.stringify(sharedSchemaDefinitions)).not.toContain('"$id"');
  });

  it('retains the legacy catalog and its required-only conditional fragments', () => {
    const control = sharedSchemaDefinitions.ControlBusEnvelope as TSchema;
    expect(JSON.parse(JSON.stringify(control))).toEqual(catalog.$defs.ControlBusEnvelope);
    expect(control.properties).toBe(catalog.$defs.ControlBusEnvelope.properties);
    expect(control.allOf).toBe(catalog.$defs.ControlBusEnvelope.allOf);
    expect(control.allOf[0].then).toEqual({ required: ['changeRequestId', 'blocker'] });
  });

  it('compiles every operation and catalog input/output with Ajv 8.20.0', () => {
    expect(ajvPackage.version).toBe('8.20.0');
    const compiled = compileAllSharedSchemas();
    expect([...compiled.operations.keys()].sort()).toEqual([...sharedOperations].sort());
    expect([...compiled.catalog.keys()].sort()).toEqual(
      sharedOperations.map((operation) => `postbox_shared_${operation}`).sort(),
    );
    for (const operation of sharedOperations) {
      const tool = sharedCatalog.find(({ name }) => name === `postbox_shared_${operation}`)!;
      expect(tool.inputSchema.$ref).toBe(`#/$defs/${sharedOperationDefinitions[operation]}`);
      expect(compiled.operations.get(operation)).toBeTypeOf('function');
      for (const validator of Object.values(compiled.catalog.get(tool.name)!)) {
        expect(validator).toBeTypeOf('function');
      }
    }
  });

  it('rejects an undefined required blocker in a change-request notice through Value.Check', () => {
    const notice = {
      messageId: 'message',
      correlationId: 'correlation',
      scopeId: 'scope',
      runId: 'run',
      summary: 'A prerequisite is missing',
      createdAt: '2026-12-24T00:00:00.000Z',
      kind: 'change_request',
      planningAttempt: 0,
      changeRequestId: 'change',
      blocker: {
        classification: 'in_scope_prerequisite',
        reason: 'The prerequisite must be completed first',
        affectedTaskIds: ['task'],
        evidenceDigest: digest,
      },
    };
    const schema = sharedDefinition('ControlBusEnvelope');
    expect(Value.Check(schema, notice)).toBe(true);
    expect(Value.Check(schema, { ...notice, blocker: undefined })).toBe(false);
  });

  it('accepts NEEDS_WORK ReviewInput with a full ReviewFinding and verification result', () => {
    const input = {
      ...assignment,
      taskId: 'task',
      sourceDigest: digest,
      evidenceDigest: digest,
      decision: 'NEEDS_WORK',
      feedback: 'Address the failing contract check',
      findings: [finding],
      requiredChecksDigest: digest,
      verificationResults: [reviewResult],
    } satisfies SharedInputs['review'];
    expect(validateSharedInput('review', input)).toEqual(input);
    expect(conforms(sharedDefinition('ReviewFinding'), finding)).toBe(true);
    expect(conforms(sharedDefinition('ReviewInput'), input)).toBe(true);
  });

  it('accepts QA_FAIL QaSubmitInput with full verification check results', () => {
    const input = {
      ...assignment,
      reviewedIntegrationSha: sha,
      verdict: 'QA_FAIL',
      criteriaChecks: [
        { criterion: 'Required blocker is present', passed: false, evidence: 'Check failed' },
      ],
      commandEvidence: [{ command: 'npm test', exitCode: 1, evidence: 'One assertion failed' }],
      findings: [finding],
      headSha: sha,
      observedTreeSha: sha,
      worktreeDirty: false,
      requiredChecksDigest: digest,
      verificationResults: [qaResult],
    } satisfies SharedInputs['qa_submit'];
    expect(validateSharedInput('qa_submit', input)).toEqual(input);
    expect(conforms(sharedDefinition('VerificationCheckResult'), qaResult)).toBe(true);
    expect(conforms(sharedDefinition('QaSubmitInput'), input)).toBe(true);
  });
});
