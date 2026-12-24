import { FormatRegistry, Kind, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import Ajv2020 from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import { sharedDefinition } from '../../src/contracts/shared';
import {
  sharedCatalog,
  sharedOperationDefinitions,
  sharedOperations,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared-schema';
import { compileCheck } from '../../src/contracts/validation';

function compileAllSharedSchemas() {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ajv = new Ajv2020({
    strict: true,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
    formats: Object.fromEntries(FormatRegistry.Entries()),
    logger,
  });
  const compile = (schema: object) =>
    ajv.compile({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: sharedSchemaDefinitions,
      ...schema,
    });
  const definitions = new Map(
    Object.keys(sharedSchemaDefinitions).map((name) => [
      name,
      compile({ $ref: `#/$defs/${name}` }),
    ]),
  );
  const operations = new Map(
    sharedOperations.map((operation) => [
      operation,
      compile({ $ref: `#/$defs/${sharedOperationDefinitions[operation]}` }),
    ]),
  );
  const catalog = sharedCatalog.map((tool) => ({
    name: tool.name,
    input: compile(tool.inputSchema),
    output: compile(tool.outputSchema),
  }));
  return { definitions, operations, catalog, logger };
}

let compiled: ReturnType<typeof compileAllSharedSchemas>;
function validator(name: string): ValidateFunction {
  compiled ??= compileAllSharedSchemas();
  const validate = compiled.definitions.get(name);
  if (!validate) throw new Error(`Missing shared schema ${name}`);
  return validate;
}
function expectParity(name: string, value: unknown, expected: boolean) {
  const validate = validator(name);
  expect(validate(value), `${name}: ${JSON.stringify(validate.errors)}`).toBe(expected);
  const schema = sharedDefinition(name);
  expect(Value.Check(schema, value), `${name}: interpreted TypeBox`).toBe(expected);
  expect(compileCheck(schema)(value), `${name}: precompiled TypeBox`).toBe(expected);
}
function definition(name: string): TSchema {
  return sharedSchemaDefinitions[name] as TSchema;
}
function visit(value: unknown, check: (schema: Record<string, unknown>) => void) {
  if (Array.isArray(value)) {
    value.forEach((item) => visit(item, check));
  } else if (value && typeof value === 'object') {
    check(value as Record<string, unknown>);
    Object.values(value).forEach((item) => visit(item, check));
  }
}

const digest = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const envelope = { contractVersion: '1.0', correlationId: 'correlation', requestId: 'request' };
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
const grant = {
  ...envelope,
  scopeId: 'scope',
  poolId: 'pool',
  expectedRevision: 0,
  roles: ['worker'],
  capabilities: [],
  workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'exclusive' }],
  maxConcurrent: 1,
  enabled: true,
};
const candidate = {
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
};
const qaTarget = {
  kind: 'integrated_qa',
  scopeId: 'scope',
  runId: 'run',
  qaAttempt: 0,
  integratedCommitSha: sha,
  integratedTreeSha: sha,
};
const result = {
  target: candidate,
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

describe('TypeBox-backed shared schema definitions', () => {
  it('builds every definition with TypeBox and preserves primitive and container provenance', () => {
    for (const [name, schema] of Object.entries(sharedSchemaDefinitions)) {
      expect(typeof (schema as TSchema)[Kind], name).toBe('string');
    }
    expect(definition('Id')[Kind]).toBe('String');
    expect(definition('VerificationCheckId')[Kind]).toBe('String');
    expect(definition('VerificationStage')[Kind]).toBe('Union');
    expect(definition('Role')[Kind]).toBe('Union');
    expect(definition('VerificationCandidateIdentity')[Kind]).toBe('Object');
    const fields = definition('VerificationCandidateIdentity').properties;
    expect(fields.kind[Kind]).toBe('Literal');
    expect(fields.workAttempt[Kind]).toBe('Integer');
    expect(fields.runId[Kind]).toBe('Unsafe');
    expect(fields.runId.$ref).toBe('#/$defs/Id');
    expect(definition('VerificationGrant').properties.enabled[Kind]).toBe('Boolean');
    expect(definition('VerificationGrant').properties.stages[Kind]).toBe('Array');
    expect(definition('VerificationTargetIdentity').oneOf).toHaveLength(2);
    expect(definition('VerificationTargetIdentity').anyOf).toBeUndefined();
  });

  it('keeps local references and JSON serialization free of incompatible identity metadata', () => {
    let references = 0;
    visit(sharedSchemaDefinitions, (schema) => {
      expect(schema).not.toHaveProperty('$id');
      expect(Object.getOwnPropertySymbols(schema).every((symbol) => symbol === Kind)).toBe(true);
      if ('$ref' in schema) {
        references++;
        expect(schema.$ref).toMatch(/^#\/\$defs\//);
        expect(
          sharedSchemaDefinitions[(schema.$ref as string).slice('#/$defs/'.length)],
        ).toBeDefined();
      }
    });
    expect(references).toBeGreaterThan(0);
    const serialized = JSON.parse(JSON.stringify(sharedSchemaDefinitions));
    expect(serialized.VerificationCandidateIdentity.properties.runId).toEqual({
      $ref: '#/$defs/Id',
    });
    expect(serialized.VerificationCandidateIdentity.additionalProperties).toBe(false);
    expect(serialized.VerificationCandidateIdentity.required).toEqual(Object.keys(candidate));
  });

  it('compiles every definition, operation, and catalog input/output in strict draft 2020 without diagnostics', () => {
    compiled = compileAllSharedSchemas();
    expect([...compiled.definitions.keys()]).toEqual(Object.keys(sharedSchemaDefinitions));
    expect([...compiled.operations.keys()]).toEqual(sharedOperations);
    expect(compiled.catalog.map(({ name }) => name)).toEqual(sharedCatalog.map(({ name }) => name));
    expect(sharedCatalog.map(({ name }) => name).sort()).toEqual(
      sharedOperations.map((operation) => `postbox_shared_${operation}`).sort(),
    );
    for (const { input, output } of compiled.catalog) {
      expect(input).toBeTypeOf('function');
      expect(output).toBeTypeOf('function');
    }
    expect(compiled.logger.log).not.toHaveBeenCalled();
    expect(compiled.logger.warn).not.toHaveBeenCalled();
    expect(compiled.logger.error).not.toHaveBeenCalled();
  });
});

describe('shared JSON Schema and precompiled TypeBox parity', () => {
  it('preserves required fields, closed objects, literals, and numeric bounds', () => {
    expectParity('GrantPutInput', grant, true);
    const scope = {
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
    };
    for (const pactTimeoutSeconds of [
      0,
      1,
      1.5,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expectParity(
        'ScopePutInput',
        { ...scope, pactTimeoutSeconds },
        pactTimeoutSeconds === 1 || pactTimeoutSeconds === Number.MAX_SAFE_INTEGER,
      );
    }
    for (const maxConcurrent of [0, 1, 32, 33, 1.5]) {
      expectParity('GrantPutInput', { ...grant, maxConcurrent }, [1, 32].includes(maxConcurrent));
    }
    for (const workAttempt of [-1, 0, 1, 1.5]) {
      expectParity(
        'VerificationCandidateIdentity',
        { ...candidate, workAttempt },
        [0, 1].includes(workAttempt),
      );
    }
    for (const key of Object.keys(candidate)) {
      const missing = { ...candidate } as Record<string, unknown>;
      delete missing[key];
      expectParity('VerificationCandidateIdentity', missing, false);
    }
    for (const invalid of [
      null,
      [],
      0,
      true,
      { ...candidate, unexpected: true },
      { ...candidate, kind: 'integrated_qa' },
    ]) {
      expectParity('VerificationCandidateIdentity', invalid, false);
    }
    expectParity(
      'GrantPutInput',
      { ...grant, workspaces: [{ ...grant.workspaces[0], unexpected: true }] },
      false,
    );
    expectParity('GrantPutInput', { ...grant, contractVersion: '2.0' }, false);
    expectParity('GrantPutInput', { ...grant, enabled: 'true' }, false);
  });

  it('preserves string and collection boundaries, uniqueness, and nullable unions', () => {
    for (const length of [0, 1, 128, 129]) {
      expectParity('VerificationCheckId', 'c'.repeat(length), length >= 1 && length <= 128);
    }
    for (const count of [0, 32, 33]) {
      expectParity(
        'TaskInput',
        { ...task, contracts: Array.from({ length: count }, (_, index) => `contract-${index}`) },
        count <= 32,
      );
    }
    expectParity('TaskInput', { ...task, dependsOn: ['dependency', 'dependency'] }, false);
    const finding = {
      id: 'finding',
      severity: 'P1',
      filePath: null,
      line: null,
      inDiff: false,
      title: 'Finding',
      detail: 'Details',
    };
    expectParity('ReviewFinding', finding, true);
    expectParity('ReviewFinding', { ...finding, filePath: 'src/file.ts', line: 1 }, true);
    expectParity('ReviewFinding', { ...finding, line: 0 }, false);
    expectParity('ReviewFinding', { ...finding, filePath: 1 }, false);
  });

  it('keeps surrogate-safe code-point contract bounds for astral and unpaired Unicode', () => {
    for (const unit of ['a', '😀', '\ud800', '\udc00']) {
      for (const length of [1, 256, 257]) {
        expectParity('TaskInput', { ...task, contracts: [unit.repeat(length)] }, length <= 256);
      }
    }
    for (const valid of ['a'.repeat(255) + '😀', '😀'.repeat(255) + '\ud800', '\ud800a\udc00']) {
      expectParity('TaskInput', { ...task, contracts: [valid] }, true);
    }
    for (const invalid of ['', ' \t\n', 'a'.repeat(256) + '😀', '😀'.repeat(256) + '\udc00']) {
      expectParity('TaskInput', { ...task, contracts: [invalid] }, false);
    }
    // Other min/maxLength strings intentionally retain the adapter's UTF-16
    // behavior; the existing precompiled suite covers parseSharedInput's fallback.
    const unicodeTitle = { ...task, title: '😀'.repeat(200) };
    expect(validator('TaskInput')(unicodeTitle)).toBe(true);
    expect(Value.Check(sharedDefinition('TaskInput'), unicodeTitle)).toBe(false);
    expect(compileCheck(sharedDefinition('TaskInput'))(unicodeTitle)).toBe(false);
    expect(validator('TaskInput')({ ...task, title: '😀'.repeat(201) })).toBe(false);
  });

  it('retains qaOnlyRoles across grant inputs, host inputs, and grant views', () => {
    const host = {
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
    };
    const view = {
      scopeId: 'scope',
      poolId: 'pool',
      ownerUserId: 'owner',
      revision: 0,
      enabled: true,
      roles: ['worker'],
      capabilities: [],
      workspaceIds: ['workspace'],
      maxConcurrent: 1,
    };
    for (const [name, fixture] of [
      ['GrantPutInput', grant],
      ['HostRegisterInput', host],
      ['GrantView', view],
    ] as const) {
      expectParity(name, fixture, true);
      expectParity(name, { ...fixture, roles: ['worker'], capabilities: ['qa'] }, true);
      expectParity(name, { ...fixture, roles: ['planner', 'worker', 'reviewer', 'qa'] }, true);
      expectParity(
        name,
        { ...fixture, roles: ['planner', 'worker', 'reviewer', 'qa', 'dev'] },
        false,
      );
      expectParity(name, { ...fixture, roles: [], capabilities: ['qa'] }, true);
      expectParity(name, { ...fixture, roles: [], capabilities: [] }, false);
      expectParity(name, { ...fixture, roles: [], capabilities: ['worker'] }, false);
      expectParity(name, { ...fixture, roles: ['worker', 'worker'] }, false);
      expectParity(name, { ...fixture, roles: ['invalid'] }, false);
    }
  });

  it('retains anyOf and oneOf semantics, including multiple anyOf matches', () => {
    expectParity('VerificationRuleMatch', { labels: [] }, true);
    expectParity('VerificationRuleMatch', { paths: [] }, true);
    expectParity('VerificationRuleMatch', { labels: [], paths: [] }, true);
    expectParity('VerificationRuleMatch', {}, false);
    expectParity('VerificationRuleMatch', { roles: ['worker'] }, false);
    expectParity('VerificationTargetIdentity', candidate, true);
    expectParity('VerificationTargetIdentity', qaTarget, true);
    expectParity('VerificationTargetIdentity', { ...candidate, ...qaTarget }, false);
    expectParity('VerificationTargetIdentity', { ...candidate, kind: 'unknown' }, false);
  });

  it('preserves conditional required and forbidden fields and verification outcome bindings', () => {
    const blackboard = { ...envelope, scopeId: 'scope' };
    expectParity('BlackboardInput', blackboard, true);
    expectParity('BlackboardInput', { ...blackboard, sessionId: 'session' }, false);
    expectParity('BlackboardInput', { ...blackboard, generation: 0 }, false);
    expectParity('BlackboardInput', { ...blackboard, sessionId: 'session', generation: 0 }, true);
    const claim = {
      ...envelope,
      runId: 'run',
      sessionId: 'session',
      generation: 0,
      kind: 'qa',
      processInstanceId: 'process',
      invitationMessageId: 'invitation',
      expectedAttempt: 0,
      expectedIntegrationSha: sha,
    };
    expectParity('ClaimInput', claim, true);
    expectParity('ClaimInput', { ...claim, taskId: 'task' }, false);
    const missingSha = { ...claim } as Record<string, unknown>;
    delete missingSha.expectedIntegrationSha;
    expectParity('ClaimInput', missingSha, false);
    expectParity('VerificationCheckResult', result, true);
    expectParity('VerificationCheckResult', { ...result, reason: 'assertion_failed' }, false);
    expectParity('VerificationCheckResult', { ...result, stage: 'qa' }, false);
    expectParity('VerificationCheckResult', { ...result, stage: 'qa', target: qaTarget }, true);
    const check = { name: 'test', status: 'pass', evidenceDigest: digest, verification: result };
    expectParity('Check', check, true);
    expectParity('Check', { ...check, status: 'fail' }, false);
    expectParity(
      'Check',
      {
        ...check,
        status: 'fail',
        verification: { ...result, outcome: 'assertion_failure', reason: 'assertion_failed' },
      },
      true,
    );
  });
});
