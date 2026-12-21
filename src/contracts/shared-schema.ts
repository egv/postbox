import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import {
  CLASS_C_REASON_CATEGORIES,
  EVIDENCE_ONLY_CATEGORIES,
  SHARED_ROLES,
  TASK_DELIVERY_MODES,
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
  reviewIndependence: values('distinct_user', 'distinct_member'),
  baseBranch: string(255),
  strictIssueSections: flag,
  evidenceOnlyPolicy: ref('EvidenceOnlyPolicy'),
  verificationPolicy: ref('VerificationPolicy'),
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
          'SECRET_LEAK_DETECTED',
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
    effectiveVerificationPolicy: ref('EffectiveVerificationPolicy'),
    qaChecks: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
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
const candidateRef = {
  type: 'string',
  minLength: 73,
  maxLength: 512,
  pattern:
    '^refs/postbox/candidates/(?!.*(?:\\.\\.|\\.lock(?:/|$)))[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?/a(?:0|[1-9][0-9]*)/[a-f0-9]{40}(?:[a-f0-9]{24})?$',
};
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
const extendedDefinitions: Record<string, unknown> = {
  VerificationStage: values(...VERIFICATION_STAGES),
  VerificationCandidateIdentity: object({
    kind: { type: 'string', const: 'candidate' },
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
    kind: { type: 'string', const: 'integrated_qa' },
    scopeId: ref('Id'),
    runId: ref('Id'),
    qaAttempt: count,
    integratedCommitSha: gitSha,
    integratedTreeSha: gitSha,
  }),
  VerificationTargetIdentity: {
    oneOf: [ref('VerificationCandidateIdentity'), ref('VerificationQaIdentity')],
  },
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
    durability: { type: 'string', const: 'local_only' },
    preservedAt: ref('Time'),
    receiptDigest: ref('Digest'),
  }),
  Check: {
    ...legacy.Check,
    properties: {
      ...legacy.Check.properties,
      verification: ref('VerificationCheckResult'),
    },
    allOf: checkVerificationRules,
  },
  Role: values(...SHARED_ROLES),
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
  VerificationCheckId: {
    type: 'string',
    minLength: 1,
    maxLength: MAX_CHECK_ID_LENGTH,
    pattern: '^[A-Za-z0-9._:/-]+$',
  },
  VerificationRuleMatch: {
    ...object(
      {
        labels: { type: 'array', items: string(128) },
        paths: { type: 'array', items: string(MAX_GLOB_PATTERN_LENGTH) },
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
  ReadinessTime: {
    type: 'string',
    format: 'date-time',
    pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?(?:Z|[+-]\\d{2}:\\d{2})$',
  },
  VerificationVersionToken: {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    pattern: '^[A-Za-z0-9._:/-]+$',
  },
  CapabilityTag: {
    type: 'string',
    minLength: 1,
    maxLength: MAX_CAPABILITY_TAG_LENGTH,
    pattern: '^[A-Za-z0-9._:/-]+$',
  },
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
      checks: {
        type: 'object',
        additionalProperties: false,
        maxProperties: MAX_CHECK_PINS,
        patternProperties: {
          [`^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._:/-]{1,${MAX_CHECK_ID_LENGTH}}$`]:
            ref('VerificationCheckPin'),
        },
      },
    },
    ['rules'],
  ),
  EffectiveVerificationPolicy: object({
    policyVersion: string(128),
    policyDigest: ref('Digest'),
    rules: list(ref('VerificationRule'), MAX_PLACEMENT_RULES),
    checks: {
      type: 'object',
      additionalProperties: false,
      maxProperties: MAX_CHECK_PINS,
      patternProperties: {
        [`^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9._:/-]{1,${MAX_CHECK_ID_LENGTH}}$`]:
          ref('VerificationCheckPin'),
      },
    },
    stageChecks: object({
      work: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
      review: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
      qa: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
    }),
  }),
  RunnerConfiguration: {
    ...legacy.RunnerConfiguration,
    properties: {
      ...legacy.RunnerConfiguration.properties,
      profiles: {
        ...legacy.RunnerConfiguration.properties.profiles,
        maxItems: 4,
      },
    },
  },
  TaskInput: {
    ...legacy.TaskInput,
    properties: {
      ...legacy.TaskInput.properties,
      role: values('worker', 'dev'),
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
    properties: {
      ...legacy.HostRegisterInput.properties,
      roles,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
    },
    allOf: qaOnlyRoles,
  },
  HeartbeatInput: {
    ...legacy.HeartbeatInput,
    properties: {
      ...legacy.HeartbeatInput.properties,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
    },
  },
  GrantView: {
    ...legacy.GrantView,
    properties: { ...legacy.GrantView.properties, roles },
    allOf: qaOnlyRoles,
  },
  SessionView: {
    ...legacy.SessionView,
    properties: {
      ...legacy.SessionView.properties,
      roles,
      readiness: { ...list(ref('VerificationReadinessOffer'), 32), uniqueItems: true },
    },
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
      ...optionalVerificationBindings,
    },
    allOf: [
      ...legacy.OutcomeInput.allOf,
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
  },
  TacticalDecisions: list(
    object({ what: string(512), why: string(512), alternative: string(512) }),
    12,
  ),
  ReviewInput: {
    ...legacy.ReviewInput,
    properties: {
      ...legacy.ReviewInput.properties,
      findings: list(ref('ReviewFinding'), 100),
      ...optionalVerificationBindings,
    },
    allOf: [
      verificationStageRule('review'),
      positiveVerificationPassRule('decision', 'SHIP', 'review'),
    ],
  },
  ReviewFinding: reviewFinding,
  MemberView: {
    ...legacy.MemberView,
    properties: { ...legacy.MemberView.properties, role: ref('Role') },
  },
  TaskView: {
    ...legacy.TaskView,
    properties: {
      ...legacy.TaskView.properties,
      decisions: taskDecisions,
      deliveryMode: ref('TaskDeliveryMode'),
      evidenceOnlyDeclaration: ref('EvidenceOnlyDeclaration'),
      workChecks: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
      reviewChecks: { type: 'array', items: ref('VerificationCheckId'), uniqueItems: true },
    },
  },
  ExecutionAssignment: {
    ...legacy.ExecutionAssignment,
    properties: {
      ...legacy.ExecutionAssignment.properties,
      decisions: taskDecisions,
      deliveryMode: ref('TaskDeliveryMode'),
      evidenceOnlyDeclaration: ref('EvidenceOnlyDeclaration'),
    },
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
  QaSubmitInput: {
    ...object(
      {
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
    allOf: [verificationStageRule('qa'), positiveVerificationPassRule('verdict', 'QA_PASS', 'qa')],
  },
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
];
