import { inputContract, inputOperations } from '../../contracts/crew-input-schemas';
import { InputError } from '../../contracts/crew-input';
import { supervisionOperations } from '../../../specs/029-owned-followthrough/schemas';
import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { PostboxError } from '../../domain/errors';
import {
  CrewStatsQuerySchema,
  MissionControlBoardToolSchema,
  MissionControlQuerySchema,
  type CrewStatsQuery,
  type MissionControlQuery,
} from '../../contracts/mission-control';
import {
  PlanSubmissionSchema,
  OutcomeSchema,
  RetryTaskSchema,
  ReviewRecoverySchema,
  type ReviewRecoveryInput,
  ChangeRequestSchema,
  AmendmentSchema,
  DecisionSchema,
  type BlockerInput,
  type OutcomeInput,
  type ChangeRequestInput,
  type AmendmentInput,
  type DecisionInput,
  ReviewSubmissionSchema,
  StartCrewRunSchema,
} from '../../contracts/crew';
import { requireCaller } from '../../http/auth';
import type { ReviewDecision, ReviewFindingInput } from '../../domain/review';
import { crewRunView } from '../../services/crew';
import type { StartCrewRunInput } from '../../contracts/crew';
import type { ToolDef } from './registry';

const RunIdSchema = Type.Object({ crewRunId: Type.String() }, { $id: 'CrewRunId' });
const ClaimSchema = Type.Object({ crewRunId: Type.String() }, { $id: 'CrewClaim' });
const OutcomeToolSchema = Type.Object(
  { crewRunId: Type.String(), taskId: Type.String(), ...OutcomeSchema.properties },
  { $id: 'CrewOutcomeTool', additionalProperties: false },
);
const RetryToolSchema = Type.Object(
  {
    crewRunId: Type.String({ minLength: 1 }),
    taskId: Type.String({ minLength: 1 }),
    ...RetryTaskSchema.properties,
  },
  { additionalProperties: false },
);
const ReviewRecoveryToolSchema = Type.Object(
  {
    crewRunId: Type.String({ minLength: 1 }),
    taskId: Type.String({ minLength: 1 }),
    ...ReviewRecoverySchema.properties,
  },
  { additionalProperties: false, anyOf: ReviewRecoverySchema.anyOf },
);
const SteerSchema = Type.Object(
  { crewRunId: Type.String(), guidance: Type.String() },
  { $id: 'CrewSteer' },
);
const PlanToolSchema = Type.Intersect([
  Type.Object({ crewRunId: Type.String() }),
  PlanSubmissionSchema,
]);
const ReviewToolSchema = Type.Object(
  { crewRunId: Type.String(), taskId: Type.String(), ...ReviewSubmissionSchema.properties },
  { additionalProperties: false },
);

const RequestToolSchema = Type.Object(
  { crewRunId: Type.String(), ...ChangeRequestSchema.properties },
  { additionalProperties: false },
);
const AmendmentToolSchema = Type.Object(
  { crewRunId: Type.String(), ...AmendmentSchema.properties },
  { additionalProperties: false },
);
const DecisionToolSchema = Type.Object(
  { crewRunId: Type.String(), requestId: Type.String(), ...DecisionSchema.properties },
  { additionalProperties: false },
);
function validateTool(schema: TSchema, args: unknown): void {
  if (!Value.Check(schema, args)) throw new PostboxError('INVALID_BODY', 'invalid tool input');
}

interface PlanArgs {
  crewRunId: string;
  inputContinuationId?: string;
  tasks: Array<{ id: string; description: string; dependsOn?: string[]; role?: string }>;
}

const nowTool: ToolDef = {
  name: 'postbox_crew_now',
  description: 'Read live crew stages, exact waits, and contributor progress for the tenant.',
  inputSchema: MissionControlQuerySchema,
  handler: (services, ctx, args) => {
    validateTool(MissionControlQuerySchema, args);
    return services.missionControl.getNow(requireCaller(ctx).tenantId, args as MissionControlQuery);
  },
};
const statsTool: ToolDef = {
  name: 'postbox_crew_stats',
  description: 'Read aggregate delivery, review-round, and failure statistics for the tenant.',
  inputSchema: CrewStatsQuerySchema,
  handler: (services, ctx, args) => {
    validateTool(CrewStatsQuerySchema, args);
    return services.missionControl.getStats(requireCaller(ctx).tenantId, args as CrewStatsQuery);
  },
};

/** Crew orchestration tools (US1), mirroring the HTTP operations. */
export const crewTools: ToolDef[] = [
  nowTool,
  { ...nowTool, name: 'crew_now' },
  statsTool,
  { ...statsTool, name: 'crew_stats' },
  {
    name: 'postbox_crew_board',
    description: 'Read the stage and dependency-wave board for one crew run.',
    inputSchema: MissionControlBoardToolSchema,
    handler: (services, ctx, args) => {
      validateTool(MissionControlBoardToolSchema, args);
      return services.missionControl.getBoard(
        requireCaller(ctx).tenantId,
        args.crewRunId as string,
      );
    },
  },
  ...inputOperations.map((operation): ToolDef => {
    const contract = inputContract(operation);
    return {
      name: contract.name,
      description: contract.description,
      inputSchema: contract.schema as unknown as TSchema,
      handler: (services, ctx, args) =>
        services.crew.input.call(
          operation,
          requireCaller(ctx),
          { owner: ctx.supervisorProof, member: ctx.memberProof },
          args,
        ),
    };
  }),
  ...Object.entries(supervisionOperations).map(([operation, contract]): ToolDef => {
    const name = operation as keyof typeof supervisionOperations;
    return {
      name: contract.mcp,
      description: contract.description,
      inputSchema: contract.schema,
      handler: (services, ctx, args) =>
        services.crew.supervision[name](requireCaller(ctx), ctx.supervisorProof, args),
    };
  }),
  {
    name: 'postbox_crew_start',
    description: 'Start a crew run from a brief; spawns planner/worker/reviewer bb agents.',
    inputSchema: StartCrewRunSchema,
    handler: async (services, ctx, args) => {
      validateTool(StartCrewRunSchema, args);
      const input = args as StartCrewRunInput;
      if (ctx.memberProof !== undefined) throw new InputError('FORBIDDEN');
      const run = await services.crew.start(requireCaller(ctx), input, ctx.supervisorProof);
      return services.crew.supervision.startView(run, input.supervision);
    },
  },
  {
    name: 'postbox_crew_list',
    description: "List the tenant's crew runs as summaries (newest first).",
    inputSchema: Type.Object({}, { $id: 'CrewListArgs' }),
    handler: (services, ctx) => services.crew.listRuns(requireCaller(ctx)),
  },
  {
    name: 'postbox_crew_status',
    description: 'Get live crew-run state: task graph, members, reviews.',
    inputSchema: RunIdSchema,
    handler: (services, ctx, args) => {
      const caller = requireCaller(ctx);
      const id = args.crewRunId as string;
      const view = crewRunView(services.crew.getRunDetail(caller, id));
      const {
        stage,
        bucket,
        currentWave,
        totalWaves,
        ownerNeeded,
        attention,
        waitReason,
        horizon,
        tasks,
      } = services.missionControl.getBoard(caller.tenantId, id);
      const byId = new Map(tasks.map((task) => [task.taskId, task]));
      return {
        ...view,
        stage,
        bucket,
        currentWave,
        totalWaves,
        ownerNeeded,
        attention,
        waitReason,
        horizon,
        tasks: view.tasks.map((task) => {
          const card = byId.get(task.id);
          return card
            ? {
                ...task,
                stage: card.stage,
                waveIndex: card.waveIndex,
                ownerNeeded: card.ownerNeeded,
                attention: card.attention,
                waitReason: card.waitReason,
                findingsSummary: card.findingsSummary,
                decisionsCount: card.decisionsCount,
              }
            : task;
        }),
      };
    },
  },
  {
    name: 'postbox_crew_registry',
    description: 'List active crews in the same repository and tenant.',
    inputSchema: Type.Object(
      { repoPath: Type.String({ minLength: 1 }) },
      { $id: 'CrewRegistryArgs', additionalProperties: false },
    ),
    handler: (services, ctx, args) => {
      if (typeof args.repoPath !== 'string' || !args.repoPath)
        throw new PostboxError('INVALID_BODY', 'repoPath is required');
      return services.crew.registry(requireCaller(ctx), args.repoPath);
    },
  },
  {
    name: 'postbox_crew_overlaps',
    description: 'Find active same-repository crews with overlapping territory.',
    inputSchema: RunIdSchema,
    handler: (services, ctx, args) =>
      services.crew.overlaps(requireCaller(ctx), args.crewRunId as string),
  },
  {
    name: 'postbox_crew_set_territory',
    description: 'Coordinator: set the run territory once after planning.',
    inputSchema: Type.Object(
      { crewRunId: Type.String(), territory: Type.Array(Type.String()) },
      { $id: 'CrewSetTerritoryArgs', additionalProperties: false },
    ),
    handler: (services, ctx, args) => {
      if (
        !Array.isArray(args.territory) ||
        !args.territory.every((entry) => typeof entry === 'string')
      )
        throw new PostboxError('INVALID_BODY', 'territory must be an array of strings');
      return {
        territory: services.crew.setTerritory(
          requireCaller(ctx),
          args.crewRunId as string,
          args.territory as string[],
        ),
      };
    },
  },
  {
    name: 'postbox_crew_cancel',
    description: 'Cancel a crew run; safely stops in-flight agents (claims released).',
    inputSchema: RunIdSchema,
    handler: (services, ctx, args) => {
      services.crew.cancel(requireCaller(ctx), args.crewRunId as string);
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_pause',
    description: 'Pause dispatch; in-flight tasks continue, no new waves start.',
    inputSchema: RunIdSchema,
    handler: (services, ctx, args) => {
      if (ctx.memberProof !== undefined) throw new InputError('FORBIDDEN');
      services.crew.pause(requireCaller(ctx), args.crewRunId as string, ctx.supervisorProof);
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_resume',
    description: 'Resume a paused crew run.',
    inputSchema: RunIdSchema,
    handler: async (services, ctx, args) => {
      if (ctx.memberProof !== undefined) throw new InputError('FORBIDDEN');
      await services.crew.resume(requireCaller(ctx), args.crewRunId as string, ctx.supervisorProof);
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_steer',
    description: 'Inject operator guidance into a running crew.',
    inputSchema: SteerSchema,
    handler: (services, ctx, args) => {
      services.crew.steer(requireCaller(ctx), args.crewRunId as string, args.guidance as string);
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_submit_plan',
    description: 'Planner role: submit the task graph (validated as a DAG before execution).',
    inputSchema: PlanToolSchema,
    handler: async (services, ctx, args) => {
      if (ctx.supervisorProof !== undefined) throw new InputError('FORBIDDEN');
      validateTool(
        Type.Object(
          { crewRunId: Type.String(), ...PlanSubmissionSchema.properties },
          { additionalProperties: false },
        ),
        args,
      );
      const a = args as unknown as PlanArgs;
      await services.crew.submitPlan(
        requireCaller(ctx),
        a.crewRunId,
        a.tasks,
        ctx.memberProof,
        a.inputContinuationId,
      );
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_retry_task',
    description: 'Recover a parked task with operator guidance.',
    inputSchema: RetryToolSchema,
    handler: (services, ctx, args) => {
      validateTool(RetryToolSchema, args);
      if (
        typeof args.crewRunId !== 'string' ||
        !args.crewRunId ||
        typeof args.taskId !== 'string' ||
        !args.taskId ||
        typeof args.guidance !== 'string' ||
        !args.guidance.trim() ||
        (args.description !== undefined &&
          (typeof args.description !== 'string' || !args.description.trim()))
      ) {
        throw new PostboxError(
          'INVALID_BODY',
          'run, task, guidance and any description must be nonempty strings',
        );
      }
      return services.crew.retryTask(
        requireCaller(ctx),
        args.crewRunId as string,
        args.taskId as string,
        args.guidance as string,
        args.description as string | undefined,
        {
          key: args.key as string | undefined,
          expectedRevision: args.expectedRevision as number | undefined,
          autoResume: args.autoResume as boolean | undefined,
        },
      );
    },
  },
  {
    name: 'postbox_crew_recover_review',
    description: 'Live coordinator: resolve a review Step-Back with simplify, split, or escalate.',
    inputSchema: ReviewRecoveryToolSchema,
    handler: (services, ctx, args) => {
      validateTool(ReviewRecoveryToolSchema, args);
      const { crewRunId, taskId, ...input } = args;
      return services.crew.recoverReview(
        requireCaller(ctx),
        crewRunId as string,
        taskId as string,
        input as ReviewRecoveryInput,
      );
    },
  },
  {
    name: 'postbox_crew_claim_task',
    description: 'Worker role: atomically claim one ready task (none → null).',
    inputSchema: ClaimSchema,
    handler: (services, ctx, args) =>
      services.crew.claimTask(requireCaller(ctx), args.crewRunId as string),
  },
  {
    name: 'postbox_crew_report_outcome',
    description: 'Worker role: report a claimed task; include expectedAttempt from the claim.',
    inputSchema: OutcomeToolSchema,
    handler: async (services, ctx, args) => {
      if (ctx.supervisorProof !== undefined) throw new InputError('FORBIDDEN');
      validateTool(OutcomeToolSchema, args);
      await services.crew.reportOutcome(
        requireCaller(ctx),
        args.crewRunId as string,
        args.taskId as string,
        args.outcome as 'completed' | 'failed',
        args.blocker as BlockerInput | undefined,
        args.note as string | undefined,
        args.expectedAttempt as number | undefined,
        ctx.memberProof,
        args.inputContinuationId as string | undefined,
        args.decisions as OutcomeInput['decisions'],
        services.threadResolver,
      );
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_request_change',
    description: 'Request a bounded change to this run.',
    inputSchema: RequestToolSchema,
    handler: (services, ctx, args) => {
      validateTool(RequestToolSchema, args);
      const { crewRunId, ...input } = args;
      return services.crew.requestChange(
        requireCaller(ctx),
        crewRunId as string,
        input as ChangeRequestInput,
      );
    },
  },
  {
    name: 'postbox_crew_amend_graph',
    description: 'Planner: apply a bounded additive graph amendment.',
    inputSchema: AmendmentToolSchema,
    handler: (services, ctx, args) => {
      validateTool(AmendmentToolSchema, args);
      const { crewRunId, ...input } = args;
      return services.crew.amendGraph(
        requireCaller(ctx),
        crewRunId as string,
        input as AmendmentInput,
      );
    },
  },
  {
    name: 'postbox_crew_decide_change',
    description: 'Operator: resolve a graph change decision.',
    inputSchema: DecisionToolSchema,
    handler: (services, ctx, args) => {
      validateTool(DecisionToolSchema, args);
      const { crewRunId, requestId, ...input } = args;
      return services.crew.decideChange(
        requireCaller(ctx),
        crewRunId as string,
        requestId as string,
        input as DecisionInput,
      );
    },
  },
  {
    name: 'postbox_crew_submit_review',
    description:
      'Reviewer role: SHIP / NEEDS_WORK / MAJOR_RETHINK with calibrated findings and expectedAttempt. A Step-Back A-Round requires findings with inDiff.',
    inputSchema: ReviewToolSchema,
    handler: (services, ctx, args) => {
      if (ctx.supervisorProof !== undefined) throw new InputError('FORBIDDEN');
      validateTool(ReviewToolSchema, args);
      return services.crew.submitReview(
        requireCaller(ctx),
        args.crewRunId as string,
        args.taskId as string,
        args.decision as ReviewDecision,
        args.feedback as string,
        args.expectedAttempt as number | undefined,
        ctx.memberProof,
        args.inputContinuationId as string | undefined,
        args.findings as ReviewFindingInput[] | undefined,
      );
    },
  },
];
