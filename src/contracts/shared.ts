import { FormatRegistry, Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { PostboxError } from '../domain/errors';
import {
  CLASS_C_REASON_CATEGORIES,
  SHARED_ROLES,
  type SharedInputs,
  type SharedOperation,
  type SharedTacticalDecisionInput,
} from '../domain/shared';
import { conforms } from './validation';

const legacy = catalog.$defs;
const ref = (name: string) => ({ $ref: '#/$defs/' + name });
const values = (...choices: string[]) => ({ type: 'string', enum: choices });
const string = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const count = { type: 'integer', minimum: 0 };
const issueNumber = { type: 'integer', minimum: 1 };
const flag = { type: 'boolean' };
const gitSha = { type: 'string', pattern: '^[a-f0-9]{40}([a-f0-9]{24})?$' };
const token = legacy.LeaseRenewInput.properties.token;
const list = (items: object, maxItems: number) => ({ type: 'array', items, maxItems });
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
const roles = { ...legacy.GrantPutInput.properties.roles, minItems: 0, maxItems: 4 };
const qaOnlyRoles = [
  {
    anyOf: [
      { properties: { roles: { ...roles, minItems: 1 } } },
      {
        properties: {
          capabilities: {
            ...legacy.GrantPutInput.properties.capabilities,
            contains: { const: 'qa' },
          },
        },
      },
    ],
  },
];
const scopeOptions = {
  qaStage: values('required', 'off'),
  baseBranch: string(255),
  strictIssueSections: flag,
};
const assignmentKind = values('planning', 'work', 'review', 'qa');
const waitReason = values(
  'none',
  'waiting_on_planner',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
  'waiting_on_dependencies',
  'waiting_on_worker_slot',
  'waiting_on_reviewer_slot',
  'waiting_on_qa_slot',
  'quota_hibernating',
  'memory_pressure',
  'integration_conflict',
  'silent_member',
);
const reasonCategory = values(...CLASS_C_REASON_CATEGORIES);
const questionProperties = {
  runId: ref('Id'),
  taskId: ref('Id'),
  question: string(2048),
  numberedQuestions: { ...list(string(2048), 12), minItems: 1 },
  reasonCategory,
  impactedBoundary: string(512),
};
const envelope = {
  contractVersion: { type: 'string', const: '1.0' },
  correlationId: ref('Id'),
  requestId: ref('Id'),
};
const reviewFinding = object(
  {
    id: ref('Id'),
    severity: values('P1', 'P2', 'P3'),
    filePath: { anyOf: [string(4096), { type: 'null' }] },
    line: { anyOf: [issueNumber, { type: 'null' }] },
    inDiff: flag,
    title: string(200),
    detail: string(8192),
    class: { anyOf: [values('security', 'data_loss', 'auth', 'standard'), { type: 'null' }] },
    disposition: values('blocking', 'advisory', 'deferred'),
    deleteOrSimplifyTarget: { anyOf: [string(4096), { type: 'null' }] },
    sourceRedFlagCode: {
      anyOf: [
        values(
          'SKIPPED_OR_FOCUSED_TEST',
          'TYPE_OR_LINT_SUPPRESSION',
          'EMPTY_CATCH_OR_SWALLOWED_ERROR',
          'NEW_SOURCE_WITHOUT_TESTS',
          'SUSPECTED_SECRET_LITERAL',
          'UNSAFE_CLOSURE_KEYWORD',
          'CUSTOM_QUALITY_CHECK_WARNING',
        ),
        { type: 'null' },
      ],
    },
  },
  ['id', 'severity', 'filePath', 'line', 'inDiff', 'title', 'detail'],
);
const qaReportProperties = {
  runId: ref('Id'),
  attempt: count,
  reviewedIntegrationSha: gitSha,
  verdict: values('QA_PASS', 'QA_FAIL'),
  criteriaChecks: list(
    object({ criterion: string(2048), passed: flag, evidence: string(8192) }, [
      'criterion',
      'passed',
    ]),
    100,
  ),
  commandEvidence: list(
    object({ command: string(2048), exitCode: { type: 'integer' }, evidence: string(8192) }, [
      'command',
      'exitCode',
    ]),
    32,
  ),
  findings: list(ref('ReviewFinding'), 100),
};
const decisionProperties = {
  id: ref('Id'),
  tenantId: ref('Id'),
  crewRunId: ref('Id'),
  taskId: { anyOf: [ref('Id'), { type: 'null' }] },
  decisionClass: values('A', 'B', 'C'),
  question: { type: 'string' },
  choice: { type: 'string' },
  rationale: { type: 'string' },
  alternativesRejected: { type: 'array', items: { type: 'string' } },
  decidedBy: ref('Id'),
  createdAt: ref('Time'),
  attempt: count,
};
const taskDecisions = {
  type: 'array',
  items: object(
    decisionProperties,
    Object.keys(decisionProperties).filter((key) => key !== 'attempt'),
  ),
};
function forbid(...fields: string[]) {
  return { not: { anyOf: fields.map((field) => ({ required: [field] })) } };
}
const isQa = { properties: { kind: { const: 'qa' } } };
function withQaBinding(
  schema: typeof legacy.ClaimInput | typeof legacy.LeaseRenewInput | typeof legacy.LeaseSummary,
  shaField: 'expectedIntegrationSha' | 'reviewedIntegrationSha',
  attemptField: 'expectedAttempt' | 'attempt',
  qaForbidden: string[],
) {
  return {
    ...schema,
    properties: { ...schema.properties, kind: assignmentKind, [shaField]: gitSha },
    allOf: [
      {
        if: isQa,
        then: {
          required: [attemptField, shaField],
          ...forbid(...qaForbidden),
          ...(schema === legacy.LeaseRenewInput
            ? { properties: { processState: { const: 'running' } } }
            : {}),
        },
        else: { ...forbid(shaField), allOf: schema.allOf },
      },
      ...(schema === legacy.LeaseRenewInput ? [legacy.LeaseRenewInput.allOf[1]] : []),
    ],
  };
}
const statusView = {
  ...legacy.RunView,
  properties: {
    ...legacy.RunView.properties,
    stage: values('clarifying', 'queued', 'in_dev', 'in_review', 'in_qa', 'delivered'),
    waitReason,
    ownerNeeded: flag,
    questions: { type: 'array', items: ref('QuestionThreadView') },
    qaAttempt: count,
    qaState: values('idle', 'in_qa', 'passed', 'failed'),
    reviewedIntegrationSha: gitSha,
    qaReports: { type: 'array', items: ref('QaVerificationReport') },
    deliveryPr: ref('DeliveryPullRequest'),
    followUpIssues: { type: 'array', items: ref('FollowUpIssueRecord') },
    decisionsDigest: taskDecisions,
  },
};
const qaBusProperties = {
  messageId: ref('Id'),
  correlationId: ref('Id'),
  scopeId: ref('Id'),
  runId: ref('Id'),
  summary: string(2048),
  createdAt: ref('Time'),
  attempt: count,
  reviewedIntegrationSha: gitSha,
};
const extendedDefinitions: Record<string, unknown> = {
  Role: values(...SHARED_ROLES),
  TaskInput: {
    ...legacy.TaskInput,
    properties: { ...legacy.TaskInput.properties, role: values('worker', 'dev') },
  },
  ScopePutInput: {
    ...legacy.ScopePutInput,
    properties: { ...legacy.ScopePutInput.properties, ...scopeOptions },
  },
  ScopeView: {
    ...legacy.ScopeView,
    properties: { ...legacy.ScopeView.properties, ...scopeOptions },
  },
  GrantPutInput: {
    ...legacy.GrantPutInput,
    properties: { ...legacy.GrantPutInput.properties, roles },
    allOf: qaOnlyRoles,
  },
  HostRegisterInput: {
    ...legacy.HostRegisterInput,
    properties: { ...legacy.HostRegisterInput.properties, roles },
    allOf: qaOnlyRoles,
  },
  GrantView: {
    ...legacy.GrantView,
    properties: { ...legacy.GrantView.properties, roles },
    allOf: qaOnlyRoles,
  },
  SessionView: {
    ...legacy.SessionView,
    properties: { ...legacy.SessionView.properties, roles },
  },
  ClaimInput: withQaBinding(legacy.ClaimInput, 'expectedIntegrationSha', 'expectedAttempt', [
    'taskId',
    'expectedSourceDigest',
    'expectedPlanningAttempt',
    'designReviewReceiptId',
  ]),
  LeaseRenewInput: withQaBinding(legacy.LeaseRenewInput, 'expectedIntegrationSha', 'attempt', [
    'taskId',
    'planningAttempt',
  ]),
  LeaseSummary: withQaBinding(legacy.LeaseSummary, 'reviewedIntegrationSha', 'attempt', [
    'taskId',
    'planningAttempt',
  ]),
  LeaseView: {
    ...legacy.LeaseView,
    properties: { ...legacy.LeaseView.properties, kind: assignmentKind },
  },
  OutcomeInput: {
    ...legacy.OutcomeInput,
    properties: {
      ...legacy.OutcomeInput.properties,
      decisions: ref('TacticalDecisions'),
    },
  },
  TacticalDecisions: list(
    object({ what: string(512), why: string(512), alternative: string(512) }),
    12,
  ),
  ReviewInput: {
    ...legacy.ReviewInput,
    properties: { ...legacy.ReviewInput.properties, findings: list(ref('ReviewFinding'), 100) },
  },
  ReviewFinding: reviewFinding,
  MemberView: {
    ...legacy.MemberView,
    properties: { ...legacy.MemberView.properties, role: ref('Role') },
  },
  TaskView: {
    ...legacy.TaskView,
    properties: { ...legacy.TaskView.properties, decisions: taskDecisions },
  },
  ExecutionAssignment: {
    ...legacy.ExecutionAssignment,
    properties: { ...legacy.ExecutionAssignment.properties, decisions: taskDecisions },
  },
  PlanningAssignment: {
    ...legacy.PlanningAssignment,
    properties: { ...legacy.PlanningAssignment.properties, decisions: taskDecisions },
  },
  QaAssignment: object({
    assignmentId: ref('Id'),
    kind: { const: 'qa' },
    runId: ref('Id'),
    attempt: count,
    reviewedIntegrationSha: gitSha,
    memberId: ref('Id'),
    sessionId: ref('Id'),
    generation: count,
    workspaceId: ref('Id'),
    leaseExpiresAt: ref('Time'),
    token,
    requiredChecks: legacy.ExecutionAssignment.properties.requiredChecks,
    context: string(8192),
    artifacts: legacy.ExecutionAssignment.properties.artifacts,
    leaseRevision: count,
    processInstanceId: ref('Id'),
    progressSequence: count,
    noProgressDeadlineAt: ref('Time'),
    continuousDeadlineAt: ref('Time'),
    renewBy: ref('Time'),
  }),
  AssignmentView: { oneOf: [...legacy.AssignmentView.oneOf, ref('QaAssignment')] },
  RunView: statusView,
  StatusView: statusView,
  BusEnvelope: {
    oneOf: [
      ...legacy.BusEnvelope.oneOf,
      object({
        ...qaBusProperties,
        kind: { const: 'qa_available' },
        capabilities: legacy.DiscoveryBusEnvelope.properties.capabilities,
      }),
      object({
        ...qaBusProperties,
        kind: values('qa_assigned', 'assignment_fenced'),
        assignmentKind: { const: 'qa' },
        assignmentId: ref('Id'),
        generation: count,
      }),
    ],
  },
  QuestionAskInput: {
    ...object({ ...envelope, ...questionProperties, sessionId: ref('Id'), generation: count }, [
      ...Object.keys(envelope),
      'runId',
      'question',
      'reasonCategory',
      'impactedBoundary',
    ]),
    allOf: [
      {
        if: { required: ['sessionId'] },
        then: { required: ['generation'] },
        else: forbid('generation'),
      },
    ],
  },
  QuestionSyncInput: object({ ...envelope, runId: ref('Id') }),
  QuestionThreadView: object(
    {
      ...questionProperties,
      questionId: ref('Id'),
      githubIssueNumber: issueNumber,
      questionCommentId: ref('RemoteId'),
      askedAt: ref('Time'),
      status: values('open', 'answered', 'superseded'),
      answerCommentId: ref('RemoteId'),
      answeredByLogin: ref('Id'),
    },
    [
      'questionId',
      'runId',
      'githubIssueNumber',
      'question',
      'reasonCategory',
      'impactedBoundary',
      'askedAt',
      'status',
    ],
  ),
  QuestionSyncView: object(
    {
      runId: ref('Id'),
      questions: { type: 'array', items: ref('QuestionThreadView') },
      waitReason,
      ownerNeeded: flag,
    },
    ['runId', 'questions'],
  ),
  QaSubmitInput: object({
    ...envelope,
    ...qaReportProperties,
    sessionId: ref('Id'),
    generation: count,
    processInstanceId: ref('Id'),
    assignmentId: ref('Id'),
    token,
    headSha: gitSha,
    observedTreeSha: gitSha,
    worktreeDirty: flag,
  }),
  QaVerificationReport: object(qaReportProperties),
  QaSubmitView: object(
    { ...qaReportProperties, deliveryPr: ref('DeliveryPullRequest') },
    Object.keys(qaReportProperties),
  ),
  DeliveryPullRequest: object({
    runId: ref('Id'),
    prNumber: issueNumber,
    prUrl: { type: 'string', format: 'uri' },
    headBranch: string(255),
    headSha: gitSha,
    baseBranch: string(255),
    updatedAt: ref('Time'),
  }),
  FollowUpIssueRecord: object({
    findingId: ref('Id'),
    issueId: ref('RemoteId'),
    issueNumber,
    issueUrl: { type: 'string', format: 'uri' },
  }),
};
const allDefinitions: Record<string, unknown> = { ...legacy, ...extendedDefinitions };

/** Resolve the reviewed catalog into self-contained schemas for HTTP and MCP. */
function resolveSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolveSchema);
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  if (typeof object.$ref === 'string') {
    const name = object.$ref.replace('#/$defs/', '');
    const definition = allDefinitions[name];
    if (!definition) throw new Error('unknown shared contract reference');
    return resolveSchema(definition);
  }
  return Object.fromEntries(
    Object.entries(object).map(([key, item]) => [key, resolveSchema(item)]),
  );
}
const definitions = {
  admit: 'AdmitInput',
  plan: 'PlanInput',
  reconcile: 'ReconcileInput',
  scope_put: 'ScopePutInput',
  grant_put: 'GrantPutInput',
  host_register: 'HostRegisterInput',
  heartbeat: 'HeartbeatInput',
  status: 'StatusInput',
  claim: 'ClaimInput',
  lease_renew: 'LeaseRenewInput',
  outcome: 'OutcomeInput',
  review: 'ReviewInput',
  recover: 'RecoverInput',
  inbox: 'InboxInput',
  inbox_ack: 'InboxAckInput',
  change_request: 'ChangeRequestInput',
  change_decide: 'ChangeDecideInput',
  change_amend: 'ChangeAmendInput',
  question_ask: 'QuestionAskInput',
  question_sync: 'QuestionSyncInput',
  qa_submit: 'QaSubmitInput',
} as const satisfies Record<SharedOperation, string>;
export const sharedOperations = Object.keys(definitions) as SharedOperation[];
const pipelineTools = [
  [
    'question_ask',
    '/v1/shared/questions/ask',
    'QuestionThreadView',
    'Ask for a product or scope decision on the parent issue.',
  ],
  [
    'question_sync',
    '/v1/shared/questions/sync',
    'QuestionSyncView',
    'Synchronize verified owner replies from GitHub.',
  ],
  [
    'qa_submit',
    '/v1/shared/qa/verdicts',
    'QaSubmitView',
    'Submit acceptance verification for the leased integration revision.',
  ],
] as const;
export const sharedCatalog = [
  ...catalog.tools,
  ...pipelineTools.map(([operation, path, output, description]) => ({
    name: `postbox_shared_${operation}`,
    description,
    http: { method: 'POST', path },
    inputSchema: ref(definitions[operation]),
    outputSchema: ref(output),
    deliveryPhase: '045',
  })),
];
FormatRegistry.Set('uri', (value) => {
  try {
    return Boolean(new URL(value).protocol);
  } catch {
    return false;
  }
});
FormatRegistry.Set(
  'date-time',
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)),
);

/** Preserve reviewed conditionals as boolean schema intersections, including
 * cross-kind forbidden fields. All exported tool inputs remain object schemas. */
function toTypeBox(value: unknown, inherited: Record<string, unknown> = {}): TSchema {
  const schema = value as Record<string, unknown>;
  const properties = (schema.properties ?? inherited.properties ?? {}) as Record<string, unknown>;
  const context = { type: 'object', properties };
  const type = schema.type ?? (schema.properties || schema.required ? 'object' : inherited.type);
  let base: TSchema = Type.Unknown();
  if (schema.const !== undefined) base = Type.Literal(schema.const as string);
  else if (Array.isArray(schema.enum))
    base = Type.Union(schema.enum.map((item) => Type.Literal(item as string)));
  else if (type === 'object') {
    const required = (schema.required as string[]) ?? [];
    const declared = (schema.properties as Record<string, unknown>) ?? {};
    const keys = new Set([...Object.keys(declared), ...required]);
    const fields = Object.fromEntries(
      [...keys].map((key) => {
        const field = toTypeBox(
          declared[key] ?? {},
          (properties[key] as Record<string, unknown>) ?? {},
        );
        return [key, required.includes(key) ? field : Type.Optional(field)];
      }),
    );
    base = Type.Object(fields, { additionalProperties: schema.additionalProperties !== false });
  } else if (type === 'array')
    base = Type.Array(toTypeBox(schema.items ?? inherited.items), {
      ...schema,
      ...(schema.contains ? { contains: toTypeBox(schema.contains) } : {}),
    });
  else if (type === 'integer') base = Type.Integer({ ...inherited, ...schema });
  else if (type === 'number' || schema.minimum !== undefined || schema.maximum !== undefined)
    base = Type.Number({ ...inherited, ...schema });
  else if (type === 'boolean') base = Type.Boolean(schema);
  else if (type === 'string') base = Type.String({ ...inherited, ...schema });
  else if (type === 'null') base = Type.Null();
  const constraints: TSchema[] = [base];
  if (Array.isArray(schema.allOf))
    constraints.push(...schema.allOf.map((child) => toTypeBox(child, context)));
  if (Array.isArray(schema.anyOf))
    constraints.push(Type.Union(schema.anyOf.map((child) => toTypeBox(child, context))));
  if (Array.isArray(schema.oneOf)) {
    const alternatives = schema.oneOf.map((child) => toTypeBox(child, context));
    constraints.push(
      Type.Union(
        alternatives.map((choice, index) =>
          Type.Intersect([
            choice,
            ...alternatives.filter((_, other) => other !== index).map((other) => Type.Not(other)),
          ]),
        ),
      ),
    );
  }
  if (schema.not) constraints.push(Type.Not(toTypeBox(schema.not, context)));
  if (schema.if) {
    const condition = toTypeBox(schema.if, context);
    constraints.push(
      Type.Union([
        Type.Intersect([condition, toTypeBox(schema.then ?? {}, context)]),
        Type.Intersect([Type.Not(condition), toTypeBox(schema.else ?? {}, context)]),
      ]),
    );
  }
  return constraints.length === 1
    ? base
    : Type.Intersect(constraints, type === 'object' ? { type: 'object' } : {});
}
const resolvedDefinitions = new Map<string, TSchema>();
export function sharedDefinition(name: string): TSchema {
  const resolved = resolvedDefinitions.get(name);
  if (resolved) return resolved;
  const definition = allDefinitions[name];
  if (!definition) throw new Error('unknown shared definition');
  const schema = toTypeBox(resolveSchema(definition));
  resolvedDefinitions.set(name, schema);
  return schema;
}
const schemas = Object.fromEntries(
  sharedOperations.map((operation) => [operation, sharedDefinition(definitions[operation])]),
) as Record<SharedOperation, TSchema>;
export function sharedSchema(operation: SharedOperation): TSchema {
  return schemas[operation];
}
export function parseSharedInput<K extends SharedOperation>(
  operation: K,
  input: unknown,
): SharedInputs[K] {
  if (
    operation === 'outcome' &&
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    'decisions' in input
  ) {
    const { decisions, ...outcome } = input;
    if (
      !Value.Check(sharedSchema(operation), outcome) ||
      !conforms(sharedDefinition('TacticalDecisions'), decisions)
    )
      throw new PostboxError('BAD_REQUEST', 'invalid shared request');
    return {
      ...outcome,
      decisions: (decisions as SharedTacticalDecisionInput[]).map(({ what, why, alternative }) => ({
        what: what.trim(),
        why: why.trim(),
        alternative: alternative.trim(),
      })),
    } as SharedInputs[K];
  }
  if (!Value.Check(sharedSchema(operation), input)) {
    const message =
      operation === 'question_ask'
        ? 'Invalid GitHub question. Provide a Class C reason and impacted boundary. Record tactical choices as Class B decisions.'
        : 'invalid shared request';
    throw new PostboxError('BAD_REQUEST', message);
  }
  return input as SharedInputs[K];
}

/** Private provisioning is validated before opening/seeding application state. */
const idSchema = toTypeBox(catalog.$defs.Id);
/** Accept only correlation IDs that satisfy the reviewed shared Id contract. */
export function sharedCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && Value.Check(idSchema, value) ? value : undefined;
}
const workspaceSchema = toTypeBox(resolveSchema(catalog.$defs.Workspace));
const repositorySchema = Type.Object(
  {
    installationId: toTypeBox(catalog.$defs.RemoteId),
    repositoryId: toTypeBox(catalog.$defs.RemoteId),
  },
  { additionalProperties: false },
);
const credentialSchema = Type.Object(
  {
    id: idSchema,
    audience: Type.Literal('shared-v1'),
    tokenHash: toTypeBox(catalog.$defs.Digest),
    userId: idSchema,
    poolId: Type.Union([idSchema, Type.Null()]),
    scopeIds: Type.Array(idSchema, { maxItems: 32, uniqueItems: true }),
    permissions: Type.Array(
      Type.Union(
        ['operator', 'contribute', 'plan', 'watch', 'audit', 'reconcile'].map((value) =>
          Type.Literal(value),
        ),
      ),
      { maxItems: 6, uniqueItems: true },
    ),
    repositories: Type.Array(repositorySchema, { maxItems: 32, uniqueItems: true }),
    roles: Type.Array(sharedDefinition('Role'), { maxItems: 4, uniqueItems: true }),
    capabilities: Type.Array(idSchema, { maxItems: 32, uniqueItems: true }),
    workspaces: Type.Array(workspaceSchema, { maxItems: 32, uniqueItems: true }),
    maxConcurrent: Type.Integer({ minimum: 1, maximum: 32 }),
    expiresAt: Type.String(),
    revokedAt: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);
export function validateSharedConfiguration(
  config: import('../domain/shared').SharedConfiguration,
): void {
  if (
    !config ||
    typeof config.collaborationId !== 'string' ||
    config.collaborationId.length < 1 ||
    config.collaborationId.length > 120 ||
    typeof config.keyId !== 'string' ||
    config.keyId.length < 1 ||
    config.keyId.length > 128 ||
    !(config.replayKey instanceof Uint8Array) ||
    config.replayKey.length !== 32 ||
    typeof config.verifyRepository !== 'function' ||
    !Array.isArray(config.credentials) ||
    !config.credentials.length ||
    !config.credentials.every(
      (credential) =>
        Value.Check(credentialSchema, credential) &&
        (credential.roles.length > 0 ||
          credential.capabilities.includes('qa') ||
          !credential.permissions.some(
            (permission) => permission === 'contribute' || permission === 'plan',
          )) &&
        Number.isFinite(Date.parse(credential.expiresAt)) &&
        (credential.revokedAt === null || Number.isFinite(Date.parse(credential.revokedAt))),
    )
  ) {
    throw new Error(
      'valid private shared registry, replay key and repository verifier are required',
    );
  }
  if (
    new Set(config.credentials.map((c) => c.id)).size !== config.credentials.length ||
    new Set(config.credentials.map((c) => c.tokenHash)).size !== config.credentials.length
  )
    throw new Error('duplicate shared credential');
  validateSharedCoordinationConfiguration(config);
}

export function validateSharedCoordinationConfiguration(
  config: import('../domain/shared').SharedConfiguration,
): void {
  if (
    config.acceptedDesigns !== undefined &&
    (!Array.isArray(config.acceptedDesigns) ||
      !config.acceptedDesigns.every(
        (entry) =>
          Value.Check(sharedDefinition('AcceptedDesignEntry'), entry) &&
          entry.receiptId === entry.receipt.id &&
          entry.receipt.authorMemberId !== entry.receipt.reviewerMemberId &&
          Number.isSafeInteger(entry.registryRevision),
      ))
  )
    throw new Error('invalid private accepted-design registry');
  if (
    config.acceptedDesigns &&
    new Set(config.acceptedDesigns.map((entry) => entry.receiptId)).size !==
      config.acceptedDesigns.length
  )
    throw new Error('duplicate accepted-design selector');
  if (
    config.artifactOrigins !== undefined &&
    (!Array.isArray(config.artifactOrigins) ||
      !config.artifactOrigins.every((origin) => {
        try {
          const url = new URL(origin);
          return (
            !url.username &&
            !url.password &&
            (url.protocol === 'https:' ||
              (url.protocol === 'http:' &&
                ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) &&
            url.origin === origin
          );
        } catch {
          return false;
        }
      }))
  )
    throw new Error('invalid private artifact origins');
  for (const [name, min, max] of [
    ['noProgressMs', 60_000, 3_600_000],
    ['continuousMs', 60_000, 86_400_000],
  ] as const) {
    const value = config.leasePolicy?.[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
      throw new Error('invalid private lease policy');
  }
}
