import { Type, type Static } from '@sinclair/typebox';

export const StartCrewRunSchema = Type.Object(
  {
    brief: Type.String({ minLength: 1 }),
    workingContext: Type.Object({
      repoPath: Type.String({ minLength: 1 }),
      baseBranch: Type.Optional(Type.String()),
      isolation: Type.Optional(Type.Union([Type.Literal('shared'), Type.Literal('worktree')])),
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

export const PlanSubmissionSchema = Type.Object(
  {
    tasks: Type.Array(
      Type.Object({
        id: Type.String({ minLength: 1 }),
        description: Type.String(),
        dependsOn: Type.Optional(Type.Array(Type.String())),
      }),
      { minItems: 1 },
    ),
  },
  { $id: 'PlanSubmission', additionalProperties: false },
);
export type PlanSubmissionInput = Static<typeof PlanSubmissionSchema>;

export const OutcomeSchema = Type.Object(
  {
    outcome: Type.Union([Type.Literal('completed'), Type.Literal('failed')]),
    note: Type.Optional(Type.String()),
  },
  { $id: 'TaskOutcome', additionalProperties: false },
);
export type OutcomeInput = Static<typeof OutcomeSchema>;

export const ReviewSubmissionSchema = Type.Object(
  {
    decision: Type.Union([
      Type.Literal('SHIP'),
      Type.Literal('NEEDS_WORK'),
      Type.Literal('MAJOR_RETHINK'),
    ]),
    feedback: Type.String(),
  },
  { $id: 'ReviewSubmission', additionalProperties: false },
);
export type ReviewSubmissionInput = Static<typeof ReviewSubmissionSchema>;

export const GuidanceSchema = Type.Object(
  { guidance: Type.String({ minLength: 1 }) },
  { $id: 'Guidance', additionalProperties: false },
);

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
