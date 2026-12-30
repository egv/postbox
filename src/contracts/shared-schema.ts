import { Type, type TSchema } from '@sinclair/typebox';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { PEER_RELATION_KINDS } from '../domain/cross-crew';
import {
  CLASS_C_REASON_CATEGORIES,
  EVIDENCE_ONLY_CATEGORIES,
  SHARED_ROLES,
  TASK_DELIVERY_MODES,
  VERIFICATION_JOB_GENERATION_STATES,
  VERIFICATION_JOB_STATES,
  VERIFICATION_STAGES,
  type SharedOperation,
} from '../domain/shared';
import {
  MAX_CAPABILITY_TAGS,
  MAX_CAPABILITY_TAG_LENGTH,
  MAX_CHECK_ID_LENGTH,
  MAX_CHECK_PINS,
  MAX_GLOB_PATTERN_LENGTH,
  MAX_PLACEMENT_RULES,
  MAX_REQUIRED_CHECKS,
  PLACEMENT_ROLES,
} from '../domain/placement-rules';
import {
  ASSERTION_FAILURE_REASONS,
  PASS_VERIFICATION_REASONS,
  UNAVAILABLE_VERIFICATION_REASONS,
  UNKNOWN_VERIFICATION_REASONS,
  VERIFICATION_OUTCOMES,
  VERIFICATION_REASONS,
} from '../domain/verification';

const legacy = catalog.$defs;
const ref = (name: string) => Type.Ref('#/$defs/' + name);
// The shared resolver needs the string type when this union is nested in a matcher.
const values = (...choices: string[]) =>
  Type.Union(
    choices.map((choice) => Type.Literal(choice)),
    { type: 'string' },
  );
const string = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const count = Type.Integer({ minimum: 0 });
const issueNumber = Type.Integer({ minimum: 1 });
const flag = Type.Boolean();
const gitSha = Type.String({ pattern: '^[a-f0-9]{40}([a-f0-9]{24})?$' });
const token = Type.Unsafe(legacy.LeaseRenewInput.properties.token);
const list = (items: TSchema, maxItems: number) => Type.Array(items, { maxItems });
const object = (properties: Record<string, TSchema>, required = Object.keys(properties)) => ({
  ...Type.Object(
    Object.fromEntries(
      Object.entries(properties).map(([key, schema]) => [
        key,
        required.includes(key) ? schema : Type.Optional(schema),
      ]),
    ),
    { additionalProperties: false },
  ),
  required,
});
const territory = Type.Array(Type.String());
// Match normalizeTerritory's lexical rules while still accepting prefixes that
// need canonicalization (./, repeated separators, and trailing separators).
const pactTerritory = Type.Array(
  Type.String({
    minLength: 1,
    pattern:
      '^(?!/)(?![a-zA-Z]:)(?![\\s\\S]*[\\\\\\u0000*?\\[\\]])' +
      '(?!(?:[^/]*/)*\\.\\.(?:/|(?![\\s\\S])))' +
      '(?!(?:\\.?/)*\\.?(?![\\s\\S]))[\\s\\S]+$',
  }),
);
// JSON Schema lengths count code points, but the bridge's Value.Check counts UTF-16
// units. Count pairs and unpaired units explicitly, with disjoint alternatives so
// oversized astral strings cannot backtrack into individual surrogate halves.
const codePointString = (maxLength: number, nonBlank = true) =>
  Type.String({
    minLength: 1,
    pattern:
      '^' +
      (nonBlank ? '(?=[\\s\\S]*\\S)' : '') +
      '(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\uD800-\\uDBFF]|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])){1,' +
      maxLength +
      '}' +
      '(?![\\s\\S])',
  });
const contracts = list(codePointString(256), 32);
const peerRelationDeclaration = (territory: TSchema) =>
  object(
    {
      kind: values(...PEER_RELATION_KINDS),
      targetRunId: ref('Id'),
      taskKeys: { ...list(ref('Id'), 100), uniqueItems: true },
      upstreamTaskId: ref('Id'),
      gitMode: values('wait_only', 'rebase_onto_peer'),
      reason: string(2048),
      territory,
      contracts,
    },
    ['kind', 'targetRunId'],
  );
// Read views retain their existing declaration limits, including relation territory.
const crossCrewDeclarations = {
  territory,
  contracts,
  peerRelations: Type.Array(peerRelationDeclaration(territory)),
};
// Coordinator wire inputs reject invalid territory prefixes while preserving wire capacities.
const writeDeclarations = {
  ...crossCrewDeclarations,
  territory: pactTerritory,
  peerRelations: Type.Array(ref('PeerRelationDeclaration')),
};
// Runner-local planner proposals enforce blackboard projection bounds before HTTP submission.
const plannerTerritory = list(
  Type.String({
    ...pactTerritory.items,
    pattern: `(?=${codePointString(1024, false).pattern})${pactTerritory.items.pattern}`,
  }),
  32,
);
const plannerDeclarations = {
  ...crossCrewDeclarations,
  territory: plannerTerritory,
  peerRelations: Type.Array(peerRelationDeclaration(plannerTerritory)),
};
function taskInputSchema(declarations: Record<string, TSchema>, description?: TSchema) {
  return Type.Unsafe({
    ...legacy.TaskInput,
    properties: {
      ...legacy.TaskInput.properties,
      ...(description ? { description } : {}),
      role: values('worker', 'dev'),
      ...declarations,
      deliveryMode: ref('TaskDeliveryMode'),
      evidenceOnlyDeclaration: ref('EvidenceOnlyDeclaration'),
    },
    allOf: [
      {
        if: {
          properties: { deliveryMode: { const: 'evidence_only' } },
          required: ['deliveryMode'],
        },
        then: { required: ['evidenceOnlyDeclaration'] },
        else: forbid('evidenceOnlyDeclaration'),
      },
    ],
  });
}
const roles = Type.Unsafe({ ...legacy.GrantPutInput.properties.roles, minItems: 0, maxItems: 4 });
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
  reviewIndependence: values('distinct_user', 'distinct_member'),
  baseBranch: string(255),
  strictIssueSections: flag,
  coordinationMode: { ...values('hybrid', 'team_lead'), default: 'hybrid' },
  pactTimeoutSeconds: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 600 }),
  evidenceOnlyPolicy: ref('EvidenceOnlyPolicy'),
  verificationPolicy: ref('VerificationPolicy'),
};
const assignmentKind = values('planning', 'coordination', 'work', 'review', 'qa');
const waitReason = values(
  'none',
  'waiting_on_planner',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
  'waiting_on_dependencies',
  'waiting_on_peer_pact',
  'waiting_on_peer_run',
  'waiting_on_worker_slot',
  'waiting_on_reviewer_slot',
  'waiting_on_qa_slot',
  'waiting_on_verification_checks',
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
  contractVersion: Type.Literal('1.0'),
  correlationId: ref('Id'),
  requestId: ref('Id'),
};
const reviewFinding = object(
  {
    id: ref('Id'),
    severity: values('P1', 'P2', 'P3'),
    filePath: Type.Union([string(4096), Type.Null()]),
    line: Type.Union([issueNumber, Type.Null()]),
    inDiff: flag,
    title: string(200),
    detail: string(8192),
    class: Type.Union([values('security', 'data_loss', 'auth', 'standard'), Type.Null()]),
    disposition: values('blocking', 'advisory', 'deferred'),
    deleteOrSimplifyTarget: Type.Union([string(4096), Type.Null()]),
    sourceRedFlagCode: Type.Union([
      values(
        'SKIPPED_OR_FOCUSED_TEST',
        'TYPE_OR_LINT_SUPPRESSION',
        'EMPTY_CATCH_OR_SWALLOWED_ERROR',
        'NEW_SOURCE_WITHOUT_TESTS',
        'SUSPECTED_SECRET_LITERAL',
        'SECRET_LEAK_DETECTED',
        'UNSAFE_CLOSURE_KEYWORD',
        'CUSTOM_QUALITY_CHECK_WARNING',
      ),
      Type.Null(),
    ]),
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
    object({ command: string(2048), exitCode: Type.Integer(), evidence: string(8192) }, [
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
  taskId: Type.Union([ref('Id'), Type.Null()]),
  decisionClass: values('A', 'B', 'C'),
  question: Type.String(),
  choice: Type.String(),
  rationale: Type.String(),
  alternativesRejected: Type.Array(Type.String()),
  decidedBy: ref('Id'),
  createdAt: ref('Time'),
  attempt: count,
};
const taskDecisions = Type.Array(
  object(
    decisionProperties,
    Object.keys(decisionProperties).filter((key) => key !== 'attempt'),
  ),
);
const crossCrewDependencyTerms = {
  dependentRunId: ref('Id'),
  dependentTaskId: ref('Id'),
  upstreamRunId: ref('Id'),
  upstreamTaskId: ref('Id'),
  gitMode: values('wait_only', 'rebase_onto_peer'),
};
const crossCrewDependencyRequired = ['dependentRunId', 'upstreamRunId', 'gitMode'];
const crossCrewPactProperties = {
  pactId: ref('Id'),
  tenantId: ref('Id'),
  scopeId: ref('Id'),
  proposerRunId: ref('Id'),
  targetRunId: ref('Id'),
  arbiterMode: values('hybrid', 'team_lead'),
  state: values('proposed', 'countered', 'accepted', 'rejected', 'escalated', 'superseded'),
  round: Type.Integer({ minimum: 1, maximum: 2 }),
  expiresAt: ref('Time'),
  decidedBy: ref('Id'),
  createdAt: ref('Time'),
  updatedAt: ref('Time'),
};
const crossCrewPactRequired = Object.keys(crossCrewPactProperties).filter(
  (key) => key !== 'decidedBy',
);
const pactDependencies = Type.Array(ref('CrossCrewDependencyTerms'));
const crossCrewPactTerms = {
  sequence: object({ reason: Type.String(), dependencies: pactDependencies }),
  deduplicate: object(
    {
      reason: Type.String(),
      taskIds: Type.Array(ref('Id')),
      dependencies: pactDependencies,
    },
    ['reason', 'taskIds'],
  ),
  partition: object({
    reason: Type.String(),
    partitions: Type.Array(
      object({ runId: ref('Id'), taskIds: Type.Array(ref('Id')), territory: pactTerritory }, [
        'runId',
        'territory',
      ]),
    ),
  }),
  shared_contract: object({
    reason: Type.String(),
    contracts: Type.Array(Type.String()),
  }),
  escalate: object({
    reason: Type.String(),
    reasonCategory,
    question: Type.String(),
    impactedBoundary: Type.String(),
  }),
};
const pactProposalDependencies = Type.Array(
  object(crossCrewDependencyTerms, [...crossCrewDependencyRequired, 'dependentTaskId']),
);
const pactProposalTerms = {
  sequence: object({
    reason: codePointString(2048),
    dependencies: { ...pactProposalDependencies, minItems: 1 },
  }),
  deduplicate: object(
    {
      reason: codePointString(2048),
      taskIds: Type.Array(ref('Id'), { minItems: 1 }),
      dependencies: pactProposalDependencies,
    },
    ['reason', 'taskIds'],
  ),
  partition: object({
    reason: codePointString(2048),
    partitions: Type.Array(
      object({ runId: ref('Id'), taskIds: Type.Array(ref('Id')), territory: pactTerritory }, [
        'runId',
        'territory',
      ]),
    ),
  }),
  shared_contract: object({ reason: codePointString(2048), contracts }),
};
const pactEscalation = object({
  reason: codePointString(2048),
  reasonCategory,
  question: codePointString(2048),
  impactedBoundary: codePointString(512),
});
const pactAssignmentIdentity = {
  ...envelope,
  runId: ref('Id'),
  sessionId: ref('Id'),
  generation: count,
  processInstanceId: ref('Id'),
  assignmentId: ref('Id'),
  token,
};
/** Share only decision content with providers; transport adds trusted bindings. */
function pactResponse(properties: Record<string, TSchema> = {}) {
  return {
    ...object(
      {
        ...properties,
        action: values('accept', 'reject', 'counter', 'escalate'),
        proposal: ref('PactProposal'),
        escalation: pactEscalation,
      },
      [...Object.keys(properties), 'action'],
    ),
    allOf: [
      {
        if: { properties: { action: { const: 'counter' } } },
        then: { required: ['proposal'] },
        else: forbid('proposal'),
      },
      {
        if: { properties: { action: { const: 'escalate' } } },
        then: { required: ['escalation'] },
        else: forbid('escalation'),
      },
    ],
  };
}
function forbid(...fields: string[]) {
  return { not: { anyOf: fields.map((field) => ({ required: [field] })) } };
}
const bulletinBinding = {
  coordinationKind: Type.Literal('bulletin'),
  bulletinBatch: ref('BulletinBatchIdentity'),
};
/** Pact requests predate the discriminator. A batch always opts in explicitly. */
function coordinationBinding(roundField = 'pactRound') {
  return {
    coordinationKind: values('pact', 'bulletin'),
    bulletinBatch: ref('BulletinBatchIdentity'),
    pactId: ref('Id'),
    [roundField]: Type.Integer({ minimum: 1, maximum: 2 }),
  };
}
function coordinationBindingRule(roundField = 'pactRound', pactSnapshot = false) {
  return {
    if: { required: ['coordinationKind'], properties: { coordinationKind: { const: 'bulletin' } } },
    then: {
      required: ['bulletinBatch'],
      ...forbid('pactId', roundField, ...(pactSnapshot ? ['pact'] : [])),
    },
    else: {
      required: ['pactId', roundField, ...(pactSnapshot ? ['pact'] : [])],
      ...forbid('bulletinBatch'),
    },
  };
}
function coordinationObject(properties: Record<string, TSchema>, pactSnapshot = false) {
  return {
    ...object(
      { ...properties, ...coordinationBinding() },
      Object.keys(properties).filter(
        (key) => key !== 'bulletins' && (!pactSnapshot || key !== 'pact'),
      ),
    ),
    allOf: [coordinationBindingRule('pactRound', pactSnapshot)],
  };
}
const isQa = { properties: { kind: { const: 'qa' } } };
function withQaBinding(
  schema: typeof legacy.ClaimInput | typeof legacy.LeaseRenewInput | typeof legacy.LeaseSummary,
  shaField: 'expectedIntegrationSha' | 'reviewedIntegrationSha',
  attemptField: 'expectedAttempt' | 'attempt',
  qaForbidden: string[],
) {
  return Type.Unsafe({
    ...schema,
    properties: {
      ...schema.properties,
      kind: assignmentKind,
      [shaField]: gitSha,
      ...coordinationBinding(schema === legacy.ClaimInput ? 'expectedPactRound' : 'pactRound'),
    },
    allOf: [
      {
        if: { properties: { kind: { const: 'coordination' } } },
        then: {
          allOf: [
            coordinationBindingRule(
              schema === legacy.ClaimInput ? 'expectedPactRound' : 'pactRound',
            ),
          ],
          ...forbid(shaField, attemptField, ...qaForbidden),
          ...(schema === legacy.LeaseRenewInput
            ? { properties: { processState: { const: 'running' } } }
            : {}),
        },
        else: {
          ...forbid(
            'coordinationKind',
            'bulletinBatch',
            'pactId',
            schema === legacy.ClaimInput ? 'expectedPactRound' : 'pactRound',
          ),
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
      },
      ...(schema === legacy.LeaseRenewInput ? [legacy.LeaseRenewInput.allOf[1]] : []),
    ],
  });
}
const statusView = Type.Unsafe({
  ...legacy.RunView,
  properties: {
    ...legacy.RunView.properties,
    stage: values('clarifying', 'queued', 'in_dev', 'in_review', 'in_qa', 'delivered'),
    waitReason,
    ownerNeeded: flag,
    questions: Type.Array(ref('QuestionThreadView')),
    qaAttempt: count,
    qaState: values('idle', 'in_qa', 'passed', 'failed'),
    reviewedIntegrationSha: gitSha,
    qaReports: Type.Array(ref('QaVerificationReport')),
    deliveryPr: ref('DeliveryPullRequest'),
    followUpIssues: Type.Array(ref('FollowUpIssueRecord')),
    decisionsDigest: taskDecisions,
    ...crossCrewDeclarations,
    coordinationMode: scopeOptions.coordinationMode,
    pactTimeoutSeconds: scopeOptions.pactTimeoutSeconds,
    pacts: Type.Array(ref('CrossCrewPact')),
    dependencies: Type.Array(ref('CrossCrewDependency')),
    effectiveVerificationPolicy: ref('EffectiveVerificationPolicy'),
    qaChecks: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
    suspectVerificationJobs: list(ref('SuspectVerificationJobView'), 200),
  },
});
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
const candidateRef = Type.String({
  minLength: 73,
  maxLength: 512,
  pattern:
    '^refs/postbox/candidates/(?!.*(?:\\.\\.|\\.lock(?:/|$)))[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/a(?:0|[1-9][0-9]*)/[a-f0-9]{40}(?:[a-f0-9]{24})?$',
});
const verificationStageTargetRules = [
  {
    if: { properties: { stage: { const: 'qa' } } },
    then: {
      properties: {
        target: {
          type: 'object',
          required: ['kind'],
          properties: { kind: { const: 'integrated_qa' } },
        },
      },
    },
    else: {
      properties: {
        target: {
          type: 'object',
          required: ['kind'],
          properties: { kind: { const: 'candidate' } },
        },
      },
    },
  },
];
const checkVerificationRules = [
  {
    if: { required: ['verification'], properties: { status: { const: 'pass' } } },
    then: {
      properties: {
        verification: {
          type: 'object',
          required: ['outcome'],
          properties: { outcome: { const: 'pass' } },
        },
      },
    },
  },
  {
    if: { required: ['verification'], properties: { status: { const: 'fail' } } },
    then: {
      properties: {
        verification: {
          type: 'object',
          required: ['outcome'],
          properties: { outcome: { const: 'assertion_failure' } },
        },
      },
    },
  },
  {
    if: { required: ['verification'], properties: { status: { const: 'pending' } } },
    then: {
      properties: {
        verification: {
          type: 'object',
          required: ['outcome'],
          properties: { outcome: values('unavailable', 'unknown') },
        },
      },
    },
  },
];
function verificationStageRule(stage: 'work' | 'review' | 'qa') {
  return {
    if: { required: ['verificationResults'] },
    then: {
      properties: {
        verificationResults: {
          type: 'array',
          items: {
            type: 'object',
            required: ['stage'],
            properties: { stage: { const: stage } },
          },
        },
      },
    },
  };
}
function positiveVerificationPassRule(
  field: 'outcome' | 'decision' | 'verdict',
  positiveValue: 'completed' | 'SHIP' | 'QA_PASS',
  stage: 'work' | 'review' | 'qa',
) {
  return {
    if: { required: ['verificationResults'], properties: { [field]: { const: positiveValue } } },
    then: {
      properties: {
        verificationResults: {
          type: 'array',
          items: {
            type: 'object',
            required: ['outcome', 'stage'],
            properties: { outcome: { const: 'pass' }, stage: { const: stage } },
          },
        },
      },
    },
  };
}
const verificationCheckInputProperties = {
  target: ref('VerificationTargetIdentity'),
  stage: ref('VerificationStage'),
  checkId: string(128),
  profileVersion: string(128),
  profileDigest: ref('Digest'),
  policyDigest: ref('Digest'),
  inputDigest: ref('Digest'),
  assignmentGeneration: count,
  requiredChecksDigest: ref('Digest'),
};
const verificationOutcomeReasonRules = [
  {
    if: { properties: { outcome: { const: 'pass' } } },
    then: { properties: { reason: values(...PASS_VERIFICATION_REASONS) } },
  },
  {
    if: { properties: { outcome: { const: 'assertion_failure' } } },
    then: { properties: { reason: values(...ASSERTION_FAILURE_REASONS) } },
  },
  {
    if: { properties: { outcome: { const: 'unavailable' } } },
    then: { properties: { reason: values(...UNAVAILABLE_VERIFICATION_REASONS) } },
  },
  {
    if: { properties: { outcome: { const: 'unknown' } } },
    then: { properties: { reason: values(...UNKNOWN_VERIFICATION_REASONS) } },
  },
];
const optionalVerificationBindings = {
  requiredChecksDigest: ref('Digest'),
  verificationResults: {
    ...list(ref('VerificationCheckResult'), 32),
    minItems: 1,
    uniqueItems: true,
  },
};
// Keep legacy extensions and exclusive unions opaque; their JSON Schema fragments
// are resolved by the shared contract bridge without rebuilding them here.
const extendedDefinitions: Record<string, TSchema> = {
  VerificationStage: values(...VERIFICATION_STAGES),
  VerificationCandidateIdentity: object({
    kind: Type.Literal('candidate'),
    scopeId: ref('Id'),
    runId: ref('Id'),
    taskId: ref('Id'),
    workAttempt: count,
    originalProducerMemberId: ref('Id'),
    originalProducerUserId: ref('Id'),
    baseSha: gitSha,
    commitSha: gitSha,
    treeSha: gitSha,
    sourceDigest: ref('Digest'),
  }),
  VerificationQaIdentity: object({
    kind: Type.Literal('integrated_qa'),
    scopeId: ref('Id'),
    runId: ref('Id'),
    qaAttempt: count,
    integratedCommitSha: gitSha,
    integratedTreeSha: gitSha,
  }),
  VerificationTargetIdentity: Type.Unsafe({
    oneOf: [ref('VerificationCandidateIdentity'), ref('VerificationQaIdentity')],
  }),
  VerificationRequiredCheck: object({
    checkId: string(128),
    stage: ref('VerificationStage'),
    profileVersion: string(128),
    profileDigest: ref('Digest'),
  }),
  VerificationRequiredChecksPin: object({
    requiredChecks: { ...list(ref('VerificationRequiredCheck'), 32), uniqueItems: true },
    requiredChecksDigest: ref('Digest'),
  }),
  VerificationCheckInput: {
    ...object(verificationCheckInputProperties),
    allOf: verificationStageTargetRules,
  },
  VerificationCheckResult: {
    ...object({
      ...verificationCheckInputProperties,
      evidenceDigest: ref('Digest'),
      outcome: values(...VERIFICATION_OUTCOMES),
      reason: values(...VERIFICATION_REASONS),
    }),
    allOf: [...verificationStageTargetRules, ...verificationOutcomeReasonRules],
  },
  VerificationCandidateReceipt: object({
    candidate: ref('VerificationCandidateIdentity'),
    ref: candidateRef,
    durability: Type.Literal('local_only'),
    preservedAt: ref('Time'),
    receiptDigest: ref('Digest'),
  }),
  Check: Type.Unsafe({
    ...legacy.Check,
    properties: {
      ...legacy.Check.properties,
      verification: ref('VerificationCheckResult'),
    },
    allOf: checkVerificationRules,
  }),
  Role: values(...SHARED_ROLES),
  CrossCrewDependencyTerms: object(crossCrewDependencyTerms, crossCrewDependencyRequired),
  CrossCrewDependency: object(
    {
      ...crossCrewDependencyTerms,
      depId: ref('Id'),
      tenantId: ref('Id'),
      scopeId: ref('Id'),
      state: values('waiting', 'satisfied', 'upstream_failed', 'cancelled'),
      satisfiedBranch: Type.String(),
      satisfiedSha: gitSha,
      createdAt: ref('Time'),
      updatedAt: ref('Time'),
    },
    [
      ...crossCrewDependencyRequired,
      'depId',
      'tenantId',
      'scopeId',
      'state',
      'createdAt',
      'updatedAt',
    ],
  ),
  CrossCrewPact: Type.Unsafe({
    oneOf: Object.entries(crossCrewPactTerms).map(([kind, terms]) =>
      object(
        {
          ...crossCrewPactProperties,
          kind: Type.Literal(kind),
          terms: object(
            {
              ...terms.properties,
              participants: Type.Array(ref('CrossCrewPactParticipantScope'), {
                minItems: 2,
                maxItems: 2,
              }),
            },
            terms.required,
          ),
        },
        [...crossCrewPactRequired, 'kind', 'terms'],
      ),
    ),
  }),
  CrossCrewPactTaskScope: object({
    taskId: ref('Id'),
    territory: pactTerritory,
    contracts: Type.Array(Type.String()),
  }),
  CrossCrewPactParticipantScope: object({
    runId: ref('Id'),
    createdAt: ref('Time'),
    tasks: Type.Array(ref('CrossCrewPactTaskScope')),
  }),
  PactProposal: Type.Unsafe({
    oneOf: Object.entries(pactProposalTerms).map(([kind, terms]) =>
      object({ kind: Type.Literal(kind), terms }),
    ),
  }),
  PlannerPactResponse: pactResponse(),
  PlannerBulletinResponse: object({ action: Type.Literal('no_action') }),
  CrossCrewBulletin: object({
    bulletinId: ref('Id'),
    scopeId: ref('Id'),
    sourceRunId: ref('Id'),
    targetRunId: ref('Id'),
    kind: values(
      'peer_planned',
      'peer_shipped_task',
      'peer_contract_changed',
      'merge_conflict_detected',
      'peer_pr_merged',
      'peer_failed',
    ),
    summary: string(16_384),
    paths: Type.Array(string(16_384)),
    createdAt: ref('Time'),
  }),
  CrossCrewBulletinAggregate: object({
    entries: Type.Array(ref('CrossCrewBulletin'), { minItems: 1, maxItems: 32 }),
    summary: string(16_384),
    paths: Type.Array(string(16_384)),
    updatedAt: ref('Time'),
  }),
  BulletinBatchIdentity: object({
    batchId: Type.Readonly(ref('Id')),
    bulletinIds: Type.Readonly(
      Type.Array(ref('Id'), { minItems: 1, maxItems: 32, uniqueItems: true }),
    ),
  }),
  CoordinationCompleteInput: object({
    ...pactAssignmentIdentity,
    ...bulletinBinding,
    action: Type.Literal('no_action'),
  }),
  CoordinationCompletionReceipt: object({
    runId: ref('Id'),
    sessionId: ref('Id'),
    generation: count,
    processInstanceId: ref('Id'),
    assignmentId: ref('Id'),
    ...bulletinBinding,
    action: Type.Literal('no_action'),
    completedAt: ref('Time'),
    replayed: flag,
  }),
  ConflictReportInput: {
    ...object(
      {
        ...envelope,
        scopeId: ref('Id'),
        runId: ref('Id'),
        sessionId: ref('Id'),
        generation: count,
        taskId: ref('Id'),
        attempt: count,
        sourceDigest: ref('Digest'),
        baseSha: gitSha,
        reviewedSha: gitSha,
        integratedSha: gitSha,
        peerRunId: ref('Id'),
        paths: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
          minItems: 1,
          maxItems: 256,
        }),
        authority: values('review', 'publication_recovery'),
        assignmentId: ref('Id'),
        processInstanceId: ref('Id'),
        token,
      },
      [
        ...Object.keys(envelope),
        'scopeId',
        'runId',
        'sessionId',
        'generation',
        'taskId',
        'attempt',
        'sourceDigest',
        'baseSha',
        'reviewedSha',
        'integratedSha',
        'peerRunId',
        'paths',
        'authority',
      ],
    ),
    allOf: [
      {
        if: { properties: { authority: { const: 'review' } } },
        then: { required: ['assignmentId', 'processInstanceId', 'token'] },
        else: {
          not: {
            anyOf: [
              { required: ['assignmentId'] },
              { required: ['processInstanceId'] },
              { required: ['token'] },
            ],
          },
        },
      },
    ],
  },
  ConflictReportResult: object({
    runId: ref('Id'),
    peerRunId: ref('Id'),
    paths: Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { maxItems: 20 }),
    reportedAt: ref('Time'),
  }),
  PactProposeInput: object({
    ...pactAssignmentIdentity,
    expectedRevision: count,
    targetRunId: ref('Id'),
    proposal: ref('PactProposal'),
  }),
  PactRespondInput: {
    ...pactResponse({
      ...pactAssignmentIdentity,
      pactId: ref('Id'),
      expectedState: values('proposed', 'countered'),
      expectedRound: Type.Integer({ minimum: 1, maximum: 2 }),
    }),
    oneOf: [
      { properties: { expectedState: { const: 'proposed' }, expectedRound: { const: 1 } } },
      { properties: { expectedState: { const: 'countered' }, expectedRound: { const: 2 } } },
    ],
  },
  BlackboardInput: {
    ...object(
      {
        ...envelope,
        scopeId: ref('Id'),
        runId: ref('Id'),
        sessionId: ref('Id'),
        generation: count,
      },
      [...Object.keys(envelope), 'scopeId'],
    ),
    allOf: [
      {
        if: { required: ['sessionId'] },
        then: { required: ['generation'] },
        else: forbid('generation'),
      },
    ],
  },
  BlackboardTaskEntry: object(
    {
      taskId: ref('Id'),
      key: ref('Id'),
      title: Type.String({ maxLength: 256 }),
      description: Type.String({ maxLength: 768 }),
      state: values(
        'blocked',
        'ready',
        'claimed',
        'in_progress',
        'completed',
        'failed',
        'needs_human',
      ),
      territory: list(Type.String({ maxLength: 1024 }), 32),
      contracts: list(Type.String({ maxLength: 1024 }), 32),
      dependsOn: list(ref('Id'), 32),
    },
    ['taskId', 'key', 'title', 'state', 'territory', 'contracts', 'dependsOn'],
  ),
  BlackboardDecisionEntry: object({
    ...Object.fromEntries(Object.entries(decisionProperties).filter(([key]) => key !== 'attempt')),
    decisionClass: values('B', 'C'),
  }),
  BlackboardRunEntry: object(
    {
      runId: ref('Id'),
      title: Type.String({ maxLength: 256 }),
      state: Type.Unsafe(legacy.RunView.properties.state),
      stage: statusView.properties.stage,
      territory: list(Type.String({ maxLength: 1024 }), 32),
      contracts: list(Type.String({ maxLength: 1024 }), 32),
      tasks: list(ref('BlackboardTaskEntry'), 20),
      decisions: list(ref('BlackboardDecisionEntry'), 20),
      integrationBranch: string(1024),
      integrationSha: gitSha,
      deliveryPr: ref('DeliveryPullRequest'),
      createdAt: ref('Time'),
      updatedAt: ref('Time'),
    },
    [
      'runId',
      'title',
      'state',
      'territory',
      'contracts',
      'tasks',
      'decisions',
      'createdAt',
      'updatedAt',
    ],
  ),
  ProjectBlackboardSnapshot: object({
    scopeId: ref('Id'),
    generatedAt: ref('Time'),
    entries: Type.Array(ref('BlackboardRunEntry')),
  }),
  PeerRelationDeclaration: peerRelationDeclaration(pactTerritory),
  PlanInput: Type.Unsafe({
    ...legacy.PlanInput,
    properties: { ...legacy.PlanInput.properties, ...writeDeclarations },
  }),
  ChangeAmendInput: Type.Unsafe({
    ...legacy.ChangeAmendInput,
    properties: { ...legacy.ChangeAmendInput.properties, ...writeDeclarations },
  }),
  PlannerProposal: Type.Unsafe({
    ...legacy.PlannerProposal,
    properties: {
      ...legacy.PlannerProposal.properties,
      ...plannerDeclarations,
      tasks: {
        ...legacy.PlannerProposal.properties.tasks,
        items: taskInputSchema(plannerDeclarations, codePointString(8192, false)),
        maxItems: 20,
      },
    },
  }),
  EvidenceOnlyCategory: values(...EVIDENCE_ONLY_CATEGORIES),
  TaskDeliveryMode: values(...TASK_DELIVERY_MODES),
  EvidenceOnlyPolicy: {
    ...object({
      enabled: flag,
      policyVersion: string(128),
      policyDigest: ref('Digest'),
      allowedCategories: { ...list(ref('EvidenceOnlyCategory'), 2), uniqueItems: true },
      requiredChecks: { ...list(string(128), 32), uniqueItems: true },
    }),
    allOf: [
      {
        if: { properties: { enabled: { const: true } } },
        then: {
          properties: {
            allowedCategories: {
              ...list(ref('EvidenceOnlyCategory'), 2),
              minItems: 1,
              uniqueItems: true,
            },
            requiredChecks: { ...list(string(128), 32), minItems: 1, uniqueItems: true },
          },
        },
      },
    ],
  },
  EvidenceOnlyDeclaration: object({
    category: ref('EvidenceOnlyCategory'),
    policyVersion: string(128),
    policyDigest: ref('Digest'),
    requiredChecks: { ...list(string(128), 32), minItems: 1, uniqueItems: true },
  }),
  PlacementRole: values(...PLACEMENT_ROLES),
  VerificationCheckId: Type.String({
    minLength: 1,
    maxLength: MAX_CHECK_ID_LENGTH,
    pattern: '^[A-Za-z0-9._:/-]+$',
  }),
  VerificationRuleMatch: {
    ...object(
      {
        labels: Type.Array(string(128)),
        paths: Type.Array(string(MAX_GLOB_PATTERN_LENGTH)),
        roles: {
          ...list(ref('PlacementRole'), PLACEMENT_ROLES.length),
          minItems: 1,
          uniqueItems: true,
        },
      },
      [],
    ),
    anyOf: [{ required: ['labels'] }, { required: ['paths'] }],
  },
  VerificationRule: {
    ...object(
      {
        id: string(128),
        match: ref('VerificationRuleMatch'),
        requireCapabilities: {
          ...list(string(MAX_CAPABILITY_TAG_LENGTH), MAX_CAPABILITY_TAGS),
          minItems: 1,
          uniqueItems: true,
        },
        requireChecks: {
          ...list(ref('VerificationCheckId'), MAX_REQUIRED_CHECKS),
          minItems: 1,
          uniqueItems: true,
        },
      },
      ['id', 'match'],
    ),
    anyOf: [{ required: ['requireCapabilities'] }, { required: ['requireChecks'] }],
  },
  ReadinessTime: Type.String({
    format: 'date-time',
    pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$',
  }),
  VerificationVersionToken: Type.String({
    minLength: 1,
    maxLength: 128,
    pattern: '^[A-Za-z0-9._:/-]+$',
  }),
  CapabilityTag: Type.String({
    minLength: 1,
    maxLength: MAX_CAPABILITY_TAG_LENGTH,
    pattern: '^[A-Za-z0-9._:/-]+$',
  }),
  VerificationReadinessOffer: object({
    scopeId: ref('Id'),
    checkId: ref('VerificationCheckId'),
    profileVersion: ref('VerificationVersionToken'),
    profileDigest: ref('Digest'),
    inputsDigest: ref('Digest'),
    requiredCapabilities: {
      ...list(ref('CapabilityTag'), MAX_CAPABILITY_TAGS),
      uniqueItems: true,
    },
    probedAt: ref('ReadinessTime'),
    expiresAt: ref('ReadinessTime'),
    probeDigest: ref('Digest'),
  }),
  VerificationCheckPin: object(
    {
      profileVersion: ref('VerificationVersionToken'),
      profileDigest: ref('Digest'),
      inputsDigest: ref('Digest'),
      requiredCapabilities: {
        ...list(ref('CapabilityTag'), MAX_CAPABILITY_TAGS),
        minItems: 1,
        uniqueItems: true,
      },
    },
    ['profileVersion', 'profileDigest'],
  ),
  VerificationPolicy: object(
    {
      policyVersion: string(128),
      rules: list(ref('VerificationRule'), MAX_PLACEMENT_RULES),
      checks: Type.Record(
        Type.String({
          pattern: `^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._:/-]{1,${MAX_CHECK_ID_LENGTH}}$`,
        }),
        ref('VerificationCheckPin'),
        { additionalProperties: false, maxProperties: MAX_CHECK_PINS },
      ),
    },
    ['rules'],
  ),
  EffectiveVerificationPolicy: object({
    policyVersion: string(128),
    policyDigest: ref('Digest'),
    rules: list(ref('VerificationRule'), MAX_PLACEMENT_RULES),
    checks: Type.Record(
      Type.String({
        pattern: `^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._:/-]{1,${MAX_CHECK_ID_LENGTH}}$`,
      }),
      ref('VerificationCheckPin'),
      { additionalProperties: false, maxProperties: MAX_CHECK_PINS },
    ),
    stageChecks: object({
      work: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
      review: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
      qa: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
    }),
  }),
  RunnerConfiguration: Type.Unsafe({
    ...legacy.RunnerConfiguration,
    properties: {
      ...legacy.RunnerConfiguration.properties,
      profiles: {
        ...legacy.RunnerConfiguration.properties.profiles,
        maxItems: 4,
      },
    },
  }),
  TaskInput: taskInputSchema(writeDeclarations),
  ScopePutInput: Type.Unsafe({
    ...legacy.ScopePutInput,
    properties: { ...legacy.ScopePutInput.properties, ...scopeOptions },
  }),
  ScopeView: Type.Unsafe({
    ...legacy.ScopeView,
    properties: { ...legacy.ScopeView.properties, ...scopeOptions },
  }),
  GrantPutInput: Type.Unsafe({
    ...legacy.GrantPutInput,
    properties: {
      ...legacy.GrantPutInput.properties,
      roles,
      verificationGrant: ref('VerificationGrant'),
    },
    allOf: qaOnlyRoles,
  }),
  HostRegisterInput: Type.Unsafe({
    ...legacy.HostRegisterInput,
    properties: {
      ...legacy.HostRegisterInput.properties,
      roles,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
      protocolCapabilities: { ...list(string(128), 32), uniqueItems: true },
    },
    allOf: qaOnlyRoles,
  }),
  HeartbeatInput: Type.Unsafe({
    ...legacy.HeartbeatInput,
    properties: {
      ...legacy.HeartbeatInput.properties,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
    },
  }),
  GrantView: Type.Unsafe({
    ...legacy.GrantView,
    properties: {
      ...legacy.GrantView.properties,
      roles,
      verificationGrant: ref('VerificationGrant'),
    },
    allOf: qaOnlyRoles,
  }),
  SessionView: Type.Unsafe({
    ...legacy.SessionView,
    properties: {
      ...legacy.SessionView.properties,
      roles,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
      protocolCapabilities: { ...list(string(128), 32), uniqueItems: true },
    },
  }),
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
  LeaseView: Type.Unsafe({
    ...legacy.LeaseView,
    properties: { ...legacy.LeaseView.properties, kind: assignmentKind },
  }),
  OutcomeInput: Type.Unsafe({
    ...legacy.OutcomeInput,
    properties: {
      ...legacy.OutcomeInput.properties,
      outcome: values('completed', 'failed', 'deferred_verification'),
      decisions: ref('TacticalDecisions'),
      baseSha: gitSha,
      commitSha: gitSha,
      treeSha: gitSha,
      transferKey: string(256),
      unavailableCheckIds: {
        ...list(ref('VerificationCheckId'), 32),
        minItems: 1,
        uniqueItems: true,
      },
      policyDigest: ref('Digest'),
      ...optionalVerificationBindings,
    },
    allOf: [
      ...legacy.OutcomeInput.allOf,
      {
        if: { properties: { outcome: { const: 'deferred_verification' } } },
        then: {
          required: [
            'baseSha',
            'commitSha',
            'treeSha',
            'sourceDigest',
            'transferKey',
            'unavailableCheckIds',
          ],
          not: {
            anyOf: [
              { required: ['checks'] },
              { required: ['artifacts'] },
              { required: ['blocker'] },
            ],
          },
        },
        else: {
          not: {
            anyOf: [
              { required: ['baseSha'] },
              { required: ['commitSha'] },
              { required: ['treeSha'] },
              { required: ['transferKey'] },
              { required: ['unavailableCheckIds'] },
              { required: ['policyDigest'] },
            ],
          },
        },
      },
      verificationStageRule('work'),
      positiveVerificationPassRule('outcome', 'completed', 'work'),
      {
        if: { required: ['checks'], properties: { outcome: { const: 'completed' } } },
        then: {
          properties: {
            checks: {
              type: 'array',
              items: {
                if: { required: ['verification'] },
                then: {
                  properties: {
                    verification: {
                      type: 'object',
                      required: ['outcome', 'stage'],
                      properties: { outcome: { const: 'pass' }, stage: { const: 'work' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
  }),
  TacticalDecisions: list(
    object({ what: string(512), why: string(512), alternative: string(512) }),
    12,
  ),
  ReviewInput: Type.Unsafe({
    ...legacy.ReviewInput,
    properties: {
      ...legacy.ReviewInput.properties,
      decision: values('SHIP', 'NEEDS_WORK', 'MAJOR_RETHINK', 'BLOCKED_VERIFICATION'),
      findings: list(ref('ReviewFinding'), 100),
      unavailableCheckIds: {
        ...list(ref('VerificationCheckId'), 32),
        minItems: 1,
        uniqueItems: true,
      },
      ...optionalVerificationBindings,
    },
    allOf: [
      {
        if: { properties: { decision: { const: 'BLOCKED_VERIFICATION' } } },
        then: {
          required: ['unavailableCheckIds'],
          properties: {
            findings: { ...list(ref('ReviewFinding'), 100), maxItems: 0 },
          },
        },
      },
      {
        if: { properties: { decision: { const: 'SHIP' } } },
        then: {
          not: { required: ['unavailableCheckIds'] },
        },
      },
      verificationStageRule('review'),
      positiveVerificationPassRule('decision', 'SHIP', 'review'),
    ],
  }),
  ReviewFinding: reviewFinding,
  MemberView: Type.Unsafe({
    ...legacy.MemberView,
    properties: { ...legacy.MemberView.properties, role: ref('Role') },
  }),
  TaskView: Type.Unsafe({
    ...legacy.TaskView,
    properties: {
      ...legacy.TaskView.properties,
      ...crossCrewDeclarations,
      decisions: taskDecisions,
      deliveryMode: ref('TaskDeliveryMode'),
      evidenceOnlyDeclaration: ref('EvidenceOnlyDeclaration'),
      workChecks: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
      reviewChecks: Type.Array(ref('VerificationCheckId'), { uniqueItems: true }),
    },
  }),
  ExecutionAssignment: Type.Unsafe({
    ...legacy.ExecutionAssignment,
    properties: {
      ...legacy.ExecutionAssignment.properties,
      decisions: taskDecisions,
      deliveryMode: ref('TaskDeliveryMode'),
      evidenceOnlyDeclaration: ref('EvidenceOnlyDeclaration'),
      sourceAttempt: count,
    },
  }),
  PlanningAssignment: Type.Unsafe({
    ...legacy.PlanningAssignment,
    properties: {
      ...legacy.PlanningAssignment.properties,
      decisions: taskDecisions,
      projectBlackboard: ref('ProjectBlackboardSnapshot'),
    },
    required: [...legacy.PlanningAssignment.required, 'projectBlackboard'],
  }),
  QaAssignment: object({
    assignmentId: ref('Id'),
    kind: Type.Literal('qa'),
    runId: ref('Id'),
    attempt: count,
    reviewedIntegrationSha: gitSha,
    memberId: ref('Id'),
    sessionId: ref('Id'),
    generation: count,
    workspaceId: ref('Id'),
    leaseExpiresAt: ref('Time'),
    token,
    requiredChecks: Type.Unsafe(legacy.ExecutionAssignment.properties.requiredChecks),
    context: string(8192),
    artifacts: Type.Unsafe(legacy.ExecutionAssignment.properties.artifacts),
    leaseRevision: count,
    processInstanceId: ref('Id'),
    progressSequence: count,
    noProgressDeadlineAt: ref('Time'),
    continuousDeadlineAt: ref('Time'),
    renewBy: ref('Time'),
  }),
  CoordinationAssignment: coordinationObject(
    {
      assignmentId: ref('Id'),
      kind: Type.Literal('coordination'),
      scopeId: ref('Id'),
      runId: ref('Id'),
      pact: ref('CrossCrewPact'),
      bulletins: Type.Optional(ref('CrossCrewBulletinAggregate')),
      projectBlackboard: ref('ProjectBlackboardSnapshot'),
      memberId: ref('Id'),
      sessionId: ref('Id'),
      generation: count,
      workspaceId: ref('Id'),
      leaseExpiresAt: ref('Time'),
      token,
      context: string(8192),
      artifacts: Type.Unsafe(legacy.ExecutionAssignment.properties.artifacts),
      leaseRevision: count,
      processInstanceId: ref('Id'),
      progressSequence: count,
      noProgressDeadlineAt: ref('Time'),
      continuousDeadlineAt: ref('Time'),
      renewBy: ref('Time'),
    },
    true,
  ),
  AssignmentView: Type.Unsafe({
    oneOf: [...legacy.AssignmentView.oneOf, ref('QaAssignment'), ref('CoordinationAssignment')],
  }),
  RunView: statusView,
  StatusView: statusView,
  ChildResultBinding: object(
    {
      sessionId: ref('Id'),
      generation: count,
      planningAttempt: count,
      planningAssignmentId: ref('Id'),
      noticeMessageId: ref('Id'),
      taskId: ref('Id'),
      attempt: count,
      assignmentId: ref('Id'),
      evidenceDigest: ref('Digest'),
    },
    [
      'sessionId',
      'generation',
      'planningAttempt',
      'planningAssignmentId',
      'noticeMessageId',
      'taskId',
      'attempt',
      'assignmentId',
      'evidenceDigest',
    ],
  ),
  ChangeRequestInput: Type.Unsafe({
    ...legacy.ChangeRequestInput,
    properties: {
      ...legacy.ChangeRequestInput.properties,
      childResult: ref('ChildResultBinding'),
    },
    allOf: [
      {
        if: { required: ['childResult'] },
        then: {
          properties: {
            blocker: {
              properties: {
                classification: { const: 'in_scope_prerequisite' },
                affectedTaskIds: { type: 'array', items: ref('Id'), minItems: 1, maxItems: 1 },
              },
            },
          },
        },
      },
    ],
  }),
  ChildResultsReadyBusEnvelope: {
    ...object(
      {
        messageId: ref('Id'),
        correlationId: ref('Id'),
        scopeId: ref('Id'),
        runId: ref('Id'),
        summary: Type.String({ minLength: 1, maxLength: 2048 }),
        createdAt: ref('Time'),
        kind: Type.Literal('child_results_ready'),
        planningAttempt: count,
        taskId: ref('Id'),
        attempt: count,
        assignmentId: ref('Id'),
        outcome: values('completed', 'failed'),
        evidenceDigest: ref('Digest'),
        sourceDigest: ref('Digest'),
        checksPassed: count,
        checksFailed: count,
        failureCause: string(512),
        blockerClassification: values(
          'in_scope_prerequisite',
          'owner_decision',
          'authority_decision',
          'execution_failure',
        ),
        completedAt: ref('Time'),
      },
      [
        'messageId',
        'correlationId',
        'scopeId',
        'runId',
        'summary',
        'createdAt',
        'kind',
        'planningAttempt',
        'taskId',
        'attempt',
        'assignmentId',
        'outcome',
        'evidenceDigest',
        'checksPassed',
        'checksFailed',
        'completedAt',
      ],
    ),
    allOf: [
      {
        if: { properties: { outcome: { const: 'completed' } } },
        then: forbid('failureCause'),
      },
    ],
  },
  BusEnvelope: Type.Unsafe({
    oneOf: [
      ...legacy.BusEnvelope.oneOf,
      object({
        ...qaBusProperties,
        kind: Type.Literal('qa_available'),
        capabilities: Type.Unsafe(legacy.DiscoveryBusEnvelope.properties.capabilities),
      }),
      object({
        ...qaBusProperties,
        kind: values('qa_assigned', 'assignment_fenced'),
        assignmentKind: Type.Literal('qa'),
        assignmentId: ref('Id'),
        generation: count,
      }),
      coordinationObject({
        messageId: ref('Id'),
        correlationId: ref('Id'),
        scopeId: ref('Id'),
        runId: ref('Id'),
        summary: string(2048),
        createdAt: ref('Time'),
        kind: Type.Literal('coordination_request'),
      }),
      coordinationObject({
        messageId: ref('Id'),
        correlationId: ref('Id'),
        scopeId: ref('Id'),
        runId: ref('Id'),
        summary: string(2048),
        createdAt: ref('Time'),
        kind: values('coordination_assigned', 'assignment_fenced'),
        assignmentKind: Type.Literal('coordination'),
        assignmentId: ref('Id'),
        generation: count,
      }),
      ref('ChildResultsReadyBusEnvelope'),
    ],
  }),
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
      questions: Type.Array(ref('QuestionThreadView')),
      waitReason,
      ownerNeeded: flag,
    },
    ['runId', 'questions'],
  ),
  QaSubmitInput: {
    ...object(
      {
        ...envelope,
        ...qaReportProperties,
        verdict: values('QA_PASS', 'QA_FAIL', 'QA_BLOCKED_VERIFICATION'),
        unavailableCheckIds: {
          ...list(ref('VerificationCheckId'), 32),
          minItems: 1,
          uniqueItems: true,
        },
        sessionId: ref('Id'),
        generation: count,
        processInstanceId: ref('Id'),
        assignmentId: ref('Id'),
        token,
        headSha: gitSha,
        observedTreeSha: gitSha,
        worktreeDirty: flag,
        ...optionalVerificationBindings,
      },
      [
        ...Object.keys(envelope),
        ...Object.keys(qaReportProperties),
        'sessionId',
        'generation',
        'processInstanceId',
        'assignmentId',
        'token',
        'headSha',
        'observedTreeSha',
        'worktreeDirty',
      ],
    ),
    allOf: [
      {
        if: { properties: { verdict: { const: 'QA_BLOCKED_VERIFICATION' } } },
        then: {
          required: ['unavailableCheckIds'],
          properties: {
            findings: { ...list(ref('ReviewFinding'), 100), maxItems: 0 },
          },
        },
      },
      {
        if: { properties: { verdict: { const: 'QA_PASS' } } },
        then: {
          not: { required: ['unavailableCheckIds'] },
        },
      },
      verificationStageRule('qa'),
      positiveVerificationPassRule('verdict', 'QA_PASS', 'qa'),
    ],
  },
  QaVerificationReport: object(qaReportProperties),
  QaSubmitView: object(
    {
      ...qaReportProperties,
      verdict: values('QA_PASS', 'QA_FAIL', 'QA_BLOCKED_VERIFICATION'),
      unavailableCheckIds: {
        ...list(ref('VerificationCheckId'), 32),
        minItems: 1,
        uniqueItems: true,
      },
      deliveryPr: ref('DeliveryPullRequest'),
    },
    Object.keys(qaReportProperties),
  ),
  DeliveryPullRequest: object(
    {
      runId: ref('Id'),
      prNumber: issueNumber,
      prUrl: Type.String({ format: 'uri' }),
      headBranch: string(255),
      headSha: gitSha,
      baseBranch: string(255),
      updatedAt: ref('Time'),
      mergedAt: ref('Time'),
      mergeCommitSha: gitSha,
      closedAt: ref('Time'),
    },
    ['runId', 'prNumber', 'prUrl', 'headBranch', 'headSha', 'baseBranch', 'updatedAt'],
  ),
  FollowUpIssueRecord: object({
    findingId: ref('Id'),
    issueId: ref('RemoteId'),
    issueNumber,
    issueUrl: Type.String({ format: 'uri' }),
  }),
  VerificationJobState: values(...VERIFICATION_JOB_STATES),
  VerificationJobGenerationState: values(...VERIFICATION_JOB_GENERATION_STATES),
  VerificationGrant: object({
    enabled: flag,
    stages: { ...list(ref('VerificationStage'), 3), uniqueItems: true },
    checkIds: { ...list(ref('VerificationCheckId'), MAX_CHECK_PINS), uniqueItems: true },
    profileDigests: { ...list(ref('Digest'), MAX_CHECK_PINS), uniqueItems: true },
    allowBundleRead: flag,
    allowBundleUpload: flag,
  }),
  FailedVerificationEnvironment: object({
    environmentId: ref('Digest'),
    failedAt: ref('ReadinessTime'),
    failedGeneration: issueNumber,
    failureReason: values(...UNAVAILABLE_VERIFICATION_REASONS),
    failedProbeDigest: ref('Digest'),
    failedAtRepairEpoch: count,
  }),
  VerificationJobRecoveryState: object(
    {
      replacementsUsed: count,
      maxReplacements: count,
      failedEnvironments: list(ref('FailedVerificationEnvironment'), 64),
      waitingSince: ref('ReadinessTime'),
      waitEscalatedAt: ref('ReadinessTime'),
      exhaustedEscalatedAt: ref('ReadinessTime'),
      lastOutcome: values(...VERIFICATION_OUTCOMES),
      lastReason: values(...VERIFICATION_REASONS),
    },
    ['replacementsUsed', 'maxReplacements', 'failedEnvironments'],
  ),
  AcceptedVerificationAttestation: object({
    keyId: string(128),
    algorithm: Type.Literal('ed25519'),
    nonceHash: ref('Digest'),
    issuedAt: ref('ReadinessTime'),
    executorRef: string(256),
    sandboxBoundaryId: string(256),
    environmentId: ref('Digest'),
    inputBundleDigest: ref('Digest'),
    reprobeReceiptDigest: ref('Digest'),
    evidenceBundleDigest: ref('Digest'),
    attestationDigest: ref('Digest'),
    signature: string(512),
  }),
  VerificationJobGeneration: object(
    {
      generation: issueNumber,
      leaseId: ref('Id'),
      credentialId: ref('Id'),
      userId: ref('Id'),
      poolId: ref('Id'),
      hostId: ref('Id'),
      agentId: ref('Id'),
      sessionId: ref('Id'),
      sessionGeneration: count,
      processInstanceId: ref('Id'),
      workspaceId: ref('Id'),
      tokenHash: ref('Digest'),
      claimNonceHash: ref('Digest'),
      leaseRevision: count,
      renewSequence: count,
      leaseExpiresAt: ref('ReadinessTime'),
      renewBy: ref('ReadinessTime'),
      noProgressDeadlineAt: ref('ReadinessTime'),
      continuousDeadlineAt: ref('ReadinessTime'),
      probeDigest: ref('Digest'),
      environmentId: ref('Digest'),
      attemptFingerprint: ref('Digest'),
      state: ref('VerificationJobGenerationState'),
      failureReason: values(...VERIFICATION_REASONS),
      evidenceDigest: ref('Digest'),
      createdAt: ref('ReadinessTime'),
      updatedAt: ref('ReadinessTime'),
    },
    [
      'generation',
      'leaseId',
      'credentialId',
      'userId',
      'poolId',
      'hostId',
      'agentId',
      'sessionId',
      'sessionGeneration',
      'processInstanceId',
      'tokenHash',
      'claimNonceHash',
      'leaseRevision',
      'renewSequence',
      'leaseExpiresAt',
      'renewBy',
      'noProgressDeadlineAt',
      'continuousDeadlineAt',
      'probeDigest',
      'environmentId',
      'attemptFingerprint',
      'state',
      'createdAt',
      'updatedAt',
    ],
  ),
  VerificationJobRecord: {
    ...object(
      {
        jobId: ref('Digest'),
        runId: ref('Id'),
        scopeId: ref('Id'),
        stage: ref('VerificationStage'),
        target: ref('VerificationTargetIdentity'),
        checkId: ref('VerificationCheckId'),
        profileVersion: ref('VerificationVersionToken'),
        profileDigest: ref('Digest'),
        policyDigest: ref('Digest'),
        inputsDigest: ref('Digest'),
        inputDigest: ref('Digest'),
        requiredChecksDigest: ref('Digest'),
        eligibilityGeneration: issueNumber,
        state: ref('VerificationJobState'),
        latestGeneration: count,
        generations: list(ref('VerificationJobGeneration'), 64),
        acceptedResult: ref('VerificationCheckResult'),
        acceptedAttestation: ref('AcceptedVerificationAttestation'),
        acceptedReportDigest: ref('Digest'),
        acceptedEvidenceRef: string(512),
        acceptedGeneration: issueNumber,
        acceptedAt: ref('ReadinessTime'),
        transferKey: string(256),
        recovery: ref('VerificationJobRecoveryState'),
        createdAt: ref('ReadinessTime'),
        updatedAt: ref('ReadinessTime'),
      },
      [
        'jobId',
        'runId',
        'scopeId',
        'stage',
        'target',
        'checkId',
        'profileVersion',
        'profileDigest',
        'policyDigest',
        'inputsDigest',
        'inputDigest',
        'requiredChecksDigest',
        'eligibilityGeneration',
        'state',
        'latestGeneration',
        'generations',
        'recovery',
        'createdAt',
        'updatedAt',
      ],
    ),
    allOf: verificationStageTargetRules,
  },
  VerificationBundleRecord: object({
    transferKey: string(256),
    bundleDigest: ref('Digest'),
    scopeId: ref('Id'),
    runId: ref('Id'),
    stage: ref('VerificationStage'),
    target: ref('VerificationTargetIdentity'),
    createdAt: ref('ReadinessTime'),
  }),
  RetainedVerificationEvidence: object({
    evidenceRef: string(512),
    jobId: ref('Digest'),
    generation: issueNumber,
    evidenceDigest: ref('Digest'),
    entries: list(ref('VerificationEvidenceManifestEntry'), 64),
    retainedAt: ref('ReadinessTime'),
  }),
  VerifierKeyRecord: object({
    keyId: string(128),
    publicKey: string(4096),
    tenantId: ref('Id'),
    scopeId: ref('Id'),
    poolId: ref('Id'),
    hostId: ref('Id'),
    allowedProfileDigests: { ...list(ref('Digest'), MAX_CHECK_PINS), uniqueItems: true },
    allowedSandboxBoundaryIds: { ...list(string(256), 64), uniqueItems: true },
    expiresAt: ref('ReadinessTime'),
    revokedAt: Type.Union([ref('ReadinessTime'), Type.Null()]),
  }),
  VerificationEvidenceManifestEntry: object({
    kind: string(128),
    digests: Type.Record(
      Type.String({ pattern: '^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._:/-]{1,128}$' }),
      ref('Digest'),
      { additionalProperties: false, minProperties: 1, maxProperties: 64 },
    ),
  }),
  VerificationReprobeReceipt: {
    ...object({
      probeDigest: ref('Digest'),
      probedAt: ref('ReadinessTime'),
      expiresAt: ref('ReadinessTime'),
      profileDigest: ref('Digest'),
      inputsDigest: ref('Digest'),
      status: values('ready', 'unavailable', 'unknown'),
      outcome: values('pass', 'unavailable', 'unknown'),
      reason: values(...VERIFICATION_REASONS),
      trusted: flag,
      receiptDigest: ref('Digest'),
    }),
    allOf: [
      {
        if: { properties: { status: { const: 'ready' } } },
        then: {
          properties: {
            outcome: { const: 'pass' },
            reason: values(...PASS_VERIFICATION_REASONS),
          },
        },
      },
      {
        if: { properties: { status: { const: 'unavailable' } } },
        then: {
          properties: {
            outcome: { const: 'unavailable' },
            reason: values(...UNAVAILABLE_VERIFICATION_REASONS),
          },
        },
      },
      {
        if: { properties: { status: { const: 'unknown' } } },
        then: {
          properties: {
            outcome: { const: 'unknown' },
            reason: values(...UNKNOWN_VERIFICATION_REASONS),
          },
        },
      },
    ],
  },
  VerificationAttestation: object({
    keyId: string(128),
    algorithm: Type.Literal('ed25519'),
    nonce: string(256),
    issuedAt: ref('ReadinessTime'),
    executorRef: string(256),
    sandboxBoundaryId: string(256),
    environmentId: ref('Digest'),
    inputBundleDigest: ref('Digest'),
    reprobeReceiptDigest: ref('Digest'),
    evidenceBundleDigest: ref('Digest'),
    attestationDigest: ref('Digest'),
    signature: string(512),
  }),
  VerificationReportEnvelope: object({
    jobId: ref('Digest'),
    generation: issueNumber,
    leaseId: ref('Id'),
    token,
    result: ref('VerificationCheckResult'),
    reprobe: ref('VerificationReprobeReceipt'),
    attestation: ref('VerificationAttestation'),
    evidence: list(ref('VerificationEvidenceManifestEntry'), 64),
  }),
  VerificationReportInput: object({
    ...envelope,
    runId: ref('Id'),
    sessionId: ref('Id'),
    sessionGeneration: count,
    processInstanceId: ref('Id'),
    jobId: ref('Digest'),
    generation: issueNumber,
    leaseId: ref('Id'),
    token,
    result: ref('VerificationCheckResult'),
    reprobe: ref('VerificationReprobeReceipt'),
    attestation: ref('VerificationAttestation'),
    evidence: list(ref('VerificationEvidenceManifestEntry'), 64),
  }),
  VerificationInboxItem: object(
    {
      jobId: ref('Digest'),
      runId: ref('Id'),
      scopeId: ref('Id'),
      stage: ref('VerificationStage'),
      target: ref('VerificationTargetIdentity'),
      checkId: string(128),
      profileVersion: string(128),
      profileDigest: ref('Digest'),
      policyDigest: ref('Digest'),
      inputsDigest: ref('Digest'),
      inputDigest: ref('Digest'),
      requiredChecksDigest: ref('Digest'),
      eligibilityGeneration: issueNumber,
      state: ref('VerificationJobState'),
      transferKey: string(256),
      createdAt: ref('ReadinessTime'),
      updatedAt: ref('ReadinessTime'),
    },
    [
      'jobId',
      'runId',
      'scopeId',
      'stage',
      'target',
      'checkId',
      'profileVersion',
      'profileDigest',
      'policyDigest',
      'inputsDigest',
      'inputDigest',
      'requiredChecksDigest',
      'eligibilityGeneration',
      'state',
      'createdAt',
      'updatedAt',
    ],
  ),
  VerificationInboxInput: object(
    {
      ...envelope,
      scopeId: ref('Id'),
      runId: ref('Id'),
      sessionId: ref('Id'),
      sessionGeneration: count,
    },
    ['contractVersion', 'correlationId', 'requestId', 'scopeId', 'sessionId', 'sessionGeneration'],
  ),
  SuspectVerificationJobView: object({
    assignmentId: ref('Id'),
    jobId: ref('Digest'),
    generation: issueNumber,
    stage: ref('VerificationStage'),
    checkId: ref('VerificationCheckId'),
    jobState: ref('VerificationJobState'),
    generationState: ref('VerificationJobGenerationState'),
    eligibilityGeneration: issueNumber,
    leaseRevision: count,
    processInstanceId: ref('Id'),
    poolId: ref('Id'),
    hostId: ref('Id'),
    workspaceId: ref('Id'),
    leaseExpiresAt: ref('Time'),
    replacementsUsed: count,
    maxReplacements: count,
    reason: string(512),
  }),
  VerificationInboxView: object({
    scopeId: ref('Id'),
    items: list(ref('VerificationInboxItem'), 200),
  }),
  VerificationClaimInput: object(
    {
      ...envelope,
      runId: ref('Id'),
      scopeId: ref('Id'),
      sessionId: ref('Id'),
      sessionGeneration: count,
      processInstanceId: ref('Id'),
      jobId: ref('Digest'),
      expectedEligibilityGeneration: issueNumber,
      workspaceId: ref('Id'),
    },
    [
      'contractVersion',
      'correlationId',
      'requestId',
      'runId',
      'scopeId',
      'sessionId',
      'sessionGeneration',
      'processInstanceId',
      'jobId',
      'expectedEligibilityGeneration',
    ],
  ),
  VerificationClaimView: object(
    {
      jobId: ref('Digest'),
      runId: ref('Id'),
      scopeId: ref('Id'),
      stage: ref('VerificationStage'),
      target: ref('VerificationTargetIdentity'),
      checkId: string(128),
      profileVersion: string(128),
      profileDigest: ref('Digest'),
      policyDigest: ref('Digest'),
      inputsDigest: ref('Digest'),
      inputDigest: ref('Digest'),
      requiredChecksDigest: ref('Digest'),
      transferKey: string(256),
      generation: issueNumber,
      eligibilityGeneration: issueNumber,
      leaseId: ref('Id'),
      token: string(128),
      claimNonce: string(128),
      environmentId: ref('Digest'),
      probeDigest: ref('Digest'),
      workspaceId: ref('Id'),
      processInstanceId: ref('Id'),
      leaseRevision: count,
      renewSequence: count,
      leaseExpiresAt: ref('ReadinessTime'),
      renewBy: ref('ReadinessTime'),
      noProgressDeadlineAt: ref('ReadinessTime'),
      continuousDeadlineAt: ref('ReadinessTime'),
      state: ref('VerificationJobState'),
      generationState: ref('VerificationJobGenerationState'),
      createdAt: ref('ReadinessTime'),
    },
    [
      'jobId',
      'runId',
      'scopeId',
      'stage',
      'target',
      'checkId',
      'profileVersion',
      'profileDigest',
      'policyDigest',
      'inputsDigest',
      'inputDigest',
      'requiredChecksDigest',
      'generation',
      'eligibilityGeneration',
      'leaseId',
      'token',
      'claimNonce',
      'environmentId',
      'probeDigest',
      'processInstanceId',
      'leaseRevision',
      'renewSequence',
      'leaseExpiresAt',
      'renewBy',
      'noProgressDeadlineAt',
      'continuousDeadlineAt',
      'state',
      'generationState',
      'createdAt',
    ],
  ),
  VerificationRenewInput: object({
    ...envelope,
    runId: ref('Id'),
    sessionId: ref('Id'),
    sessionGeneration: count,
    processInstanceId: ref('Id'),
    jobId: ref('Digest'),
    generation: issueNumber,
    leaseId: ref('Id'),
    token,
    expectedLeaseRevision: count,
    renewSequence: issueNumber,
  }),
  VerificationRenewView: object({
    jobId: ref('Digest'),
    runId: ref('Id'),
    scopeId: ref('Id'),
    generation: issueNumber,
    leaseId: ref('Id'),
    processInstanceId: ref('Id'),
    leaseRevision: count,
    renewSequence: issueNumber,
    leaseExpiresAt: ref('ReadinessTime'),
    renewBy: ref('ReadinessTime'),
    noProgressDeadlineAt: ref('ReadinessTime'),
    continuousDeadlineAt: ref('ReadinessTime'),
    sessionExpiresAt: ref('ReadinessTime'),
    state: ref('VerificationJobGenerationState'),
  }),
  VerificationReportView: object(
    {
      jobId: ref('Digest'),
      runId: ref('Id'),
      scopeId: ref('Id'),
      generation: issueNumber,
      state: ref('VerificationJobState'),
      generationState: ref('VerificationJobGenerationState'),
      acceptedResult: ref('VerificationCheckResult'),
      acceptedAttestation: ref('AcceptedVerificationAttestation'),
      acceptedReportDigest: ref('Digest'),
      acceptedEvidenceRef: string(512),
      acceptedGeneration: issueNumber,
      acceptedAt: ref('ReadinessTime'),
      outcome: values(...VERIFICATION_OUTCOMES),
      reason: values(...VERIFICATION_REASONS),
      replayed: flag,
    },
    [
      'jobId',
      'runId',
      'scopeId',
      'generation',
      'state',
      'generationState',
      'outcome',
      'reason',
      'replayed',
    ],
  ),
};

export const sharedSchemaDefinitions: Record<string, unknown> = {
  ...legacy,
  ...extendedDefinitions,
};

export const sharedOperationDefinitions = {
  admit: 'AdmitInput',
  plan: 'PlanInput',
  reconcile: 'ReconcileInput',
  scope_put: 'ScopePutInput',
  grant_put: 'GrantPutInput',
  host_register: 'HostRegisterInput',
  heartbeat: 'HeartbeatInput',
  blackboard: 'BlackboardInput',
  pact_propose: 'PactProposeInput',
  pact_respond: 'PactRespondInput',
  coordination_complete: 'CoordinationCompleteInput',
  conflict_report: 'ConflictReportInput',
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
  verification_inbox: 'VerificationInboxInput',
  verification_claim: 'VerificationClaimInput',
  verification_renew: 'VerificationRenewInput',
  verification_report: 'VerificationReportInput',
} as const satisfies Record<SharedOperation, string>;

export const sharedOperations = Object.keys(sharedOperationDefinitions) as SharedOperation[];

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
  [
    'verification_inbox',
    '/v1/shared/verification/inbox',
    'VerificationInboxView',
    'List eligible pending verification check jobs for the upgraded ready runner session.',
  ],
  [
    'verification_claim',
    '/v1/shared/verification/claim',
    'VerificationClaimView',
    'Atomically claim a pending verification check job with a check-only lease.',
  ],
  [
    'verification_renew',
    '/v1/shared/verification/renew',
    'VerificationRenewView',
    'Renew an active check-only verification job lease generation.',
  ],
  [
    'verification_report',
    '/v1/shared/verification/report',
    'VerificationReportView',
    'Submit an attested verification check receipt for the leased check job generation.',
  ],
] as const;

export const sharedCatalog = [
  ...catalog.tools,
  ...pipelineTools.map(([operation, path, output, description]) => ({
    name: `postbox_shared_${operation}`,
    description,
    http: { method: 'POST', path },
    inputSchema: ref(sharedOperationDefinitions[operation]),
    outputSchema: ref(output),
    deliveryPhase: '045',
  })),
  {
    name: 'postbox_shared_blackboard',
    description: 'Read active and recently delivered peer runs in an authorized scope.',
    http: { method: 'POST', path: '/v1/shared/blackboard' },
    inputSchema: ref(sharedOperationDefinitions.blackboard),
    outputSchema: ref('ProjectBlackboardSnapshot'),
    deliveryPhase: '059',
  },
  {
    name: 'postbox_shared_coordination_complete',
    description: 'Complete awareness of exactly the claimed bulletin batch without a pact action.',
    http: { method: 'POST', path: '/v1/shared/coordination/complete' },
    inputSchema: ref(sharedOperationDefinitions.coordination_complete),
    outputSchema: ref('CoordinationCompletionReceipt'),
    deliveryPhase: '059',
  },
  {
    name: 'postbox_shared_conflict_report',
    description: 'Report peer merge conflicts for an authoritative published SHIP result.',
    http: { method: 'POST', path: '/v1/shared/conflicts/report' },
    inputSchema: ref(sharedOperationDefinitions.conflict_report),
    outputSchema: ref('ConflictReportResult'),
    deliveryPhase: '059',
  },
  ...(
    [
      ['pact_propose', '/v1/shared/pacts/propose', 'Propose a pact for a leased assignment.'],
      ['pact_respond', '/v1/shared/pacts/respond', 'Respond to the observed pact state and round.'],
    ] as const
  ).map(([operation, path, description]) => ({
    name: `postbox_shared_${operation}`,
    description,
    http: { method: 'POST', path },
    inputSchema: ref(sharedOperationDefinitions[operation]),
    outputSchema: ref('CrossCrewPact'),
    deliveryPhase: '059',
  })),
];
