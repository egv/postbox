import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { PEER_RELATION_KINDS } from '../domain/cross-crew';
import { CLASS_C_REASON_CATEGORIES, SHARED_ROLES, type SharedOperation } from '../domain/shared';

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
const territory = { type: 'array', items: { type: 'string' } };
// JSON Schema lengths count code points, but the bridge's Value.Check counts UTF-16
// units. Count pairs and unpaired units explicitly, with disjoint alternatives so
// oversized astral strings cannot backtrack into individual surrogate halves.
const contracts = list(
  {
    type: 'string',
    minLength: 1,
    pattern:
      '^(?=[\\s\\S]*\\S)' +
      '(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\uD800-\\uDBFF]|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])){1,256}' +
      '(?![\\s\\S])',
  },
  32,
);
const crossCrewDeclarations = {
  territory,
  contracts,
  peerRelations: { type: 'array', items: ref('PeerRelationDeclaration') },
};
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
  coordinationMode: { ...values('hybrid', 'team_lead'), default: 'hybrid' },
  pactTimeoutSeconds: {
    type: 'integer',
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default: 600,
  },
};
const assignmentKind = values('planning', 'work', 'review', 'qa');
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
  round: { type: 'integer', minimum: 1, maximum: 2 },
  expiresAt: ref('Time'),
  decidedBy: ref('Id'),
  createdAt: ref('Time'),
  updatedAt: ref('Time'),
};
const crossCrewPactRequired = Object.keys(crossCrewPactProperties).filter(
  (key) => key !== 'decidedBy',
);
const pactDependencies = { type: 'array', items: ref('CrossCrewDependencyTerms') };
const crossCrewPactTerms = {
  sequence: object({ reason: { type: 'string' }, dependencies: pactDependencies }),
  deduplicate: object(
    {
      reason: { type: 'string' },
      taskIds: { type: 'array', items: ref('Id') },
      dependencies: pactDependencies,
    },
    ['reason', 'taskIds'],
  ),
  partition: object({
    reason: { type: 'string' },
    partitions: {
      type: 'array',
      items: object({ runId: ref('Id'), taskIds: { type: 'array', items: ref('Id') }, territory }, [
        'runId',
        'territory',
      ]),
    },
  }),
  shared_contract: object({
    reason: { type: 'string' },
    contracts: { type: 'array', items: { type: 'string' } },
  }),
  escalate: object({
    reason: { type: 'string' },
    reasonCategory,
    question: { type: 'string' },
    impactedBoundary: { type: 'string' },
  }),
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
    ...crossCrewDeclarations,
    coordinationMode: scopeOptions.coordinationMode,
    pactTimeoutSeconds: scopeOptions.pactTimeoutSeconds,
    pacts: { type: 'array', items: ref('CrossCrewPact') },
    dependencies: { type: 'array', items: ref('CrossCrewDependency') },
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
  CrossCrewDependencyTerms: object(crossCrewDependencyTerms, crossCrewDependencyRequired),
  CrossCrewDependency: object(
    {
      ...crossCrewDependencyTerms,
      depId: ref('Id'),
      tenantId: ref('Id'),
      scopeId: ref('Id'),
      state: values('waiting', 'satisfied', 'upstream_failed', 'cancelled'),
      satisfiedBranch: { type: 'string' },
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
  CrossCrewPact: {
    oneOf: Object.entries(crossCrewPactTerms).map(([kind, terms]) =>
      object({ ...crossCrewPactProperties, kind: { type: 'string', const: kind }, terms }, [
        ...crossCrewPactRequired,
        'kind',
        'terms',
      ]),
    ),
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
      title: { type: 'string', maxLength: 256 },
      description: { type: 'string', maxLength: 768 },
      state: values(
        'blocked',
        'ready',
        'claimed',
        'in_progress',
        'completed',
        'failed',
        'needs_human',
      ),
      territory: list({ type: 'string', maxLength: 1024 }, 32),
      contracts: list({ type: 'string', maxLength: 1024 }, 32),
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
      title: { type: 'string', maxLength: 256 },
      state: legacy.RunView.properties.state,
      stage: statusView.properties.stage,
      territory: list({ type: 'string', maxLength: 1024 }, 32),
      contracts: list({ type: 'string', maxLength: 1024 }, 32),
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
    entries: { type: 'array', items: ref('BlackboardRunEntry') },
  }),
  PeerRelationDeclaration: object(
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
  ),
  PlanInput: {
    ...legacy.PlanInput,
    properties: { ...legacy.PlanInput.properties, ...crossCrewDeclarations },
  },
  ChangeAmendInput: {
    ...legacy.ChangeAmendInput,
    properties: { ...legacy.ChangeAmendInput.properties, ...crossCrewDeclarations },
  },
  PlannerProposal: {
    ...legacy.PlannerProposal,
    properties: { ...legacy.PlannerProposal.properties, ...crossCrewDeclarations },
  },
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
      ...crossCrewDeclarations,
    },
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
    properties: {
      ...legacy.TaskView.properties,
      ...crossCrewDeclarations,
      decisions: taskDecisions,
    },
  },
  ExecutionAssignment: {
    ...legacy.ExecutionAssignment,
    properties: { ...legacy.ExecutionAssignment.properties, decisions: taskDecisions },
  },
  PlanningAssignment: {
    ...legacy.PlanningAssignment,
    properties: {
      ...legacy.PlanningAssignment.properties,
      decisions: taskDecisions,
      projectBlackboard: ref('ProjectBlackboardSnapshot'),
    },
    required: [...legacy.PlanningAssignment.required, 'projectBlackboard'],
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
  {
    name: 'postbox_shared_blackboard',
    description: 'Read active and recently delivered peer runs in an authorized scope.',
    http: { method: 'POST', path: '/v1/shared/blackboard' },
    inputSchema: ref(sharedOperationDefinitions.blackboard),
    outputSchema: ref('ProjectBlackboardSnapshot'),
    deliveryPhase: '059',
  },
];
