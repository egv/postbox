import { Type } from '@sinclair/typebox';
import {
  PlanSubmissionSchema,
  ReviewSubmissionSchema,
  StartCrewRunSchema,
} from '../../contracts/crew';
import { requireCaller } from '../../http/auth';
import type { ReviewDecision } from '../../domain/review';
import { crewRunView, type StartCrewInput } from '../../services/crew';
import type { ToolDef } from './registry';

const RunIdSchema = Type.Object({ crewRunId: Type.String() }, { $id: 'CrewRunId' });
const ClaimSchema = Type.Object({ crewRunId: Type.String() }, { $id: 'CrewClaim' });
const OutcomeToolSchema = Type.Object(
  {
    crewRunId: Type.String(),
    taskId: Type.String(),
    outcome: Type.Union([Type.Literal('completed'), Type.Literal('failed')]),
    note: Type.Optional(Type.String()),
  },
  { $id: 'CrewOutcomeTool' },
);
const SteerSchema = Type.Object(
  { crewRunId: Type.String(), guidance: Type.String() },
  { $id: 'CrewSteer' },
);
const PlanToolSchema = Type.Intersect([
  Type.Object({ crewRunId: Type.String() }),
  PlanSubmissionSchema,
]);
const ReviewToolSchema = Type.Intersect([
  Type.Object({ crewRunId: Type.String(), taskId: Type.String() }),
  ReviewSubmissionSchema,
]);

interface PlanArgs {
  crewRunId: string;
  tasks: Array<{ id: string; description: string; dependsOn?: string[]; role?: string }>;
}

/** Crew orchestration tools (US1), mirroring the HTTP operations. */
export const crewTools: ToolDef[] = [
  {
    name: 'postbox_crew_start',
    description: 'Start a crew run from a brief; spawns planner/worker/reviewer bb agents.',
    inputSchema: StartCrewRunSchema,
    handler: async (services, ctx, args) => {
      const run = await services.crew.start(requireCaller(ctx), args as unknown as StartCrewInput);
      return { id: run.id, state: run.state, createdAt: run.createdAt };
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
    handler: (services, ctx, args) =>
      crewRunView(services.crew.getRunDetail(requireCaller(ctx), args.crewRunId as string)),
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
      services.crew.pause(requireCaller(ctx), args.crewRunId as string);
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_resume',
    description: 'Resume a paused crew run.',
    inputSchema: RunIdSchema,
    handler: async (services, ctx, args) => {
      await services.crew.resume(requireCaller(ctx), args.crewRunId as string);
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
      const a = args as unknown as PlanArgs;
      await services.crew.submitPlan(requireCaller(ctx), a.crewRunId, a.tasks);
      return { ok: true };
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
    description: 'Worker role: report a claimed task as completed or failed.',
    inputSchema: OutcomeToolSchema,
    handler: async (services, ctx, args) => {
      await services.crew.reportOutcome(
        requireCaller(ctx),
        args.crewRunId as string,
        args.taskId as string,
        args.outcome as 'completed' | 'failed',
      );
      return { ok: true };
    },
  },
  {
    name: 'postbox_crew_submit_review',
    description: 'Reviewer role: SHIP / NEEDS_WORK / MAJOR_RETHINK with feedback.',
    inputSchema: ReviewToolSchema,
    handler: (services, ctx, args) =>
      services.crew.submitReview(
        requireCaller(ctx),
        args.crewRunId as string,
        args.taskId as string,
        args.decision as ReviewDecision,
        args.feedback as string,
      ),
  },
];
