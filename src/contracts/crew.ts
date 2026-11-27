import { ConsultationConfigSchema } from '../../specs/031-advisor-council/schemas';
import { Type, type Static } from '@sinclair/typebox';
import { SupervisionModeSchema } from '../../specs/029-owned-followthrough/schemas';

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
    }),
    config: Type.Optional(
      Type.Object({
        mode: Type.Optional(Type.Union([Type.Literal('autonomous'), Type.Literal('single_wave')])),
        workerConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        reviewIterationCap: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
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

export const OutcomeSchema = Type.Object(
  {
    inputContinuationId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,200}$' })),
    outcome: Type.Union([Type.Literal('completed'), Type.Literal('failed')]),
    note: Type.Optional(Type.String()),
    blocker: Type.Optional(BlockerSchema),
    expectedAttempt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { $id: 'TaskOutcome', additionalProperties: false },
);
export type OutcomeInput = Static<typeof OutcomeSchema>;

export const ReviewSubmissionSchema = Type.Object(
  {
    inputContinuationId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,200}$' })),
    decision: Type.Union([
      Type.Literal('SHIP'),
      Type.Literal('NEEDS_WORK'),
      Type.Literal('MAJOR_RETHINK'),
    ]),
    feedback: Type.String(),
    expectedAttempt: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { $id: 'ReviewSubmission', additionalProperties: false },
);
export type ReviewSubmissionInput = Static<typeof ReviewSubmissionSchema>;

export const ReviewRecoverySchema = Type.Object(
  {
    key: NonEmpty,
    expectedRevision: Type.Integer({ minimum: 0 }),
    reviewId: NonEmpty,
    action: Type.Union([Type.Literal('retry'), Type.Literal('escalate')]),
    guidance: NonEmpty,
  },
  { $id: 'CrewReviewRecovery', additionalProperties: false },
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

/** A role definition as returned by GET /crew/roles (feature 006 FR-002). */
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
  },
  { $id: 'RoleUpsert', additionalProperties: false },
);
export type RoleUpsertInput = Static<typeof RoleUpsertSchema>;

/**
 * A single role override from a repo's `.postbox/crew.yaml` (feature 010): every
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
