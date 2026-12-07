import { ConsultationConfigSchema } from '../../specs/031-advisor-council/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { SupervisionModeSchema } from '../../specs/029-owned-followthrough/schemas';

const QualityCheckSchema = Type.Object(
  {
    command: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    reportJsonPath: Type.Optional(Type.String({ minLength: 1 })),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 300_000 })),
    allowRepoQualityCommands: Type.Optional(
      Type.Boolean({
        description: 'Repository metadata. Execution requires a separate operator grant.',
      }),
    ),
  },
  { additionalProperties: false },
);

export const StartCrewRunSchema = Type.Object(
  {
    supervision: Type.Optional(SupervisionModeSchema),
    brief: Type.String({ minLength: 1 }),
    territory: Type.Optional(Type.Array(Type.String())),
    workingContext: Type.Object({
      repoPath: Type.String({ minLength: 1 }),
      baseBranch: Type.Optional(Type.String()),
      isolation: Type.Optional(Type.Union([Type.Literal('shared'), Type.Literal('worktree')])),
      bbProject: Type.Optional(Type.String()),
      defaultHost: Type.Optional(Type.String()),
    }),
    config: Type.Optional(
      Type.Object({
        mode: Type.Optional(Type.Union([Type.Literal('autonomous'), Type.Literal('single_wave')])),
        workerConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        reviewIterationCap: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        qualityCheck: Type.Optional({
          ...QualityCheckSchema,
          description: 'Operator override for the quality command pinned to this run.',
        }),
        allowRepoQualityCommands: Type.Optional(
          Type.Boolean({
            description:
              'Grant or revoke operator approval to execute quality commands for the project. Omit to keep the current project approval.',
          }),
        ),
        models: Type.Optional(
          Type.Object({
            planner: Type.Optional(Type.String()),
            worker: Type.Optional(Type.String()),
            reviewer: Type.Optional(Type.String()),
          }),
        ),
      }),
    ),
  },
  { $id: 'StartCrewRun', additionalProperties: false },
);
export type StartCrewRunInput = Static<typeof StartCrewRunSchema>;

/**
 * Body for POST /crew/runs/from-thread (feature 012 FR-002): start a crew for a
 * bb thread's own repo without typing a path. The engine resolves the repo from
 * `threadId` (ThreadResolver), then starts exactly as POST /crew/runs would.
 * `workers` maps to `config.workerConcurrency` and `isolation` to
 * `workingContext.isolation`. A `minLength: 1` brief means a bad/empty brief
 * starts nothing.
 */
export const StartCrewFromThreadSchema = Type.Object(
  {
    supervision: Type.Optional(SupervisionModeSchema),
    threadId: Type.String({ minLength: 1 }),
    brief: Type.String({ minLength: 1 }),
    workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    isolation: Type.Optional(Type.Union([Type.Literal('shared'), Type.Literal('worktree')])),
  },
  { $id: 'StartCrewFromThread', additionalProperties: false },
);
export type StartCrewFromThreadInput = Static<typeof StartCrewFromThreadSchema>;

export const PlanSubmissionSchema = Type.Object(
  {
    inputContinuationId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,200}$' })),
    tasks: Type.Array(
      Type.Object({
        id: Type.String({ minLength: 1 }),
        description: Type.String(),
        dependsOn: Type.Optional(Type.Array(Type.String())),
        // The role key to tag this task for (feature 006 FR-005); omit for the
        // default built-in worker.
        role: Type.Optional(Type.String()),
        // Optional BB execution host id or machine name (must belong to the BB project).
        host: Type.Optional(Type.String()),
      }),
      { minItems: 1 },
    ),
  },
  { $id: 'PlanSubmission', additionalProperties: false },
);
export type PlanSubmissionInput = Static<typeof PlanSubmissionSchema>;

const NonEmpty = Type.String({ minLength: 1, pattern: '.*\\S.*' });
export const BlockerSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal('technical_dependency'),
      Type.Literal('owner_decision'),
      Type.Literal('execution_failure'),
    ]),
    reason: NonEmpty,
    references: Type.Array(NonEmpty),
    evidence: Type.Array(NonEmpty),
    suggestedPrerequisite: Type.Optional(NonEmpty),
    escalationClass: Type.Optional(Type.String({ description: 'Only Class C can be escalated.' })),
    reasonCategory: Type.Optional(
      Type.String({ description: 'Class C reason category for escalating this blocker.' }),
    ),
  },
  { additionalProperties: false },
);
export type BlockerInput = Static<typeof BlockerSchema>;
const AssessmentSchema = Type.Object(
  { inScope: Type.Boolean(), rationale: NonEmpty },
  { additionalProperties: false },
);
export const ChangeRequestSchema = Type.Object(
  {
    key: NonEmpty,
    affectedTaskIds: Type.Array(NonEmpty, { minItems: 1, uniqueItems: true }),
    scopeRationale: NonEmpty,
    reason: NonEmpty,
    references: Type.Array(NonEmpty),
    evidence: Type.Array(NonEmpty),
    blockerId: Type.Optional(NonEmpty),
    requiresDecision: Type.Boolean(),
    assessment: Type.Optional(AssessmentSchema),
  },
  { $id: 'CrewChangeRequest', additionalProperties: false },
);
export type ChangeRequestInput = Static<typeof ChangeRequestSchema>;
export const AmendmentSchema = Type.Object(
  {
    key: NonEmpty,
    requestId: NonEmpty,
    expectedRevision: Type.Integer({ minimum: 0 }),
    assessment: Type.Object(
      { inScope: Type.Literal(true), rationale: NonEmpty },
      { additionalProperties: false },
    ),
    tasks: Type.Array(
      Type.Object(
        {
          id: NonEmpty,
          description: NonEmpty,
          dependsOn: Type.Optional(Type.Array(NonEmpty)),
          role: Type.Optional(NonEmpty),
          host: Type.Optional(NonEmpty),
        },
        { additionalProperties: false },
      ),
    ),
    edges: Type.Array(
      Type.Object({ taskId: NonEmpty, dependsOn: NonEmpty }, { additionalProperties: false }),
    ),
  },
  { $id: 'CrewAmendment', additionalProperties: false },
);
export type AmendmentInput = Static<typeof AmendmentSchema>;
export const DecisionSchema = Type.Object(
  {
    key: NonEmpty,
    expectedRevision: Type.Integer({ minimum: 0 }),
    decision: Type.Union([Type.Literal('authorize'), Type.Literal('decline')]),
    guidance: NonEmpty,
    affectedTaskIds: Type.Array(NonEmpty, { minItems: 1, uniqueItems: true }),
  },
  { $id: 'CrewChangeDecision', additionalProperties: false },
);
export type DecisionInput = Static<typeof DecisionSchema>;

const DecisionText = Type.String({
  minLength: 1,
  description: '1 to 512 characters after trimming.',
});
export const WorkerDecisionSchema = Type.Object(
  { what: DecisionText, why: DecisionText, alternative: DecisionText },
  { additionalProperties: false },
);
export const TaskDecisionLedgerSchema = Type.Array(
  Type.Object(
    {
      id: Type.String(),
      tenantId: Type.String(),
      crewRunId: Type.String(),
      taskId: Type.Union([Type.String(), Type.Null()]),
      decisionClass: Type.Union([Type.Literal('A'), Type.Literal('B'), Type.Literal('C')]),
      question: Type.String(),
      choice: Type.String(),
      rationale: Type.String(),
      alternativesRejected: Type.Array(Type.String()),
      decidedBy: Type.String(),
      createdAt: Type.String(),
    },
    { additionalProperties: false },
  ),
);
export const QualityReportSchema = Type.Object(
  {
    runId: Type.String(),
    taskId: Type.String(),
    attempt: Type.Integer({ minimum: 0 }),
    scannerStatus: Type.Union([Type.Literal('ok'), Type.Literal('runner_failed')]),
    advisories: Type.Array(
      Type.Object(
        {
          rule: Type.String(),
          file: Type.String(),
          line: Type.Optional(Type.Integer({ minimum: 1 })),
          summary: Type.String(),
          redFlag: Type.Boolean(),
          severity: Type.Literal('P3'),
        },
        { additionalProperties: false },
      ),
    ),
    redFlags: Type.Array(
      Type.Object(
        {
          code: Type.String(),
          filePath: Type.String(),
          line: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
          snippet: Type.String(),
          explanation: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const OutcomeSchema = Type.Object(
  {
    inputContinuationId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,200}$' })),
    outcome: Type.Union([Type.Literal('completed'), Type.Literal('failed')]),
    note: Type.Optional(Type.String()),
    blocker: Type.Optional(BlockerSchema),
    decisions: Type.Optional(Type.Array(WorkerDecisionSchema, { maxItems: 12 })),
    expectedAttempt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { $id: 'TaskOutcome', additionalProperties: false },
);
export type OutcomeInput = Static<typeof OutcomeSchema>;

const FindingSeverity = Type.Union([Type.Literal('P1'), Type.Literal('P2'), Type.Literal('P3')]);
const CriticalFindingClass = Type.Union([
  Type.Literal('security'),
  Type.Literal('data_loss'),
  Type.Literal('auth'),
]);
const CanonicalFindingFields = {
  id: NonEmpty,
  severity: FindingSeverity,
  filePath: Type.Union([NonEmpty, Type.Null()]),
  line: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  title: NonEmpty,
  detail: Type.String(),
  class: Type.Optional(Type.Union([CriticalFindingClass, Type.Literal('standard'), Type.Null()])),
  deleteOrSimplifyTarget: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sourceRedFlagCode: Type.Optional(
    Type.Union([
      Type.Literal('SKIPPED_OR_FOCUSED_TEST'),
      Type.Literal('TYPE_OR_LINT_SUPPRESSION'),
      Type.Literal('EMPTY_CATCH_OR_SWALLOWED_ERROR'),
      Type.Literal('NEW_SOURCE_WITHOUT_TESTS'),
      Type.Literal('SUSPECTED_SECRET_LITERAL'),
      Type.Literal('SECRET_LEAK_DETECTED'),
      Type.Literal('UNSAFE_CLOSURE_KEYWORD'),
      Type.Literal('CUSTOM_QUALITY_CHECK_WARNING'),
      Type.Null(),
    ]),
  ),
  disposition: Type.Optional(
    Type.Union([Type.Literal('blocking'), Type.Literal('advisory'), Type.Literal('deferred')]),
  ),
};
export const ReviewFindingSchema = Type.Object(
  {
    ...CanonicalFindingFields,
    inDiff: Type.Boolean(),
    origin: Type.Optional(Type.Literal('engine_quality')),
  },
  { additionalProperties: false },
);
const ReviewFindingInputSchema = Type.Union([
  Type.Object(
    {
      severity: FindingSeverity,
      file: NonEmpty,
      line: Type.Optional(Type.Integer({ minimum: 1 })),
      summary: NonEmpty,
      inDiff: Type.Optional(Type.Boolean()),
      class: Type.Optional(CriticalFindingClass),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...CanonicalFindingFields, inDiff: Type.Optional(Type.Boolean()) },
    { additionalProperties: false },
  ),
]);

export const ReviewSubmissionSchema = Type.Object(
  {
    inputContinuationId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,200}$' })),
    decision: Type.Union([
      Type.Literal('SHIP'),
      Type.Literal('NEEDS_WORK'),
      Type.Literal('MAJOR_RETHINK'),
    ]),
    feedback: Type.String(),
    findings: Type.Optional(Type.Array(ReviewFindingInputSchema)),
    expectedAttempt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { $id: 'ReviewSubmission', additionalProperties: false },
);
export type ReviewSubmissionInput = Static<typeof ReviewSubmissionSchema>;

const StepbackProposalSchema = Type.Union([
  Type.Literal('simplify'),
  Type.Literal('split'),
  Type.Literal('escalate'),
]);
export const StepbackTaskProperties = {
  isStepbackRound: Type.Boolean(),
  stepbackBaseSha: Type.Union([Type.String(), Type.Null()]),
  diagnosis: Type.String(),
  keepFindings: Type.Array(Type.String()),
  origin: Type.Literal('stepback_followup'),
};
export const ReviewHistorySchema = Type.Array(
  Type.Object(
    {
      id: Type.String(),
      attempt: Type.Integer({ minimum: 0 }),
      decision: ReviewSubmissionSchema.properties.decision,
      feedback: Type.String(),
      findings: Type.Optional(Type.Array(ReviewFindingSchema)),
    },
    { additionalProperties: false },
  ),
);

export const ReviewRecoverySchema = Type.Object(
  {
    key: NonEmpty,
    expectedRevision: Type.Integer({ minimum: 0 }),
    reviewId: NonEmpty,
    action: Type.Optional(Type.Union([Type.Literal('retry'), Type.Literal('escalate')])),
    proposal: Type.Optional(StepbackProposalSchema),
    diagnosis: Type.Optional(NonEmpty),
    guidance: NonEmpty,
    keepFindings: Type.Optional(Type.Array(NonEmpty)),
    description: Type.Optional(NonEmpty),
    splitTasks: Type.Optional(Type.Array(AmendmentSchema.properties.tasks.items, { minItems: 1 })),
  },
  {
    $id: 'CrewReviewRecovery',
    additionalProperties: false,
    anyOf: [{ required: ['action'] }, { required: ['proposal', 'diagnosis'] }],
  },
);
export type ReviewRecoveryInput = Static<typeof ReviewRecoverySchema>;

export const RetryTaskSchema = Type.Object(
  {
    guidance: Type.String({ minLength: 1 }),
    description: Type.Optional(Type.String({ minLength: 1 })),
    autoResume: Type.Optional(Type.Boolean()),
    key: Type.Optional(NonEmpty),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  {
    $id: 'RetryTask',
    additionalProperties: false,
    dependencies: { key: ['expectedRevision'], expectedRevision: ['key'] },
  },
);
export type RetryTaskInput = Static<typeof RetryTaskSchema>;

export const GuidanceSchema = Type.Object(
  { guidance: Type.String({ minLength: 1 }) },
  { $id: 'Guidance', additionalProperties: false },
);

/** The orchestration kind a role plugs into (feature 006 FR-001). */
const RoleKindSchema = Type.Union([
  Type.Literal('coordinator'),
  Type.Literal('worker'),
  Type.Literal('reviewer'),
]);

/** Ordered provider/model quota failover candidate in `.postbox/crew.yaml` (feature 050). */
export const RoleModelCandidateSchema = Type.Object(
  {
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    reasoningLevel: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

/** A role definition as returned by GET /crew/roles (feature 006 FR-002, 050 FR-002). */
export const RoleDefinitionSchema = Type.Object(
  {
    key: Type.String(),
    label: Type.String(),
    kind: RoleKindSchema,
    description: Type.String(),
    prompt: Type.String(),
    model: Type.Union([Type.String(), Type.Null()]),
    tags: Type.Array(Type.String()),
    reasoningLevel: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    host: Type.Optional(Type.String()),
    fallbacks: Type.Optional(Type.Array(RoleModelCandidateSchema, { maxItems: 4 })),
  },
  { $id: 'RoleDefinition', additionalProperties: false },
);
export type RoleDefinitionView = Static<typeof RoleDefinitionSchema>;

/** The role list returned by GET /crew/roles. */
export const RoleListSchema = Type.Object(
  { roles: Type.Array(RoleDefinitionSchema) },
  { $id: 'RoleList', additionalProperties: false },
);
export type RoleList = Static<typeof RoleListSchema>;

/**
 * Upsert body for PUT /crew/roles/:key (the key comes from the path). A built-in
 * role rejects a kind change; a custom role must be worker- or reviewer-kind —
 * both enforced by CrewRolesService.
 */
export const RoleUpsertSchema = Type.Object(
  {
    label: Type.String({ minLength: 1 }),
    kind: RoleKindSchema,
    description: Type.String(),
    prompt: Type.String(),
    model: Type.Union([Type.String(), Type.Null()]),
    tags: Type.Array(Type.String()),
    host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  { $id: 'RoleUpsert', additionalProperties: false },
);
export type RoleUpsertInput = Static<typeof RoleUpsertSchema>;

/**
 * A single role override from a repo's `.postbox/crew.yaml` (feature 010, 050): every
 * field is optional (a patch, not a replace). The service enforces the same
 * invariants as the DB roles (safe-token model/key/tags, kind rules), so the
 * schema itself stays permissive.
 */
export const RolePatchSchema = Type.Object(
  {
    label: Type.Optional(Type.String()),
    kind: Type.Optional(RoleKindSchema),
    description: Type.Optional(Type.String()),
    prompt: Type.Optional(Type.String()),
    model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    tags: Type.Optional(Type.Array(Type.String())),
    reasoningLevel: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    host: Type.Optional(Type.String()),
    fallbacks: Type.Optional(Type.Array(RoleModelCandidateSchema, { maxItems: 4 })),
  },
  { additionalProperties: false },
);

/**
 * The parsed shape of a repo's `.postbox/crew.yaml` (feature 010 FR-002):
 * a top-level `maxParallelWorkers` knob and per-key role patches.
 */
export const CrewFileConfigSchema = Type.Object(
  {
    consultations: Type.Optional(ConsultationConfigSchema),
    maxParallelWorkers: Type.Optional(Type.Integer({ minimum: 1 })),
    roles: Type.Optional(Type.Record(Type.String(), RolePatchSchema)),
    qualityCheck: Type.Optional(QualityCheckSchema),
    allowRepoQualityCommands: Type.Optional(
      Type.Boolean({
        description: 'Repository metadata. Execution requires a separate operator grant.',
      }),
    ),
  },
  { additionalProperties: false },
);
export type CrewFileConfigInput = Static<typeof CrewFileConfigSchema>;

/**
 * GET /crew/projects/config response (feature 010 FR-003): the parsed file config
 * plus the merged effective roles the panel shows and the resolved file path (so
 * the UI can display the scope is file-backed).
 */
export const CrewProjectConfigSchema = Type.Object(
  {
    repoPath: Type.String(),
    configPath: Type.String(),
    config: CrewFileConfigSchema,
    roles: Type.Array(RoleDefinitionSchema),
    maxParallelWorkers: Type.Union([Type.Integer(), Type.Null()]),
  },
  { $id: 'CrewProjectConfig', additionalProperties: false },
);
export type CrewProjectConfigView = Static<typeof CrewProjectConfigSchema>;

/** PUT /crew/projects/config body (feature 010 FR-003): write the repo's file. */
export const ProjectConfigUpsertSchema = Type.Object(
  {
    repoPath: Type.String({ minLength: 1 }),
    config: CrewFileConfigSchema,
  },
  { $id: 'ProjectConfigUpsert', additionalProperties: false },
);
export type ProjectConfigUpsertInput = Static<typeof ProjectConfigUpsertSchema>;

/** A crew-run list item (feature 002 read). */
export const CrewRunSummarySchema = Type.Object(
  {
    id: Type.String(),
    title: Type.String(),
    state: Type.Union([
      Type.Literal('planning'),
      Type.Literal('executing'),
      Type.Literal('reviewing'),
      Type.Literal('paused'),
      Type.Literal('done'),
      Type.Literal('stopped'),
      Type.Literal('failed'),
    ]),
    createdAt: Type.String(),
    counts: Type.Object({
      tasks: Type.Integer(),
      shipped: Type.Integer(),
      needsHuman: Type.Integer(),
      failed: Type.Integer(),
      blocked: Type.Integer(),
    }),
  },
  { $id: 'CrewRunSummary' },
);
export type CrewRunSummary = Static<typeof CrewRunSummarySchema>;

export const TerritoryUpdateSchema = Type.Object(
  { territory: Type.Array(Type.String()) },
  { $id: 'TerritoryUpdate', additionalProperties: false },
);
export type TerritoryUpdateInput = Static<typeof TerritoryUpdateSchema>;

export const RegistryEntrySchema = Type.Object(
  {
    id: Type.String(),
    title: Type.String(),
    state: Type.String(),
    territory: Type.Array(Type.String()),
    coordinatorMemberId: Type.Union([Type.String(), Type.Null()]),
  },
  { $id: 'RegistryEntry' },
);
export const RegistrySchema = Type.Array(RegistryEntrySchema, { $id: 'CrewRegistry' });
export const OverlapEntrySchema = Type.Intersect(
  [
    RegistryEntrySchema,
    Type.Object({
      overlaps: Type.Array(Type.Object({ left: Type.String(), right: Type.String() })),
    }),
  ],
  { $id: 'CrewOverlapEntry' },
);
export const OverlapListSchema = Type.Array(OverlapEntrySchema, { $id: 'CrewOverlapList' });
