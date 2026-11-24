import type { Clock } from '../domain/clock';
import type { Config } from '../config/config';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import { applyReview, type ReviewDecision } from '../domain/review';
import { readyTaskIds, validatePlan, type PlanTask } from '../domain/taskgraph';
import type { CrewRunSummary } from '../contracts/crew';
import { withCrewRun } from '../obs/logger';
import type {
  Actor,
  Caller,
  CrewActivityEvent,
  CrewActivityKind,
  CrewMember,
  CrewRole,
  CrewRun,
  CrewRunConfig,
  Task,
} from '../domain/types';
import { BUILTIN_ROLE_KEYS } from '../domain/types';
import { monotonicFactory } from 'ulid';
import type { Store } from '../store/store';
import type { CrewRolesService } from './crew-roles';
import type { CrewProjectsService } from './crew-projects';
import {
  mergeCrewConfig,
  type MergedCrewConfig,
  type ProjectConfigService,
} from './project-config';
import type { PresenceService } from './presence';
import type { RoleDefinition } from '../domain/types';
import type { Spawner, SpawnResult } from './spawner';
import { type ProjectResolver, BbCliProjectResolver } from './project-resolver';
import type { Waker } from './waker';

export interface StartCrewInput {
  brief: string;
  workingContext: {
    repoPath: string;
    baseBranch?: string;
    isolation?: 'shared' | 'worktree';
    bbProject?: string;
  };
  config?: Partial<CrewRunConfig>;
}

export interface PlanTaskInput {
  id: string;
  description: string;
  dependsOn?: string[];
  /** The role key to tag this task for (FR-005); omit for the default worker. */
  role?: string;
}

export interface CrewRunView {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  summary: Record<string, unknown> | null;
  members: Array<{
    id: string;
    role: string;
    state: string;
    bbThreadId: string | null;
    currentActivity: string | null;
  }>;
  tasks: Array<{
    id: string;
    description: string;
    dependsOn: string[];
    state: string;
    claimedBy: string | null;
    attempt: number;
  }>;
}

/** Max length of a derived run title. Generous on purpose — the panel truncates
 *  with CSS to the actual available width, so this only bounds pathological
 *  single-line briefs rather than dictating how much shows on screen. */
const RUN_TITLE_MAX = 160;

/**
 * Derive a human-readable run title from its brief (FR-001): the first
 * non-empty line, trimmed to {@link RUN_TITLE_MAX} chars with an ellipsis when
 * longer. Falls back to a short id suffix when the brief is empty/whitespace.
 */
export function deriveRunTitle(brief: string, runId: string): string {
  const firstLine = brief
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return `run ${runId.slice(-6)}`;
  if (firstLine.length <= RUN_TITLE_MAX) return firstLine;
  return `${firstLine.slice(0, RUN_TITLE_MAX - 1).trimEnd()}…`;
}

/** The flat run view returned identically by the HTTP route and the MCP tool. */
export function crewRunView(detail: {
  run: CrewRun;
  members: CrewMember[];
  tasks: Task[];
}): CrewRunView {
  return {
    id: detail.run.id,
    title: deriveRunTitle(detail.run.brief, detail.run.id),
    state: detail.run.state,
    createdAt: detail.run.createdAt,
    summary: detail.run.summary,
    members: detail.members.map((m) => ({
      id: m.id,
      role: m.role,
      state: m.state,
      bbThreadId: m.bbThreadId,
      currentActivity: m.currentActivity,
    })),
    tasks: detail.tasks.map((t) => ({
      id: t.id,
      description: t.description,
      dependsOn: t.dependsOn,
      state: t.state,
      claimedBy: t.claimedBy,
      attempt: t.attempt,
    })),
  };
}

export class CrewService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly spawner: Spawner,
    private readonly config: Config,
    private readonly waker: Waker,
    private readonly crewRoles: CrewRolesService,
    private readonly crewProjects: CrewProjectsService,
    private readonly projectConfig: ProjectConfigService,
    private readonly presence: PresenceService,
    private readonly projectResolver: ProjectResolver = new BbCliProjectResolver(),
  ) {}

  /**
   * Refresh a crew member's presence on any tool call (claim/report/review/…), so
   * an agent actively driving its run is kept alive between its own heartbeats —
   * liveness no longer depends on the agent remembering to call crew_heartbeat.
   */
  private touch(caller: Caller): void {
    this.presence.heartbeat(caller);
  }

  /** Monotonic id source for activity events so several recorded in the same
   *  millisecond still sort in insertion order (the timeline must read in order). */
  private readonly nextActivityId = monotonicFactory();

  /** Append one human-readable entry to the run's activity timeline (feature 004). */
  private recordActivity(
    run: CrewRun,
    e: {
      kind: CrewActivityKind;
      summary: string;
      actorId?: string | null;
      role?: string | null;
      taskId?: string | null;
      detail?: string | null;
    },
  ): void {
    this.store.insertCrewActivity({
      id: this.nextActivityId(),
      tenantId: run.tenantId,
      crewRunId: run.id,
      kind: e.kind,
      actorId: e.actorId ?? null,
      role: e.role ?? null,
      taskId: e.taskId ?? null,
      summary: e.summary,
      detail: e.detail ?? null,
      createdAt: this.clock.now().toISOString(),
    });
  }

  /** Short task label for timeline text: the plan-local suffix after `runId:`. */
  private shortTask(taskId: string): string {
    const idx = taskId.lastIndexOf(':');
    return idx >= 0 ? taskId.slice(idx + 1) : taskId;
  }

  /**
   * Wake the idle members of a role so they act the instant their work is ready,
   * rather than on their own poll cadence (research D8). Fire-and-forget and
   * autonomous-only: it must never block or break the protocol call, and a
   * manual-protocol run drives itself. Waking a live member harmlessly steers it.
   */
  private wakeRole(run: CrewRun, role: CrewRole, reason: string): void {
    if (run.config.mode !== 'autonomous') return;
    for (const member of this.store.listCrewMembers(run.id)) {
      if (
        this.slotForRoleKey(run.tenantId, member.role) === role &&
        member.bbThreadId &&
        member.state !== 'finished' &&
        member.state !== 'dead'
      ) {
        void this.waker.wake(member.bbThreadId, reason);
      }
    }
  }

  async start(caller: Caller, input: StartCrewInput): Promise<CrewRun> {
    const now = this.clock.now().toISOString();
    // A run's project is its canonical repo path (feature 009 FR-003). Canonicalize
    // once on start so later project/role lookups are stable and identical to the
    // key a Settings write lands on.
    const repoPath = this.crewProjects.canonicalize(input.workingContext.repoPath);
    // `bb thread spawn` requires a --project. Prefer an explicit project passed in
    // (from the calling thread for a chat start, or the CLI --project flag); else
    // resolve it from the repo path (handles a git worktree of a project's repo).
    const bbProject =
      input.workingContext.bbProject ?? (await this.projectResolver.resolve(repoPath));
    // Feature 010 FR-001/FR-005: the per-project config lives in the repo, at
    // `<repo>/.postbox/crew.yaml`. Resolve the run's roles (global ← file, merged
    // by key, patch semantics) and worker cap from that file — the DB per-project
    // store is no longer read. A missing file resolves byte-identically to today;
    // a malformed/invalid file falls back to global and records a warning below,
    // and NEVER fails the run.
    const globalRoles = this.crewRoles.list(caller.tenantId);
    let merged: MergedCrewConfig = { roles: globalRoles, maxParallelWorkers: null };
    let configWarning: string | null = null;
    try {
      merged = mergeCrewConfig(globalRoles, this.projectConfig.read(repoPath));
    } catch (err) {
      configWarning = err instanceof Error ? err.message : String(err);
    }
    // Effective per-run worker cap (FR-006/FR-001): an explicit workerConcurrency on
    // the start request wins; else the file's maxParallelWorkers; else the global
    // default (4).
    const effectiveMax =
      input.config?.workerConcurrency ??
      merged.maxParallelWorkers ??
      this.config.defaultProjectMaxWorkers;
    const runConfig: CrewRunConfig = {
      mode: input.config?.mode ?? 'autonomous',
      workerConcurrency: effectiveMax,
      reviewIterationCap: input.config?.reviewIterationCap ?? 3,
      models: input.config?.models ?? this.config.defaultModels,
      // The run's effective role roster, resolved once at start and carried on the
      // run so orchestration never re-reads the file per task (FR-001/FR-005).
      roles: merged.roles,
    };
    const run: CrewRun = {
      id: newId(),
      tenantId: caller.tenantId,
      brief: input.brief,
      workingContext: {
        repoPath,
        ...(input.workingContext.baseBranch ? { baseBranch: input.workingContext.baseBranch } : {}),
        isolation: input.workingContext.isolation ?? 'shared',
        ...(bbProject ? { bbProject } : {}),
      },
      config: runConfig,
      state: 'planning',
      summary: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertCrewRun(run);
    withCrewRun(run.id).info({ brief: input.brief }, 'crew run started; spawning planner');
    this.recordActivity(run, {
      kind: 'run_started',
      role: 'operator',
      actorId: caller.actorId,
      summary: 'started the crew run',
      detail: input.brief,
    });
    // FR-001: a malformed/invalid .postbox/crew.yaml never fails the run — it fell
    // back to the global roster above; surface it as a warning on the timeline so
    // the operator can see the file was ignored.
    if (configWarning) {
      withCrewRun(run.id).warn(
        { error: configWarning },
        'ignored an invalid .postbox/crew.yaml; using global defaults',
      );
      this.recordActivity(run, {
        kind: 'guidance',
        role: 'system',
        summary: 'ignored an invalid .postbox/crew.yaml — using global defaults',
        detail: configWarning,
      });
    }
    try {
      await this.spawnMember(run, 'planner', runConfig.models.planner, this.buildRoleRoster(run));
    } catch (err) {
      // No planner means no run: fail it visibly (the member is already marked
      // dead with the reason on the timeline) instead of sitting in "planning".
      const reason = err instanceof Error ? err.message : String(err);
      this.transitionRun(run, 'failed', { reason: `planner spawn failed: ${reason}` });
      throw err;
    }
    return run;
  }

  async submitPlan(caller: Caller, runId: string, tasks: PlanTaskInput[]): Promise<void> {
    const run = this.requireRun(caller, runId);
    this.touch(caller);
    if (run.state !== 'planning') {
      throw new PostboxError(
        'CONFLICT',
        `run ${runId} is not accepting a plan (state ${run.state})`,
      );
    }
    this.requireMemberRole(caller, run, 'planner');
    this.activateMember(caller);
    const planTasks: PlanTask[] = tasks.map((t) => ({
      id: t.id,
      description: t.description,
      dependsOn: t.dependsOn ?? [],
    }));
    try {
      validatePlan(planTasks);
    } catch (err) {
      this.transitionRun(run, 'failed', { reason: 'invalid plan' });
      throw err;
    }

    // Resolve each task's effective worker role: a tag naming a worker-kind
    // custom role is kept; untagged, 'worker', or anything else (unknown /
    // non-worker) becomes a plain built-in worker task (role undefined), so
    // backward compatibility holds (FR-005). Roles are the run's project-merged
    // config (feature 009 FR-003).
    const roleDefs = this.rolesForRun(run);
    const workerRoleKeys = new Set(
      roleDefs.filter((r) => r.kind === 'worker' && r.key !== 'worker').map((r) => r.key),
    );
    const effectiveRole = (tag: string | undefined): string | undefined =>
      tag && workerRoleKeys.has(tag) ? tag : undefined;

    const now = this.clock.now().toISOString();
    for (const t of tasks) {
      const role = effectiveRole(t.role);
      const task: Task = {
        id: `${run.id}:${t.id}`,
        tenantId: run.tenantId,
        crewRunId: run.id,
        description: t.description,
        dependsOn: (t.dependsOn ?? []).map((d) => `${run.id}:${d}`),
        ...(role ? { role } : {}),
        state: (t.dependsOn ?? []).length === 0 ? 'ready' : 'blocked',
        claimedBy: null,
        attempt: 0,
        createdAt: now,
        updatedAt: now,
      };
      this.store.insertTask(task);
    }
    this.transitionRun(run, 'executing');
    withCrewRun(run.id).info({ taskCount: planTasks.length }, 'plan accepted; executing waves');
    this.recordActivity(run, {
      kind: 'plan_submitted',
      role: 'planner',
      actorId: caller.actorId,
      summary: `proposed a plan of ${planTasks.length} task${planTasks.length === 1 ? '' : 's'}`,
      detail: planTasks
        .map(
          (t) =>
            `• ${t.id}: ${t.description}${t.dependsOn.length ? ` (after ${t.dependsOn.join(', ')})` : ''}`,
        )
        .join('\n'),
    });

    // Reviewer-kind roles are spawned once each, as before — the global worker
    // cap governs only the elastic worker fan-out (FR-005/FR-007). The built-in
    // reviewer honors the run's per-role model override; custom roles use their
    // own pinned model.
    for (const def of roleDefs.filter((r) => r.kind === 'reviewer')) {
      const override = def.key === 'reviewer' ? run.config.models.reviewer : undefined;
      // A reviewer that fails to spawn is recorded (member_dead + timeline) by
      // spawnMember; swallow here so one failure doesn't abort the whole flow.
      await this.spawnMember(run, def.key, override).catch(() => undefined);
    }
    // Heal the roster (feature 011): spawn the initial worker fan-out now, and on
    // every later transition re-spawn any reviewer/worker that was idle-reaped.
    await this.healRoster(run);
  }

  /**
   * Spawn workers to match the currently ready, claimable tasks per worker role
   * (feature 009 FR-005/FR-006/FR-007). For each worker role with ready work,
   * the target is `min(readyForRole, effectiveMax) − liveForRole`, floored at 0 —
   * never more than there is ready work for, never past the per-run cap. Each
   * spawn also checks the global `POSTBOX_MAX_WORKERS` headroom (live workers
   * across ALL runs); when the global cap is hit, spawning stops and the idle
   * work simply waits for a slot. Idle workers are never proactively killed — a
   * worker stops on its own when `crew_claim_task` returns nothing.
   *
   * Called at plan time and on every unblock (a SHIP that frees dependents, a
   * NEEDS_WORK requeue, or a resume), wherever `wakeRole('worker', …)` fires.
   */
  private async scaleWorkers(run: CrewRun): Promise<void> {
    const effectiveMax = this.maxParallelWorkers(run);
    const members = this.store.listCrewMembers(run.id);
    // Ready, claimable tasks grouped by the worker role that may claim them: an
    // untagged task is the built-in `worker`'s; a tagged task is its role's.
    const readyByRole = new Map<string, number>();
    for (const task of this.store.listTasks(run.id)) {
      if (task.state !== 'ready') continue;
      const roleKey = task.role ?? 'worker';
      readyByRole.set(roleKey, (readyByRole.get(roleKey) ?? 0) + 1);
    }
    for (const [roleKey, readyCount] of readyByRole) {
      const liveForRole = members.filter(
        (m) => m.role === roleKey && (m.state === 'spawning' || m.state === 'active'),
      ).length;
      let target = Math.min(readyCount, effectiveMax) - liveForRole;
      const model = roleKey === 'worker' ? run.config.models.worker : undefined;
      while (target > 0) {
        // Global hard cap across ALL runs (FR-007): only spawn within headroom.
        if (this.store.countLiveCrewWorkers(run.tenantId) >= this.config.maxWorkers) return;
        // A worker that fails to spawn is recorded by spawnMember; swallow so the
        // fan-out loop continues (degraded, but visible on the timeline).
        await this.spawnMember(run, roleKey, model).catch(() => undefined);
        target -= 1;
      }
    }
  }

  /**
   * Ensure every role with pending work has the live members it needs (feature
   * 011) — re-spawning members that were idle-reaped, within the caps. Reviewers
   * act on completed-but-unshipped tasks (not ready ones), so `scaleWorkers`
   * never covers them: ensure ≥1 live member per reviewer-kind role whenever
   * there is review work. Then run the worker fan-out. Called on every transition
   * and from the reaper, so a dead member is replaced the moment there is work
   * for its role; a healthy roster spawns nothing.
   */
  private async healRoster(run: CrewRun): Promise<void> {
    if (run.config.mode === 'autonomous') {
      const hasReviewWork = this.store
        .listTasks(run.id)
        .some((t) => t.state === 'completed' && !this.isShipped(t));
      if (hasReviewWork) {
        const members = this.store.listCrewMembers(run.id);
        for (const def of this.rolesForRun(run).filter((r) => r.kind === 'reviewer')) {
          const live = members.some(
            (m) => m.role === def.key && (m.state === 'spawning' || m.state === 'active'),
          );
          if (live) continue;
          // Reviewers count against the global cap too (009 FR-007).
          if (this.store.countLiveCrewWorkers(run.tenantId) >= this.config.maxWorkers) break;
          const override = def.key === 'reviewer' ? run.config.models.reviewer : undefined;
          // A reviewer that fails to spawn is recorded (member_dead + timeline) by
          // spawnMember; swallow here so one failure doesn't abort the whole flow.
          await this.spawnMember(run, def.key, override).catch(() => undefined);
        }
      }
    }
    await this.scaleWorkers(run);
  }

  /** Change the shared live-member cap and wake eligible runs when it grows. */
  async setGlobalMemberLimit(tenantId: string, limit: number): Promise<void> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
      throw new PostboxError(
        'INVALID_BODY',
        'global member limit must be an integer from 1 to 256',
      );
    }
    const previous = this.config.maxWorkers;
    this.config.maxWorkers = limit;
    if (limit <= previous) return;
    for (const run of this.store.listCrewRuns(tenantId)) {
      if (run.state === 'executing') await this.healRoster(run);
    }
  }

  claimTask(caller: Caller, runId: string): Task | null {
    const run = this.requireRun(caller, runId);
    this.touch(caller);
    this.requireMemberRole(caller, run, 'worker');
    if (run.state !== 'executing') return null;
    this.activateMember(caller);
    const claimedCount = this.store.listTasks(run.id).filter((t) => t.state === 'claimed').length;
    if (claimedCount >= run.config.workerConcurrency) return null;
    const now = this.clock.now().toISOString();
    // Match tasks to this worker's role key; a built-in worker (role 'worker')
    // claims untagged tasks, a custom-role worker claims only its tagged tasks.
    const member = this.store.getCrewMember(run.tenantId, caller.actorId);
    const roleKey = member?.role ?? 'worker';
    const task = this.store.claimOneReadyTask(run.id, caller.actorId, roleKey, now);
    if (task) {
      this.recordActivity(run, {
        kind: 'task_claimed',
        role: 'worker',
        actorId: caller.actorId,
        taskId: task.id,
        summary: `claimed task ${this.shortTask(task.id)}`,
        detail: task.description,
      });
    }
    return task ?? null;
  }

  async reportOutcome(
    caller: Caller,
    runId: string,
    taskId: string,
    outcome: 'completed' | 'failed',
  ): Promise<void> {
    const run = this.requireRun(caller, runId);
    this.touch(caller);
    const task = this.store.getTask(run.tenantId, taskId);
    if (!task || task.crewRunId !== run.id) {
      throw new PostboxError('NOT_FOUND', `unknown task: ${taskId}`);
    }
    if (task.claimedBy !== caller.actorId || task.state !== 'claimed') {
      throw new PostboxError('FORBIDDEN', 'task not claimed by caller');
    }
    const now = this.clock.now().toISOString();
    // completed → awaiting review (does not unblock dependents until SHIP).
    // failed → parked as needs_human (feature 016 FR-001): a failed report is
    // usually a correct refusal (over-tight scope), not a dead end — it must not
    // kill the run. It becomes a human-actionable task; the run keeps running
    // independent work and pauses (not dies) if nothing else is runnable (FR-002).
    const nextState = outcome === 'completed' ? 'completed' : 'needs_human';
    this.store.updateTask({ ...task, state: nextState, updatedAt: now });
    // Release the reporting member's file reservations (FR-003): the worker is
    // done editing this task's files, so a retrying worker isn't blocked by a
    // RESERVATION_CONFLICT on paths the reporter still nominally held.
    this.store.releaseHeldReservationsByHolder(caller.actorId, now);
    withCrewRun(run.id).info({ taskId, outcome, nextState }, 'task outcome reported');
    this.recordActivity(run, {
      kind: outcome === 'completed' ? 'task_completed' : 'task_failed',
      role: 'worker',
      actorId: caller.actorId,
      taskId,
      summary:
        outcome === 'completed'
          ? `finished task ${this.shortTask(taskId)} — awaiting review`
          : `could not complete task ${this.shortTask(taskId)} — needs a human`,
    });
    // A completed task is now awaiting review — ensure a live reviewer exists
    // (re-spawn one if it was idle-reaped, feature 011) and wake it.
    if (outcome === 'completed') {
      await this.healRoster(run);
      this.wakeRole(
        run,
        'reviewer',
        'A task is completed and awaiting your review. Call crew_status, inspect the change, then crew_submit_review.',
      );
    }
    this.maybeCompleteRun(run);
  }

  async submitReview(
    caller: Caller,
    runId: string,
    taskId: string,
    decision: ReviewDecision,
    feedback: string,
  ): Promise<Task> {
    const run = this.requireRun(caller, runId);
    this.touch(caller);
    const task = this.store.getTask(run.tenantId, taskId);
    if (!task || task.crewRunId !== run.id) {
      throw new PostboxError('NOT_FOUND', `unknown task: ${taskId}`);
    }
    if (task.state !== 'completed') {
      throw new PostboxError('CONFLICT', `task ${taskId} is not awaiting review`);
    }
    this.requireMemberRole(caller, run, 'reviewer');
    // Separation of duties: a reviewer may not review work they performed.
    if (task.claimedBy === caller.actorId) {
      throw new PostboxError('FORBIDDEN', 'cannot review your own work');
    }
    this.activateMember(caller);
    const now = this.clock.now().toISOString();
    this.store.insertReview({
      id: newId(),
      tenantId: run.tenantId,
      crewRunId: run.id,
      taskId,
      attempt: task.attempt,
      decision,
      feedback,
      createdAt: now,
    });
    const outcome = applyReview(decision, task.attempt, run.config.reviewIterationCap);
    const updated: Task = {
      ...task,
      state: outcome.state,
      attempt: outcome.attempt,
      updatedAt: now,
    };
    this.store.updateTask(updated);
    withCrewRun(run.id).info({ taskId, decision, newState: outcome.state }, 'review recorded');
    const verdict =
      decision === 'SHIP'
        ? 'shipped'
        : decision === 'NEEDS_WORK'
          ? 'sent back for rework'
          : 'flagged for a rethink';
    this.recordActivity(run, {
      kind: 'review',
      role: 'reviewer',
      actorId: caller.actorId,
      taskId,
      summary: `reviewed ${this.shortTask(taskId)}: ${decision} — ${verdict}`,
      detail: feedback,
    });

    // Only a SHIP (terminal success) unblocks dependents — and only in autonomous mode.
    if (decision === 'SHIP' && run.config.mode === 'autonomous') {
      this.recomputeReady(run.id, now);
    }
    // A review either unblocked dependents (SHIP) or re-queued this task
    // (NEEDS_WORK). If anything is now claimable, elastically spawn workers to
    // match the newly ready work (FR-005) and wake the idle ones to claim it.
    if (this.store.listTasks(run.id).some((t) => t.state === 'ready')) {
      await this.healRoster(run);
      this.wakeRole(run, 'worker', 'A task is ready to claim. Call crew_claim_task.');
    }
    this.maybeCompleteRun(run);
    return this.store.getTask(run.tenantId, taskId) ?? updated;
  }

  /**
   * Mark a terminal run's members `finished` and release their reservations.
   * Essential for the global worker cap (feature 009 FR-007): a done/stopped run
   * must not keep counting its idle members as live, or stale members from past
   * runs exhaust `POSTBOX_MAX_WORKERS` and throttle new runs until the reaper
   * eventually kills them.
   */
  private finishRunMembers(run: CrewRun, now: string): void {
    for (const member of this.store.listCrewMembers(run.id)) {
      this.store.releaseHeldReservationsByHolder(member.id, now);
      if (member.state !== 'finished' && member.state !== 'dead') {
        this.store.updateCrewMember({ ...member, state: 'finished' });
      }
    }
  }

  cancel(caller: Caller, runId: string): void {
    const run = this.requireRun(caller, runId);
    const now = this.clock.now().toISOString();
    this.finishRunMembers(run, now);
    // Return any in-flight claims so nothing dangles (SC-010).
    for (const task of this.store.listTasks(run.id)) {
      if (task.state === 'claimed') {
        this.store.updateTask({ ...task, state: 'ready', claimedBy: null, updatedAt: now });
      }
    }
    this.transitionRun(run, 'stopped', { reason: 'cancelled' });
    withCrewRun(run.id).info('crew run cancelled; in-flight work safely stopped');
    this.recordActivity(run, {
      kind: 'run_cancelled',
      role: 'operator',
      actorId: caller.actorId,
      summary: 'cancelled the run — in-flight work safely stopped',
    });
  }

  pause(caller: Caller, runId: string): void {
    const run = this.requireRun(caller, runId);
    if (run.state === 'executing' || run.state === 'reviewing') {
      this.transitionRun(run, 'paused');
      this.recordActivity(run, {
        kind: 'run_paused',
        role: 'operator',
        actorId: caller.actorId,
        summary: 'paused the run',
      });
    }
  }

  async resume(caller: Caller, runId: string): Promise<void> {
    const run = this.requireRun(caller, runId);
    if (run.state === 'paused') {
      this.transitionRun(run, 'executing');
      this.recordActivity(run, {
        kind: 'run_resumed',
        role: 'operator',
        actorId: caller.actorId,
        summary: 'resumed the run',
      });
      // Workers may have stopped on an empty claim while paused — re-scale to the
      // ready work (FR-005), then wake any that are still live.
      await this.healRoster(run);
      // Members went idle while paused — wake them so work resumes at once.
      this.wakeRole(run, 'worker', 'The run resumed. Call crew_claim_task for any ready task.');
      this.wakeRole(
        run,
        'reviewer',
        'The run resumed. Review any completed tasks awaiting review.',
      );
    }
  }

  steer(caller: Caller, runId: string, guidance: string): void {
    const run = this.requireRun(caller, runId);
    withCrewRun(run.id).info({ guidance }, 'operator guidance injected');
    this.recordActivity(run, {
      kind: 'guidance',
      role: 'operator',
      actorId: caller.actorId,
      summary: 'sent guidance to the crew',
      detail: guidance,
    });
  }

  getRunDetail(
    caller: Caller,
    runId: string,
  ): { run: CrewRun; members: CrewMember[]; tasks: Task[] } {
    const run = this.requireRun(caller, runId);
    return {
      run,
      members: this.store.listCrewMembers(run.id),
      tasks: this.store.listTasks(run.id),
    };
  }

  /** Resolve a crew member by its bb thread id (feature 003 identity). */
  memberByThreadId(caller: Caller, bbThreadId: string): CrewMember | undefined {
    return this.store.getCrewMemberByThreadId(caller.tenantId, bbThreadId);
  }

  /** The run's activity timeline in chronological order (feature 004). */
  listActivity(caller: Caller, runId: string): CrewActivityEvent[] {
    const run = this.requireRun(caller, runId);
    return this.store.listCrewActivity(run.id);
  }

  /** Read-only: list the tenant's crew runs as summaries (feature 002). */
  listRuns(caller: Caller): CrewRunSummary[] {
    return this.store.listCrewRuns(caller.tenantId).map((run) => {
      const tasks = this.store.listTasks(run.id);
      return {
        id: run.id,
        title: deriveRunTitle(run.brief, run.id),
        state: run.state,
        createdAt: run.createdAt,
        counts: {
          tasks: tasks.length,
          shipped: tasks.filter((t) => t.state === 'completed').length,
          needsHuman: tasks.filter((t) => t.state === 'needs_human').length,
          failed: tasks.filter((t) => t.state === 'failed').length,
          blocked: tasks.filter((t) => t.state === 'blocked').length,
        },
      };
    });
  }

  /** Mark crew members still 'spawning' past the join timeout as dead (FR-018). */
  checkSpawnTimeouts(caller: Caller, runId: string): { deadMembers: string[] } {
    const run = this.requireRun(caller, runId);
    const nowMs = this.clock.now().getTime();
    const deadMembers: string[] = [];
    for (const member of this.store.listCrewMembers(run.id)) {
      if (member.state !== 'spawning') continue;
      const age = nowMs - new Date(member.createdAt).getTime();
      if (age > this.config.spawnJoinTimeoutMs) {
        this.store.updateCrewMember({ ...member, state: 'dead' });
        deadMembers.push(member.id);
        withCrewRun(run.id).warn(
          { memberId: member.id, role: member.role },
          'crew member failed to join within spawn timeout; degrading run',
        );
      }
    }
    if (deadMembers.length > 0 && run.state === 'planning') {
      this.transitionRun(run, 'failed', { reason: 'planner failed to join' });
    }
    return { deadMembers };
  }

  /** Reaper hook: a dead actor's claimed task is re-queued so work is never stuck. */
  handleActorDead(actorId: string, tenantId: string): void {
    const member = this.store.getCrewMember(tenantId, actorId);
    if (!member) return;
    this.store.updateCrewMember({ ...member, state: 'dead' });
    const run = this.store.getCrewRun(tenantId, member.crewRunId);
    const now = this.clock.now().toISOString();
    // Best-effort: tell a reaped member's thread to stop so a zombie agent cannot
    // keep editing the worktree a replacement will also edit. Fire-and-forget.
    if (member.bbThreadId) {
      void this.waker.wake(
        member.bbThreadId,
        'You have been removed from this Postbox crew (declared offline). Stop now and make no further edits.',
      );
    }
    // Free the dead member's file reservations so a replacement worker isn't
    // blocked by RESERVATION_CONFLICT on files held by an actor that is gone.
    this.store.releaseHeldReservationsByHolder(actorId, now);
    for (const task of this.store.listTasks(member.crewRunId)) {
      if (task.state === 'claimed' && task.claimedBy === actorId) {
        this.store.updateTask({ ...task, state: 'ready', claimedBy: null, updatedAt: now });
        withCrewRun(member.crewRunId).info(
          { taskId: task.id, deadWorker: actorId },
          're-queued dead worker task',
        );
        if (run) {
          this.recordActivity(run, {
            kind: 'member_dead',
            role: member.role,
            actorId,
            taskId: task.id,
            summary: `${member.role} went offline — task ${this.shortTask(task.id)} re-queued`,
          });
        }
      }
    }
    // Self-heal (feature 011): a dead member — worker OR reviewer, whether or not
    // it held a task — is replaced the moment there is pending work for its role.
    // Fire-and-forget so the reaper is never blocked and never sees a rejection.
    if (run && (run.state === 'executing' || run.state === 'reviewing')) {
      void this.healRoster(run).catch((err: unknown) =>
        withCrewRun(run.id).warn({ err }, 'roster heal after member death failed'),
      );
    }
  }

  // ---- internals ----

  private requireRun(caller: Caller, runId: string): CrewRun {
    const run = this.store.getCrewRun(caller.tenantId, runId);
    if (!run) throw new PostboxError('NOT_FOUND', `unknown crew run: ${runId}`);
    return run;
  }

  /**
   * Require the caller to be a crew member of this run filling the given
   * orchestration slot. A custom worker-/reviewer-kind role satisfies the
   * `worker`/`reviewer` slot via its definition's kind (FR-005).
   */
  private requireMemberRole(caller: Caller, run: CrewRun, role: CrewRole): CrewMember {
    const member = this.store.getCrewMember(caller.tenantId, caller.actorId);
    if (
      !member ||
      member.crewRunId !== run.id ||
      this.slotForRoleKey(run.tenantId, member.role) !== role
    ) {
      throw new PostboxError('FORBIDDEN', `caller is not the ${role} of run ${run.id}`);
    }
    return member;
  }

  /**
   * The orchestration slot a role key fills, derived from its definition's kind
   * (coordinator → planner). Falls back to the built-in map then `worker` so a
   * lookup never throws in the wake/claim hot paths (FR-005).
   */
  private slotForRoleKey(tenantId: string, roleKey: string): CrewRole {
    const kind =
      this.store.getRoleDefinition(tenantId, roleKey)?.kind ?? BUILTIN_ROLE_KEYS[roleKey];
    if (kind === 'coordinator') return 'planner';
    if (kind === 'reviewer') return 'reviewer';
    return 'worker';
  }

  /**
   * The run's effective role roster (feature 010 FR-001/FR-005): the global roles
   * overlaid by the repo's `.postbox/crew.yaml`, resolved once at {@link start}
   * and carried on the run — so orchestration never re-reads the file per task and
   * the roster is stable for the run's lifetime. A run with no file (or started
   * before this field existed) falls back to the global roster, i.e. exactly
   * today's behavior.
   */
  private rolesForRun(run: CrewRun): RoleDefinition[] {
    return run.config.roles ?? this.crewRoles.list(run.tenantId);
  }

  /** The effective per-run worker cap (FR-006), baked into the config at start. */
  private maxParallelWorkers(run: CrewRun): number {
    return run.config.workerConcurrency;
  }

  /**
   * The planner's available-roles block (FR-005): the worker-/reviewer-kind role
   * keys + descriptions the planner can tag tasks with. A leading blank line lets
   * it append cleanly after the planner prompt's `{roleRoster}` placeholder.
   */
  private buildRoleRoster(run: CrewRun): string {
    // Only list CUSTOM worker/reviewer roles: with just the built-ins (the
    // default), the roster is empty and the planner's brief stays byte-equal to
    // pre-006 — the orchestration is fully dormant until a custom role is added.
    const roles = this.rolesForRun(run).filter(
      (r) => (r.kind === 'worker' || r.kind === 'reviewer') && !(r.key in BUILTIN_ROLE_KEYS),
    );
    if (roles.length === 0) return '';
    const lines = roles
      .map((r) => `- ${r.key} (${r.kind}) — tags: [${r.tags.join(', ')}] — ${r.description}`)
      .join('\n');
    return (
      `\n\nAvailable roles you can assign tasks to (set crew_submit_plan task.role; omit for ` +
      `the default worker). For each task, pick the best-fit role by your own judgment, ` +
      `reasoning over each role's tags and description against what the task needs — there is ` +
      `no automatic matching. Reviewer-kind roles review any completed task:\n${lines}`
    );
  }

  private transitionRun(
    run: CrewRun,
    state: CrewRun['state'],
    summary?: Record<string, unknown>,
  ): void {
    this.store.updateCrewRun({
      ...run,
      state,
      summary: summary ?? run.summary,
      updatedAt: this.clock.now().toISOString(),
    });
  }

  private recomputeReady(runId: string, now: string): void {
    const tasks = this.store.listTasks(runId);
    const nowReady = new Set(readyTaskIds(tasks));
    for (const task of tasks) {
      if (nowReady.has(task.id)) {
        this.store.updateTask({ ...task, state: 'ready', updatedAt: now });
      }
    }
  }

  private maybeCompleteRun(run: CrewRun): void {
    const tasks = this.store.listTasks(run.id);
    // Runnable = still startable or in flight, or finished-but-not-yet-reviewed.
    const runnable = tasks.filter(
      (t) =>
        t.state === 'ready' ||
        t.state === 'claimed' ||
        (t.state === 'completed' && !this.isShipped(t)),
    );
    if (runnable.length > 0) return;
    const summary = {
      shipped: tasks.filter((t) => t.state === 'completed').length,
      needsHuman: tasks.filter((t) => t.state === 'needs_human').length,
      failed: tasks.filter((t) => t.state === 'failed').length,
      blocked: tasks.filter((t) => t.state === 'blocked').length,
      reviews: tasks.reduce((n, t) => n + this.store.listReviewsForTask(t.id).length, 0),
    };
    // Feature 016 FR-002: if nothing is runnable but tasks are parked for a human
    // (needs_human, e.g. a worker's correct refusal), the run is NOT done — pause
    // it so an operator can re-scope/resume instead of it dying silently as
    // "0 shipped". Members are still finished to free the worker cap; a paused run
    // re-spawns its roster on resume (feature 011). Blocked-only (e.g. a review
    // MAJOR_RETHINK) still completes `done` as before — that path is unchanged.
    const needsHuman = summary.needsHuman > 0;
    const now = this.clock.now().toISOString();
    this.finishRunMembers(run, now);
    if (needsHuman) {
      this.transitionRun(run, 'paused', { ...summary, reason: 'needs_human' });
      withCrewRun(run.id).info(summary, 'crew run paused — needs a human');
      this.recordActivity(run, {
        kind: 'run_paused',
        role: 'system',
        summary: `run paused — ${summary.shipped} shipped, ${summary.needsHuman} need a human, ${summary.blocked} blocked`,
      });
      return;
    }
    this.transitionRun(run, 'done', summary);
    withCrewRun(run.id).info(summary, 'crew run complete');
    this.recordActivity(run, {
      kind: 'run_complete',
      role: 'system',
      summary: `run complete — ${summary.shipped} shipped, ${summary.needsHuman} need a human, ${summary.failed} failed`,
    });
  }

  private isShipped(task: Task): boolean {
    return this.store.listReviewsForTask(task.id).some((r) => r.decision === 'SHIP');
  }

  private activateMember(caller: Caller): void {
    const member = this.store.getCrewMember(caller.tenantId, caller.actorId);
    if (member && member.state === 'spawning') {
      this.store.updateCrewMember({
        ...member,
        state: 'active',
        lastHeartbeatAt: this.clock.now().toISOString(),
      });
    }
  }

  private async spawnMember(
    run: CrewRun,
    role: string,
    model?: string,
    roleRoster?: string,
  ): Promise<CrewMember> {
    const now = this.clock.now().toISOString();
    // Read the (seeded, editable) role definition for the run's project: its
    // prompt is the agent's brief template and its pinned model is used unless the
    // run overrode it. Project overrides win over the global role (feature 009).
    const roleDef =
      this.rolesForRun(run).find((r) => r.key === role) ?? this.crewRoles.get(run.tenantId, role);
    const memberActorId = newId();
    const actor: Actor = {
      id: memberActorId,
      tenantId: run.tenantId,
      displayName: `${role}:${run.id}`,
      kind: 'agent',
      createdAt: now,
    };
    this.store.insertActor(actor);
    const member: CrewMember = {
      id: memberActorId,
      tenantId: run.tenantId,
      crewRunId: run.id,
      role,
      bbThreadId: null,
      state: 'spawning',
      lastHeartbeatAt: null,
      currentActivity: null,
      createdAt: now,
    };
    this.store.insertCrewMember(member);
    let result: SpawnResult;
    try {
      result = await this.spawner.spawn({
        crewRunId: run.id,
        tenantId: run.tenantId,
        role,
        memberActorId,
        brief: run.brief,
        workingContext: run.workingContext,
        promptTemplate: roleDef.prompt,
        roleRoster,
        model: model ?? roleDef.model ?? undefined,
        reasoningLevel: roleDef.reasoningLevel,
        provider: roleDef.provider,
      });
    } catch (err) {
      // A failed spawn must be visible: mark the member dead and record why on the
      // run timeline, never leave it hanging in "spawning" (feature: spawn-failure
      // surfacing). The caller decides whether this is fatal (planner) or degraded.
      const detail = err instanceof Error ? err.message : String(err);
      this.store.updateCrewMember({ ...member, state: 'dead' });
      this.recordActivity(run, {
        kind: 'member_dead',
        role,
        actorId: memberActorId,
        summary: `${role} failed to spawn`,
        detail,
      });
      withCrewRun(run.id).error({ role, error: detail }, 'crew member spawn failed');
      throw err instanceof PostboxError ? err : new PostboxError('INTERNAL', detail);
    }
    const withThread: CrewMember = { ...member, bbThreadId: result.bbThreadId };
    this.store.updateCrewMember(withThread);
    this.recordActivity(run, {
      kind: 'member_joined',
      role,
      actorId: memberActorId,
      summary: `${role} joined the crew`,
    });
    return withThread;
  }
}
