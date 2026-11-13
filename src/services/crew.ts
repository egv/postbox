import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeTerritory, territoryOverlap } from '../domain/territory';
import type { Clock } from '../domain/clock';
import type { Config } from '../config/config';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import { applyReview, type ReviewDecision } from '../domain/review';
import {
  amendTaskGraph,
  isCurrentAttemptShipped,
  readyTaskIds,
  validatePlan,
  type PlanTask,
} from '../domain/taskgraph';
import type {
  CrewRunSummary,
  BlockerInput,
  ChangeRequestInput,
  AmendmentInput,
  DecisionInput,
} from '../contracts/crew';
import { withCrewRun } from '../obs/logger';
import type {
  Actor,
  Caller,
  CrewActivityEvent,
  CrewActivityKind,
  CrewChangeRecord,
  CrewMember,
  CrewRole,
  CrewRun,
  CrewRunConfig,
  Task,
} from '../domain/types';
import { BUILTIN_ROLE_KEYS } from '../domain/types';
import { monotonicFactory } from 'ulid';
import { canonicalCrewPayload, type Store } from '../store/store';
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
import { BUILTIN_ROLE_PRESETS } from './role-presets';

export interface StartCrewInput {
  brief: string;
  territory?: string[];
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
  revision: number;
  changes: CrewChangeRecord[];
  requests: CrewChangeRecord[];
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
    accepted: boolean;
    awaitingReview: boolean;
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
  tasks: Array<Task & { awaitingReview: boolean }>;
  revision: number;
  changes: CrewChangeRecord[];
  requests: CrewChangeRecord[];
  acceptedTaskIds: string[];
}): CrewRunView {
  return {
    id: detail.run.id,
    title: deriveRunTitle(detail.run.brief, detail.run.id),
    state: detail.run.state,
    createdAt: detail.run.createdAt,
    summary: detail.run.summary,
    revision: detail.revision,
    changes: detail.changes,
    requests: detail.requests,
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
      accepted: detail.acceptedTaskIds.includes(t.id),
      awaitingReview: t.awaitingReview,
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

  private readonly activityListeners = new Set<() => void>();

  onActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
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
    this.store.afterCommit(() => {
      for (const listener of this.activityListeners) {
        try {
          listener();
        } catch {
          /* observers never affect orchestration */
        }
      }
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
    const territory = this.validateTerritory(input.territory);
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
      territory,
      territoryUpdated: false,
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
    this.store.transaction(() => {
      this.store.insertCrewRun(run);
      this.recordNewOverlaps(run, []);
    });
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

  private validateTerritory(entries?: string[]): string[] {
    if (
      entries !== undefined &&
      (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string'))
    ) {
      throw new PostboxError('INVALID_BODY', 'territory must be an array of strings');
    }
    try {
      return normalizeTerritory(entries);
    } catch {
      throw new PostboxError('INVALID_BODY', 'invalid territory prefix');
    }
  }

  private projectIdentity(repoPath: string): string {
    const checkout = this.crewProjects.canonicalize(repoPath);
    try {
      const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: checkout,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return realpathSync(resolve(checkout, common));
    } catch {
      return checkout;
    }
  }

  private activeRuns(tenantId: string, repoPath: string): CrewRun[] {
    const project = this.projectIdentity(repoPath);
    return this.store
      .listCrewRuns(tenantId)
      .filter(
        (run) =>
          !['done', 'stopped', 'failed'].includes(run.state) &&
          this.projectIdentity(run.workingContext.repoPath) === project,
      );
  }

  private registryView(run: CrewRun) {
    const coordinator = this.store
      .listCrewMembers(run.id)
      .find((m) => this.slotForRoleKey(run.tenantId, m.role) === 'planner');
    return {
      id: run.id,
      title: deriveRunTitle(run.brief, run.id),
      state: run.state,
      territory: run.territory ?? [],
      coordinatorMemberId: coordinator?.id ?? null,
    };
  }

  registry(caller: Caller, repoPath: string) {
    return this.activeRuns(caller.tenantId, repoPath).map((run) => this.registryView(run));
  }

  overlaps(caller: Caller, runId: string) {
    const run = this.requireRun(caller, runId);
    if (['done', 'stopped', 'failed'].includes(run.state)) return [];
    return this.activeRuns(run.tenantId, run.workingContext.repoPath)
      .filter((peer) => peer.id !== run.id)
      .map((peer) => ({
        ...this.registryView(peer),
        overlaps: territoryOverlap(run.territory, peer.territory),
      }))
      .filter((peer) => peer.overlaps.length > 0);
  }

  private recordNewOverlaps(run: CrewRun, previous: string[]): void {
    for (const peer of this.activeRuns(run.tenantId, run.workingContext.repoPath)) {
      if (peer.id === run.id || territoryOverlap(previous, peer.territory).length) continue;
      const pairs = territoryOverlap(run.territory, peer.territory);
      if (!pairs.length) continue;
      const detail = JSON.stringify(pairs);
      this.recordActivity(run, {
        kind: 'territory_overlap',
        role: 'system',
        summary: `overlaps crew ${peer.id}`,
        detail,
      });
      this.recordActivity(peer, {
        kind: 'territory_overlap',
        role: 'system',
        summary: `overlaps crew ${run.id}`,
        detail,
      });
    }
  }

  setTerritory(caller: Caller, runId: string, entries: string[]): string[] {
    const territory = this.validateTerritory(entries);
    return this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      this.requireMemberRole(caller, run, 'planner');
      if (['planning', 'done', 'stopped', 'failed'].includes(run.state) || run.territoryUpdated) {
        throw new PostboxError('CONFLICT', 'territory update unavailable');
      }
      const previous = run.territory ?? [];
      run.territory = territory;
      run.territoryUpdated = true;
      this.store.updateCrewRun(run);
      this.recordNewOverlaps(run, previous);
      return territory;
    });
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
   * Fill ready work with available role-matching workers. Busy members already
   * occupy a task; active/spawning members without a current claim provide ready
   * capacity. Each new slot is reserved atomically with fresh demand and cap
   * checks before the external spawn, so concurrent heals observe it immediately.
   * Failed spawns consume this pass's bounded attempt budget. Idle members are
   * never proactively retired or killed to free a role-specific slot.
   */
  private async scaleWorkers(run: CrewRun): Promise<void> {
    const readyByRole = new Map<string, number>();
    for (const task of this.store.listTasks(run.id)) {
      if (task.state !== 'ready') continue;
      const roleKey = task.role ?? 'worker';
      readyByRole.set(roleKey, (readyByRole.get(roleKey) ?? 0) + 1);
    }
    for (const [roleKey, initialReady] of readyByRole) {
      const attempts = Math.min(initialReady, this.maxParallelWorkers(run));
      for (let attempt = 0; attempt < attempts; attempt++) {
        let admission: { run: CrewRun; member: CrewMember; definition: RoleDefinition } | undefined;
        try {
          admission = this.store.transaction(() => {
            const current = this.store.getCrewRun(run.tenantId, run.id);
            if (!current || current.state !== 'executing') return;
            const tasks = this.store.listTasks(current.id);
            const members = this.store.listCrewMembers(current.id);
            const inFlight = tasks.filter(
              (t) => t.state === 'claimed' || t.state === 'in_progress',
            );
            const busy = new Set(inFlight.map((t) => t.claimedBy));
            const live = members.filter((m) => m.state === 'active' || m.state === 'spawning');
            const ready = tasks.filter(
              (t) => t.state === 'ready' && (t.role ?? 'worker') === roleKey,
            ).length;
            const available = live.filter((m) => m.role === roleKey && !busy.has(m.id)).length;
            if (ready <= available) return;
            const definitions = this.rolesForRun(current);
            const workerCount = live.filter((m) => {
              const kind =
                definitions.find((r) => r.key === m.role)?.kind ?? BUILTIN_ROLE_KEYS[m.role];
              return kind !== 'coordinator' && kind !== 'reviewer';
            }).length;
            const cap = this.maxParallelWorkers(current);
            if (
              workerCount >= cap ||
              inFlight.length >= cap ||
              this.store.countLiveCrewWorkers(current.tenantId) >= this.config.maxWorkers
            )
              return;
            const definition =
              definitions.find((r) => r.key === roleKey) ??
              this.crewRoles.get(current.tenantId, roleKey);
            if (
              definition.key !== roleKey ||
              definition.kind !== 'worker' ||
              typeof definition.prompt !== 'string' ||
              this.slotForRoleKey(current.tenantId, roleKey) !== 'worker'
            )
              throw new PostboxError('INVALID_BODY', 'ready task has no usable worker role');
            const prompt = definition.prompt.trim()
              ? definition.prompt
              : BUILTIN_ROLE_PRESETS.find((r) => r.key === 'worker')?.prompt;
            if (!prompt?.trim())
              throw new PostboxError('INVALID_BODY', 'worker fallback prompt is unavailable');
            // Capture the definition BEFORE reserving; worker spawn never repeats
            // a fallible role lookup after actor/member creation.
            const captured = structuredClone({ ...definition, prompt });
            return {
              run: current,
              member: this.reserveMember(current, roleKey),
              definition: captured,
            };
          });
        } catch (err) {
          withCrewRun(run.id).warn({ role: roleKey, err }, 'worker admission unavailable');
          break;
        }
        if (!admission) break;
        const model = roleKey === 'worker' ? admission.run.config.models.worker : undefined;
        await this.spawnMember(
          admission.run,
          roleKey,
          model,
          undefined,
          admission.member,
          admission.definition,
        ).catch(() => undefined);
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

  private validateBlocker(blocker: BlockerInput): void {
    if (
      !['technical_dependency', 'owner_decision', 'execution_failure'].includes(blocker.kind) ||
      !blocker.reason.trim() ||
      blocker.references.some((x) => !x.trim()) ||
      blocker.evidence.some((x) => !x.trim()) ||
      (blocker.suggestedPrerequisite !== undefined && !blocker.suggestedPrerequisite.trim())
    )
      throw new PostboxError('INVALID_BODY', 'invalid blocker');
  }

  private changeRecords(runId: string): CrewChangeRecord[] {
    const tenant = this.store.listTasks(runId)[0]?.tenantId;
    return tenant ? this.store.listCrewRecords(tenant, runId) : [];
  }
  private changeRequests(runId: string): CrewChangeRecord[] {
    const records = this.changeRecords(runId);
    return records
      .filter((r) => r.kind === 'request')
      .map((request) => {
        const decision = records
          .filter((r) => r.kind === 'decision' && r.payload.requestId === request.key)
          .at(-1);
        const applied = records.some(
          (r) => r.kind === 'amendment' && r.payload.requestId === request.key,
        );
        const status = applied
          ? 'applied'
          : decision
            ? decision.payload.decision === 'authorize'
              ? 'pending'
              : 'declined'
            : request.result.status;
        return {
          ...request,
          result: {
            ...request.result,
            status,
            ...(decision ? { decision: decision.payload } : {}),
          },
        };
      });
  }
  private pendingRequests(runId: string): CrewChangeRecord[] {
    return this.changeRequests(runId).filter(
      (r) => r.result.status === 'pending' || r.result.status === 'needs_decision',
    );
  }
  private pendingAffected(runId: string, exceptRequestId?: string): Set<string> {
    const ids = new Set<string>();
    for (const request of this.pendingRequests(runId)) {
      if (request.key === exceptRequestId) continue;
      const decision = request.result.decision as { affectedTaskIds?: string[] } | undefined;
      for (const id of decision?.affectedTaskIds ?? (request.payload.affectedTaskIds as string[]))
        ids.add(id);
    }
    return ids;
  }
  private requireLivePlanner(caller: Caller, run: CrewRun): CrewMember {
    const planner = this.requireMemberRole(caller, run, 'planner');
    if (planner.state !== 'active' && planner.state !== 'spawning')
      throw new PostboxError('FORBIDDEN', 'retired planner');
    return planner;
  }
  private requireOperator(caller: Caller): void {
    if (this.store.getCrewMember(caller.tenantId, caller.actorId))
      throw new PostboxError('FORBIDDEN', 'crew members cannot act as operator');
  }
  private ensureMutableRun(run: CrewRun): void {
    if (run.state !== 'executing' && run.state !== 'paused' && run.state !== 'reviewing')
      throw new PostboxError('CONFLICT', 'run is not accepting changes');
  }
  private validateAffected(run: CrewRun, ids: string[]): void {
    if (!ids.length || new Set(ids).size !== ids.length)
      throw new PostboxError('INVALID_BODY', 'affected tasks must be unique and nonempty');
    for (const id of ids) {
      const task = this.store.getTask(run.tenantId, id);
      if (!task || task.crewRunId !== run.id)
        throw new PostboxError('NOT_FOUND', 'unknown affected task');
      if (task.state === 'completed' || task.state === 'claimed' || task.state === 'in_progress')
        throw new PostboxError('CONFLICT', 'claimed or completed task cannot be changed');
    }
  }
  private matchingRecord(
    run: CrewRun,
    kind: CrewChangeRecord['kind'],
    key: string,
    payload: Record<string, unknown>,
  ): CrewChangeRecord | undefined {
    const previous = this.store.getCrewRecord(run.tenantId, run.id, kind, key);
    if (previous && canonicalCrewPayload(previous.payload) !== canonicalCrewPayload(payload))
      throw new PostboxError('CONFLICT', 'idempotency conflict');
    return previous;
  }
  private async ensurePlanner(runId: string, tenantId: string): Promise<void> {
    const reserved = this.store.withCrewTransaction(tenantId, runId, null, () => {
      const run = this.store.getCrewRun(tenantId, runId);
      if (!run || !['executing', 'paused', 'reviewing'].includes(run.state)) return null;
      const live = this.store
        .listCrewMembers(runId)
        .some((m) => m.role === 'planner' && (m.state === 'active' || m.state === 'spawning'));
      return live ? null : { run, member: this.reserveMember(run, 'planner') };
    });
    if (reserved)
      await this.spawnMember(
        reserved.run,
        'planner',
        reserved.run.config.models.planner,
        this.buildRoleRoster(reserved.run),
        reserved.member,
      ).catch(() => undefined);
    const latest = this.store.getCrewRun(tenantId, runId);
    if (latest && ['executing', 'paused', 'reviewing'].includes(latest.state))
      this.wakeRole(
        latest,
        'planner',
        'A dependency change request is pending. Call crew_status, inspect the request and evidence, then use crew_amend_graph with its id and current revision within its authorized affected tasks.',
      );
  }

  async requestChange(
    caller: Caller,
    runId: string,
    input: ChangeRequestInput,
  ): Promise<Record<string, unknown>> {
    const result = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      const member = this.store.getCrewMember(caller.tenantId, caller.actorId);
      if (member) this.requireLivePlanner(caller, run);
      else this.requireOperator(caller);
      const payload = {
        ...input,
        requester: caller.actorId,
        source: member ? 'planner' : 'operator',
      };
      const previous = this.matchingRecord(run, 'request', input.key, payload);
      if (previous) return previous.result;
      this.ensureMutableRun(run);
      this.validateAffected(run, input.affectedTaskIds);
      if (
        !input.key.trim() ||
        !input.reason.trim() ||
        !input.scopeRationale.trim() ||
        input.references.some((x) => !x.trim()) ||
        input.evidence.some((x) => !x.trim()) ||
        (input.assessment && !input.assessment.rationale.trim())
      )
        throw new PostboxError('INVALID_BODY', 'invalid request');
      const sourceBlocker = input.blockerId
        ? this.store.getCrewRecord(run.tenantId, run.id, 'blocker', input.blockerId)
        : undefined;
      if (
        input.blockerId &&
        (!sourceBlocker || !input.affectedTaskIds.includes(sourceBlocker.payload.taskId as string))
      )
        throw new PostboxError('NOT_FOUND', 'unknown blocker for affected tasks');
      const status =
        input.requiresDecision ||
        (sourceBlocker && sourceBlocker.payload.kind !== 'technical_dependency') ||
        (member && (!input.assessment || !input.assessment.inScope))
          ? 'needs_decision'
          : 'pending';
      for (const id of input.affectedTaskIds) {
        const task = this.store.getTask(run.tenantId, id)!;
        if (task.state === 'ready')
          this.store.updateTask({
            ...task,
            state: 'blocked',
            updatedAt: this.clock.now().toISOString(),
          });
      }
      this.maybeCompleteRun(run, status);
      const result = {
        id: input.key,
        status,
        revision: this.store.getCrewRevision(run.tenantId, run.id) + 1,
      };
      this.store.putCrewRecord({
        tenantId: run.tenantId,
        crewRunId: run.id,
        kind: 'request',
        key: input.key,
        payload,
        result,
      });
      this.recordActivity(run, {
        kind: 'guidance',
        role: member ? 'planner' : 'operator',
        actorId: caller.actorId,
        summary: `requested graph change: ${status}`,
        detail: JSON.stringify(payload),
      });
      return result;
    });
    if (result.status === 'pending') await this.ensurePlanner(runId, caller.tenantId);
    return result;
  }

  async decideChange(
    caller: Caller,
    runId: string,
    requestId: string,
    input: DecisionInput,
  ): Promise<Record<string, unknown>> {
    const result = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      this.requireOperator(caller);
      const payload = { ...input, requestId, actorId: caller.actorId };
      const previous = this.matchingRecord(run, 'decision', input.key, payload);
      if (previous) return previous.result;
      this.ensureMutableRun(run);
      if (this.store.getCrewRevision(run.tenantId, run.id) !== input.expectedRevision)
        throw new PostboxError('CONFLICT', 'stale crew revision');
      const request = this.changeRequests(run.id).find((r) => r.key === requestId);
      if (!request) throw new PostboxError('NOT_FOUND', 'unknown request');
      if (request.result.status !== 'needs_decision')
        throw new PostboxError('CONFLICT', 'request is not awaiting decision');
      if (!input.key.trim() || !input.guidance.trim())
        throw new PostboxError('INVALID_BODY', 'invalid decision');
      this.validateAffected(run, input.affectedTaskIds);
      if (input.decision === 'decline') {
        for (const id of request.payload.affectedTaskIds as string[]) {
          const task = this.store.getTask(run.tenantId, id);
          if (task?.state === 'blocked')
            this.store.updateTask({
              ...task,
              state: 'needs_human',
              updatedAt: this.clock.now().toISOString(),
            });
        }
      }
      if (input.decision === 'authorize') {
        const previousIds = request.payload.affectedTaskIds as string[];
        const otherPending = new Set(
          this.pendingRequests(run.id)
            .filter((r) => r.key !== requestId)
            .flatMap((r) => r.payload.affectedTaskIds as string[]),
        );
        const allTasks = this.store.listTasks(run.id);
        const reviews = new Map(
          allTasks.map((task) => [task.id, this.store.listReviewsForTask(task.id)]),
        );
        const ready = new Set(readyTaskIds(allTasks, reviews));
        const now = this.clock.now().toISOString();
        for (const id of input.affectedTaskIds) {
          const task = this.store.getTask(run.tenantId, id)!;
          if (task.state === 'claimed' || task.state === 'in_progress')
            throw new PostboxError('CONFLICT', 'task is already claimed');
          if (task.state === 'ready')
            this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
        }
        for (const id of previousIds) {
          const task = this.store.getTask(run.tenantId, id);
          if (task && !input.affectedTaskIds.includes(id) && !otherPending.has(id) && ready.has(id))
            this.store.updateTask({ ...task, state: 'ready', updatedAt: now });
        }
      }
      const result = {
        id: input.key,
        requestId,
        status: input.decision === 'authorize' ? 'pending' : 'declined',
        revision: this.store.getCrewRevision(run.tenantId, run.id) + 1,
      };
      this.store.putCrewRecord({
        tenantId: run.tenantId,
        crewRunId: run.id,
        kind: 'decision',
        key: input.key,
        payload,
        result,
      });
      this.recordActivity(run, {
        kind: 'guidance',
        role: 'operator',
        actorId: caller.actorId,
        summary: `decision ${input.decision} on graph request`,
        detail: JSON.stringify(payload),
      });
      return result;
    });
    if (result.status === 'pending') await this.ensurePlanner(runId, caller.tenantId);
    return result;
  }

  async amendGraph(
    caller: Caller,
    runId: string,
    input: AmendmentInput,
  ): Promise<Record<string, unknown>> {
    const result = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      this.requireLivePlanner(caller, run);
      const payload = { ...input, planner: caller.actorId, applier: caller.actorId };
      const previous = this.matchingRecord(run, 'amendment', input.key, payload);
      if (previous) return previous.result;
      this.ensureMutableRun(run);
      if (this.store.getCrewRevision(run.tenantId, run.id) !== input.expectedRevision)
        throw new PostboxError('CONFLICT', 'stale crew revision');
      if (
        !input.key.trim() ||
        !input.assessment.rationale.trim() ||
        !input.assessment.inScope ||
        (!input.tasks.length && !input.edges.length)
      )
        throw new PostboxError('INVALID_BODY', 'invalid amendment');
      const request = this.changeRequests(run.id).find((r) => r.key === input.requestId);
      if (!request) throw new PostboxError('NOT_FOUND', 'unknown request');
      if (request.result.status !== 'pending')
        throw new PostboxError('FORBIDDEN', 'request needs a decision');
      const decision = request.result.decision as { affectedTaskIds?: string[] } | undefined;
      const affected = decision?.affectedTaskIds ?? (request.payload.affectedTaskIds as string[]);
      this.validateAffected(run, affected);
      const unresolved = this.pendingRequests(run.id).some(
        (other) =>
          other.key !== request.key &&
          other.result.status === 'needs_decision' &&
          (other.payload.affectedTaskIds as string[]).some((id) => affected.includes(id)),
      );
      if (unresolved)
        throw new PostboxError('FORBIDDEN', 'affected task has an unresolved decision');
      if (affected.some((id) => !input.edges.some((edge) => edge.taskId === id)))
        throw new PostboxError('INVALID_PLAN', 'every affected task requires a prerequisite edge');
      const roles = this.rolesForRun(run);
      for (const task of input.tasks) {
        if (task.role && !roles.some((role) => role.key === task.role && role.kind === 'worker'))
          throw new PostboxError('INVALID_PLAN', 'unknown or non-worker task role');
      }
      const existing = this.store.listTasks(run.id);
      const graph = amendTaskGraph({
        runId,
        existing,
        affectedTaskIds: affected,
        tasks: input.tasks.map((t) => ({ ...t, dependsOn: t.dependsOn ?? [] })),
        edges: input.edges,
      });
      const now = this.clock.now().toISOString();
      for (const definition of input.tasks) {
        this.store.insertTask({
          id: definition.id,
          tenantId: run.tenantId,
          crewRunId: run.id,
          description: definition.description,
          dependsOn: graph.find((t) => t.id === definition.id)!.dependsOn,
          ...(definition.role ? { role: definition.role } : {}),
          state: 'blocked',
          claimedBy: null,
          attempt: 0,
          createdAt: now,
          updatedAt: now,
        });
      }
      const blockerId = request.payload.blockerId;
      const blocker =
        typeof blockerId === 'string'
          ? this.store.getCrewRecord(run.tenantId, run.id, 'blocker', blockerId)
          : undefined;
      // A decline can park a task that has never consumed its current attempt.
      // Older parked tasks without this evidence are treated as used for compatibility.
      const declined = this.changeRequests(run.id).filter(
        (item) => item.result.status === 'declined',
      );
      const activity = this.store.listCrewActivity(run.id);
      for (const id of affected) {
        const task = this.store.getTask(run.tenantId, id)!;
        const lastWork = activity
          .filter(
            (event) =>
              event.taskId === id && ['task_claimed', 'task_failed', 'review'].includes(event.kind),
          )
          .at(-1);
        const declinedTask = declined.some((item) =>
          (item.payload.affectedTaskIds as string[]).includes(id),
        );
        const knownUnworked =
          declinedTask &&
          (!lastWork ||
            (lastWork.kind === 'review' &&
              !this.store
                .listReviewsForTask(id)
                .some((review) => review.attempt === task.attempt)));
        if (task.state === 'claimed' || task.state === 'in_progress' || task.state === 'completed')
          throw new PostboxError('CONFLICT', 'task is not eligible');
        this.store.updateTask({
          ...task,
          dependsOn: graph.find((t) => t.id === id)!.dependsOn,
          state: 'blocked',
          claimedBy: null,
          attempt:
            (task.state === 'needs_human' && !knownUnworked) ||
            (blocker?.payload.taskId === task.id && blocker.payload.attempt === task.attempt)
              ? task.attempt + 1
              : task.attempt,
          updatedAt: now,
        });
      }
      this.recomputeReady(run.id, now, input.requestId);
      const result = {
        id: input.key,
        requestId: input.requestId,
        revision: this.store.getCrewRevision(run.tenantId, run.id) + 1,
      };
      this.store.putCrewRecord({
        tenantId: run.tenantId,
        crewRunId: run.id,
        kind: 'amendment',
        key: input.key,
        payload,
        result,
      });
      this.recordActivity(run, {
        kind: 'guidance',
        role: 'planner',
        actorId: caller.actorId,
        summary: 'amended task dependencies',
        detail: JSON.stringify(payload),
      });
      return result;
    });
    const run = this.requireRun(caller, runId);
    if (run.state === 'executing') {
      await this.healRoster(run);
      this.wakeRole(run, 'worker', 'New prerequisite work is ready. Call crew_claim_task.');
    }
    return result;
  }

  claimTask(caller: Caller, runId: string): Task | null {
    const claimed = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      const member = this.requireMemberRole(caller, run, 'worker');
      if (member.state === 'dead' || member.state === 'finished')
        throw new PostboxError('FORBIDDEN', 'retired member');
      if (run.state !== 'executing') return null;
      this.activateMember(caller);
      if (
        this.store.listTasks(run.id).filter((t) => t.state === 'claimed').length >=
        run.config.workerConcurrency
      )
        return null;
      const task = this.store.claimOneReadyTask(
        run.id,
        caller.actorId,
        member.role,
        this.clock.now().toISOString(),
      );
      if (task)
        this.recordActivity(run, {
          kind: 'task_claimed',
          role: 'worker',
          actorId: caller.actorId,
          taskId: task.id,
          summary: `claimed task ${this.shortTask(task.id)}`,
          detail: task.description,
        });
      if (!task) return null;
      const context = this.changeRequests(run.id)
        .filter((request) => {
          const decision = request.result.decision as { affectedTaskIds?: string[] } | undefined;
          return (
            request.result.status === 'applied' &&
            (decision?.affectedTaskIds ?? (request.payload.affectedTaskIds as string[])).includes(
              task.id,
            )
          );
        })
        .map((request) => ({
          reason: request.payload.reason,
          references: request.payload.references,
          evidence: request.payload.evidence,
          decision: request.result.decision,
        }));
      const feedback = this.store
        .listReviewsForTask(task.id)
        .filter((review) => review.attempt < task.attempt && review.decision !== 'SHIP')
        .sort((a, b) => b.attempt - a.attempt)[0]?.feedback;
      const guidance = this.store
        .listCrewActivity(run.id)
        .filter((event) => event.kind === 'guidance' && event.taskId === task.id)
        .map((event) => event.detail)
        .filter(Boolean);
      const suffix = [
        feedback ? `Review feedback: ${feedback}` : '',
        ...guidance,
        context.length ? `Dependency context: ${JSON.stringify(context)}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      return suffix ? { ...task, description: `${task.description}\n\n${suffix}` } : task;
    });
    this.touch(caller);
    return claimed;
  }

  async reportOutcome(
    caller: Caller,
    runId: string,
    taskId: string,
    outcome: 'completed' | 'failed',
    blocker?: BlockerInput,
    note?: string,
    expectedAttempt?: number,
  ): Promise<void> {
    const run = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const current = this.requireRun(caller, runId);
      const member = this.requireMemberRole(caller, current, 'worker');
      if (member.state === 'dead' || member.state === 'finished')
        throw new PostboxError('FORBIDDEN', 'retired member');
      const task = this.store.getTask(current.tenantId, taskId);
      if (!task || task.crewRunId !== runId) throw new PostboxError('NOT_FOUND', 'unknown task');
      this.checkAttempt(task, expectedAttempt);
      if (task.claimedBy !== caller.actorId || task.state !== 'claimed')
        throw new PostboxError('FORBIDDEN', 'task not claimed by caller');
      if (blocker && outcome !== 'failed')
        throw new PostboxError('INVALID_BODY', 'blocker requires failed outcome');
      if (blocker) this.validateBlocker(blocker);
      const now = this.clock.now().toISOString();
      const technical = blocker?.kind === 'technical_dependency';
      this.store.updateTask({
        ...task,
        state: outcome === 'completed' ? 'completed' : technical ? 'blocked' : 'needs_human',
        claimedBy: outcome === 'completed' ? task.claimedBy : null,
        updatedAt: now,
      });
      this.store.releaseHeldReservationsByHolder(caller.actorId, now);
      if (blocker) {
        const key = newId();
        const payload = { taskId, attempt: task.attempt, reporter: caller.actorId, ...blocker };
        this.store.putCrewRecord({
          tenantId: current.tenantId,
          crewRunId: runId,
          kind: 'blocker',
          key,
          payload,
          result: { id: key },
        });
        const status = technical ? 'pending' : 'needs_decision';
        this.store.putCrewRecord({
          tenantId: current.tenantId,
          crewRunId: runId,
          kind: 'request',
          key,
          payload: {
            key,
            affectedTaskIds: [taskId],
            scopeRationale: blocker.reason,
            reason: blocker.reason,
            references: blocker.references,
            evidence: blocker.evidence,
            blockerId: key,
            requiresDecision: !technical,
            requester: caller.actorId,
            source: 'worker',
            status,
          },
          result: { id: key, status },
        });
      }
      this.recordActivity(current, {
        kind: outcome === 'completed' ? 'task_completed' : 'task_failed',
        role: 'worker',
        actorId: caller.actorId,
        taskId,
        summary:
          outcome === 'completed'
            ? `finished task ${this.shortTask(taskId)} — awaiting review`
            : technical
              ? `task ${this.shortTask(taskId)} waiting for dependency planning`
              : `task ${this.shortTask(taskId)} needs attention`,
        detail: blocker ? JSON.stringify(blocker) : (note ?? null),
      });
      this.maybeCompleteRun(current);
      return current;
    });
    this.touch(caller);
    if (blocker?.kind === 'technical_dependency') await this.ensurePlanner(run.id, run.tenantId);
    if (outcome === 'completed') {
      const current = this.requireRun(caller, runId);
      if (current.state === 'executing') {
        await this.healRoster(current);
        this.wakeRole(
          current,
          'reviewer',
          'A task is completed and awaiting your review. Call crew_status, inspect the change, then crew_submit_review.',
        );
      }
    }
  }

  async submitReview(
    caller: Caller,
    runId: string,
    taskId: string,
    decision: ReviewDecision,
    feedback: string,
    expectedAttempt?: number,
  ): Promise<Task> {
    const updated = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      const task = this.store.getTask(run.tenantId, taskId);
      if (!task || task.crewRunId !== run.id)
        throw new PostboxError('NOT_FOUND', `unknown task: ${taskId}`);
      this.checkAttempt(task, expectedAttempt);
      if (task.state !== 'completed')
        throw new PostboxError('CONFLICT', `task ${taskId} is not awaiting review`);
      const member = this.requireMemberRole(caller, run, 'reviewer');
      if (
        member.state === 'dead' ||
        member.state === 'finished' ||
        task.claimedBy === caller.actorId
      )
        throw new PostboxError('FORBIDDEN', 'reviewer is not independent and live');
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
      const result: Task = {
        ...task,
        state: outcome.state,
        attempt: outcome.attempt,
        updatedAt: now,
      };
      this.store.updateTask(result);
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
      if (decision === 'SHIP' && run.config.mode === 'autonomous') this.recomputeReady(run.id, now);
      this.maybeCompleteRun(run);
      return result;
    });
    this.touch(caller);
    const current = this.requireRun(caller, runId);
    if (
      current.state === 'executing' &&
      this.store.listTasks(runId).some((t) => t.state === 'ready')
    ) {
      await this.healRoster(current);
      this.wakeRole(current, 'worker', 'A task is ready to claim. Call crew_claim_task.');
    }
    return this.store.getTask(caller.tenantId, taskId) ?? updated;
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
    this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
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

  async retryTask(
    caller: Caller,
    runId: string,
    taskId: string,
    guidance: string,
    description?: string,
    command?: { key?: string; expectedRevision?: number },
  ): Promise<Task> {
    if (
      typeof guidance !== 'string' ||
      !guidance.trim() ||
      (description !== undefined && (typeof description !== 'string' || !description.trim()))
    ) {
      throw new PostboxError('INVALID_BODY', 'guidance and any description must be nonempty');
    }
    const hasKey = command?.key !== undefined;
    const hasRevision = command?.expectedRevision !== undefined;
    if (
      hasKey !== hasRevision ||
      (hasKey &&
        (typeof command?.key !== 'string' ||
          !command.key.trim() ||
          !Number.isSafeInteger(command.expectedRevision) ||
          command.expectedRevision! < 0))
    )
      throw new PostboxError('INVALID_BODY', 'key and expectedRevision must be supplied together');
    const payload = {
      taskId,
      guidance,
      description: description ?? null,
      expectedRevision: command?.expectedRevision ?? null,
    };
    const updated = this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      this.requireOperator(caller);
      if (hasKey) {
        const previous = this.matchingRecord(run, 'retry', command!.key!, payload);
        if (previous) return previous.result.task as unknown as Task;
        if (this.store.getCrewRevision(run.tenantId, run.id) !== command!.expectedRevision)
          throw new PostboxError('CONFLICT', 'stale crew revision');
      }
      if (this.pendingAffected(run.id).has(taskId))
        throw new PostboxError(
          'CONFLICT',
          'resolve the structured coordination request before retrying',
        );
      const task = this.store.getTask(run.tenantId, taskId);
      if (!task || task.crewRunId !== run.id)
        throw new PostboxError('NOT_FOUND', `unknown task: ${taskId}`);
      if ((run.state !== 'paused' && run.state !== 'executing') || task.state !== 'needs_human') {
        throw new PostboxError('CONFLICT', 'task cannot be retried in its current state');
      }
      const tasks = this.store.listTasks(run.id);
      const ready = task.dependsOn.every((id) => {
        const dependency = tasks.find((item) => item.id === id);
        return dependency?.state === 'completed' && this.isShipped(dependency);
      });
      const result: Task = {
        ...task,
        description: description?.trim() ?? task.description,
        state: ready ? 'ready' : 'blocked',
        claimedBy: null,
        attempt: task.attempt + 1,
        updatedAt: this.clock.now().toISOString(),
      };
      this.store.updateTask(result);
      this.recordActivity(run, {
        kind: 'guidance',
        role: 'operator',
        actorId: caller.actorId,
        taskId,
        summary: `retried task ${this.shortTask(taskId)}`,
        detail: `Guidance: ${guidance.trim()}${description === undefined ? '' : `\nRevised description: ${description.trim()}`}`,
      });
      if (run.summary) {
        const current = this.store.listTasks(run.id);
        const needsHuman = current.filter((t) => t.state === 'needs_human').length;
        const summary = { ...run.summary };
        if (needsHuman === 0 && summary.reason === 'needs_human') delete summary.reason;
        this.store.updateCrewRun({
          ...run,
          summary: {
            ...summary,
            needsHuman,
            blocked: current.filter((t) => t.state === 'blocked').length,
          },
          updatedAt: result.updatedAt,
        });
      }
      if (hasKey)
        this.store.putCrewRecord({
          tenantId: run.tenantId,
          crewRunId: run.id,
          kind: 'retry',
          key: command!.key!,
          payload,
          result: { task: result },
        });
      return result;
    });
    const run = this.requireRun(caller, runId);
    if (run.state === 'executing' && updated.state === 'ready') {
      await this.healRoster(run);
      this.wakeRole(run, 'worker', 'A task is ready to claim. Call crew_claim_task.');
    }
    return updated;
  }

  steer(caller: Caller, runId: string, guidance: string): void {
    const run = this.requireRun(caller, runId);
    this.recordActivity(run, {
      kind: 'guidance',
      role: 'operator',
      actorId: caller.actorId,
      summary: 'sent guidance to the crew',
      detail: guidance,
    });
    this.store.afterCommit(() =>
      withCrewRun(run.id).info({ guidance }, 'operator guidance injected'),
    );
  }

  getRunDetail(
    caller: Caller,
    runId: string,
  ): {
    run: CrewRun;
    members: CrewMember[];
    tasks: Array<Task & { awaitingReview: boolean }>;
    revision: number;
    changes: CrewChangeRecord[];
    requests: CrewChangeRecord[];
    acceptedTaskIds: string[];
  } {
    return this.store.withCrewTransaction(caller.tenantId, runId, null, () => {
      const run = this.requireRun(caller, runId);
      const tasks = this.store.listTasks(run.id);
      return {
        run,
        members: this.store.listCrewMembers(run.id),
        tasks: tasks.map((task) => ({ ...task, awaitingReview: this.awaitingReview(task) })),
        revision: this.store.getCrewRevision(run.tenantId, run.id),
        changes: this.store.listCrewRecords(run.tenantId, run.id),
        requests: this.changeRequests(run.id),
        acceptedTaskIds: tasks.filter((task) => this.isShipped(task)).map((task) => task.id),
      };
    });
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
          shipped: tasks.filter((t) => this.isShipped(t)).length,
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
    } else if (
      deadMembers.some((id) => this.store.getCrewMember(run.tenantId, id)?.role === 'planner') &&
      ['executing', 'reviewing', 'paused'].includes(run.state) &&
      this.pendingRequests(run.id).some((r) => r.result.status === 'pending')
    ) {
      void this.ensurePlanner(run.id, run.tenantId).catch((err: unknown) =>
        withCrewRun(run.id).warn({ err }, 'planner heal after spawn timeout failed'),
      );
    }
    return { deadMembers };
  }

  /** Reaper hook: a dead actor's claimed task is re-queued so work is never stuck. */
  handleActorDead(actorId: string, tenantId: string): void {
    const member = this.store.getCrewMember(tenantId, actorId);
    if (!member || member.state === 'dead' || member.state === 'finished') return;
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
    if (
      run &&
      member.role === 'planner' &&
      ['executing', 'reviewing', 'paused'].includes(run.state) &&
      this.pendingRequests(run.id).some((r) => r.result.status === 'pending')
    ) {
      void this.ensurePlanner(run.id, run.tenantId).catch((err: unknown) =>
        withCrewRun(run.id).warn({ err }, 'planner heal after member death failed'),
      );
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

  private recomputeReady(runId: string, now: string, exceptRequestId?: string): void {
    const tasks = this.store.listTasks(runId);
    const reviews = new Map(tasks.map((task) => [task.id, this.store.listReviewsForTask(task.id)]));
    const pending = this.pendingAffected(runId, exceptRequestId);
    const nowReady = new Set(readyTaskIds(tasks, reviews).filter((id) => !pending.has(id)));
    for (const task of tasks) {
      if (nowReady.has(task.id)) {
        this.store.updateTask({ ...task, state: 'ready', updatedAt: now });
      }
    }
  }

  private maybeCompleteRun(run: CrewRun, prospective?: 'pending' | 'needs_decision'): void {
    if (run.state !== 'executing' && run.state !== 'reviewing') return;
    const pending = this.pendingRequests(run.id);
    const tasks = this.store.listTasks(run.id);
    // Runnable = still startable or in flight, or finished-but-not-yet-reviewed.
    const runnable = tasks.filter(
      (t) =>
        t.state === 'ready' ||
        t.state === 'claimed' ||
        (t.state === 'completed' && !this.isShipped(t)),
    );
    if (
      runnable.length > 0 ||
      prospective === 'pending' ||
      pending.some((r) => r.result.status === 'pending')
    )
      return;
    const summary = {
      shipped: tasks.filter((t) => this.isShipped(t)).length,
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
    const needsHuman =
      summary.needsHuman > 0 ||
      prospective === 'needs_decision' ||
      pending.some((r) => r.result.status === 'needs_decision');
    const now = this.clock.now().toISOString();
    this.finishRunMembers(run, now);
    if (needsHuman) {
      this.transitionRun(run, 'paused', {
        ...summary,
        reason:
          pending.length || prospective === 'needs_decision' ? 'needs_decision' : 'needs_human',
      });
      withCrewRun(run.id).info(summary, 'crew run paused — needs a human');
      this.recordActivity(run, {
        kind: 'run_paused',
        role: 'system',
        summary: `run paused — ${summary.shipped} shipped, ${summary.needsHuman} need a human, ${summary.blocked} blocked`,
      });
      return;
    }
    this.transitionRun(run, 'done', summary);
    this.store.afterCommit(() => withCrewRun(run.id).info(summary, 'crew run complete'));
    this.recordActivity(run, {
      kind: 'run_complete',
      role: 'system',
      summary: `run complete — ${summary.shipped} shipped, ${summary.needsHuman} need a human, ${summary.failed} failed`,
    });
  }

  private checkAttempt(task: Task, expectedAttempt?: number): void {
    if (expectedAttempt === undefined) return;
    if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 0)
      throw new PostboxError('INVALID_BODY', 'expectedAttempt must be a nonnegative integer');
    if (expectedAttempt !== task.attempt) throw new PostboxError('CONFLICT', 'stale task attempt');
  }

  private awaitingReview(task: Task): boolean {
    return (
      task.state === 'completed' &&
      !this.store.listReviewsForTask(task.id).some((review) => review.attempt === task.attempt)
    );
  }

  private isShipped(task: Task): boolean {
    return isCurrentAttemptShipped(task, this.store.listReviewsForTask(task.id));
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

  private reserveMember(run: CrewRun, role: string): CrewMember {
    const now = this.clock.now().toISOString();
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
    return member;
  }

  private async spawnMember(
    run: CrewRun,
    role: string,
    model?: string,
    roleRoster?: string,
    reserved?: CrewMember,
    definition?: RoleDefinition,
  ): Promise<CrewMember> {
    const roleDef =
      definition ??
      this.rolesForRun(run).find((r) => r.key === role) ??
      this.crewRoles.get(run.tenantId, role);
    const member = reserved ?? this.reserveMember(run, role);
    const memberActorId = member.id;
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
      const detail = err instanceof Error ? err.message : String(err);
      this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
        const current = this.store.getCrewMember(run.tenantId, memberActorId);
        const currentRun = this.store.getCrewRun(run.tenantId, run.id);
        if (
          !current ||
          !currentRun ||
          current.state === 'finished' ||
          current.state === 'dead' ||
          ['done', 'stopped', 'failed'].includes(currentRun.state)
        )
          return;
        this.store.updateCrewMember({ ...current, state: 'dead' });
        this.recordActivity(currentRun, {
          kind: 'member_dead',
          role,
          actorId: memberActorId,
          summary: `${role} failed to spawn`,
          detail,
        });
      });
      withCrewRun(run.id).error({ role, error: detail }, 'crew member spawn failed');
      throw err instanceof PostboxError ? err : new PostboxError('INTERNAL', detail);
    }
    return this.store.withCrewTransaction(run.tenantId, run.id, null, () => {
      const current = this.store.getCrewMember(run.tenantId, memberActorId);
      const currentRun = this.store.getCrewRun(run.tenantId, run.id);
      if (!current || !currentRun) throw new PostboxError('NOT_FOUND', 'spawned member not found');
      const withThread = { ...current, bbThreadId: result.bbThreadId };
      this.store.updateCrewMember(withThread);
      if (
        current.state !== 'finished' &&
        current.state !== 'dead' &&
        !['done', 'stopped', 'failed'].includes(currentRun.state)
      ) {
        this.recordActivity(currentRun, {
          kind: 'member_joined',
          role,
          actorId: memberActorId,
          summary: `${role} joined the crew`,
        });
      }
      return withThread;
    });
  }
}
