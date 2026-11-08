import type { CrewRole } from '../domain/types';

export interface RoleBriefParams {
  role: CrewRole;
  crewRunId: string;
  workingContextPath: string;
  brief: string;
}

/**
 * The role-specific instruction a spawned crew agent receives as its initial
 * prompt (feature 003). It tells the agent to drive the run autonomously using
 * the Postbox crew agent tools (contributed by the bb-plugin-postbox plugin).
 * The tools resolve the calling thread → this crew member, so the agent never
 * passes its own id or the run id.
 */
export function buildRoleBrief(p: RoleBriefParams): string {
  const common =
    `You are part of a Postbox crew (run ${p.crewRunId}) working in ${p.workingContextPath}. ` +
    `Coordinate ONLY through the Postbox crew tools (crew_status, crew_claim_task, ` +
    `crew_report_outcome, crew_submit_plan, crew_submit_review, crew_reserve, crew_release, ` +
    `crew_heartbeat); they already know which run and member you are. Stay strictly inside ` +
    `${p.workingContextPath} and never edit a file you have not reserved.\n\nProject brief: ${p.brief}\n\n`;

  if (p.role === 'planner') {
    return (
      common +
      `YOUR ROLE: PLANNER. Explore the repository and the brief, then break the work into a ` +
      `minimal, correct set of tasks with dependencies and submit them with crew_submit_plan ` +
      `(tasks: [{ id, description, dependsOn? }] — ids are short strings, dependsOn lists other ids). ` +
      `Do NOT implement anything. After submitting, call crew_status to confirm, then stop.`
    );
  }
  if (p.role === 'worker') {
    return (
      common +
      `YOUR ROLE: WORKER. Loop: call crew_claim_task. If you receive a task, reserve the files ` +
      `you will edit with crew_reserve, implement the task by editing files in ` +
      `${p.workingContextPath}, then RUN THE PROJECT'S CHECKS (build/tests) if any exist. Call ` +
      `crew_report_outcome with outcome "completed" only if the change is done and the checks pass, ` +
      `otherwise "failed" with a short note. Call crew_heartbeat occasionally. When crew_claim_task ` +
      `returns no task, stop.`
    );
  }
  return (
    common +
    `YOUR ROLE: REVIEWER. Loop: call crew_status and find tasks in state "completed" awaiting ` +
    `review. For each, inspect the work and call crew_submit_review with a decision — SHIP (good), ` +
    `NEEDS_WORK (fixable issues), or MAJOR_RETHINK (wrong approach) — and specific feedback. You may ` +
    `not review your own work. Continue until the run is done or stopped.`
  );
}
