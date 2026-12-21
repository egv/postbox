import type { Clock } from '../domain/clock';
import type { Diagnosis, LaunchRecord } from '../domain/crew-input';
import type { CrewChangeRecord, CrewMember, CrewRole, CrewRun, Task } from '../domain/types';
import type { Store } from '../store/store';
import { terminalInputRun, type CrewInputService } from './crew-input';

type Episode = { diagnosis: Diagnosis; roleKey?: string };
interface DiagnosisGuards {
  unknown(run: CrewRun): boolean;
  coordination(run: CrewRun, task: Task): boolean;
  handoff(run: CrewRun, task: Task): boolean;
  requests(run: CrewRun): CrewChangeRecord[];
  awaitingReview(task: Task): boolean;
  recoveries(
    run: CrewRun,
  ): ReadonlyArray<{ taskId: string; attempt: number; reviewId: string; status: string }>;
  reviewWakeExhausted(run: CrewRun, reviewId: string): boolean;
  tasksForRole(run: CrewRun, role: string): Task[];
  claimSlot(run: CrewRun, role: string): CrewRole;
  capacity(run: CrewRun, role: string): boolean;
}

const attending = (member: CrewMember) => ['active', 'spawning'].includes(member.state);

export class InputDiagnosis {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly input: CrewInputService,
    private readonly guards: DiagnosisGuards,
  ) {}

  private assess(run: CrewRun, persistDemand: boolean) {
    const episodes = new Map<string, Episode>();
    const diagnostics: Diagnosis[] = [];
    const add = (
      cause: string,
      nextAction: string,
      scope = '',
      roleKey?: string,
      routable = true,
    ) => {
      const diagnosis = { cause, nextAction };
      diagnostics.push(diagnosis);
      if (routable) episodes.set(JSON.stringify([cause, scope, roleKey]), { diagnosis, roleKey });
    };
    const tasks = this.store.listTasks(run.id);
    const roster = this.store.listCrewMembers(run.id).filter(attending);
    const roles = run.config.roles ?? [];
    const roleKind = (role: string) => roles.find((entry) => entry.key === role)?.kind ?? role;
    const launchRows = this.store.listInput('launch', { tenantId: run.tenantId, runId: run.id });
    const launches = launchRows.map((row) => row.value);
    const unknown = this.guards.unknown(run);
    if (unknown) add('dispatch_unknown', 'inspect_original_dispatch');
    if (this.store.listInput('writer', { tenantId: run.tenantId, runId: run.id, limit: 1 }).length)
      add('writer_uncertain', 'inspect_original_writer');
    const manual = this.input.manual(run) || run.summary?.manualPause === true;
    const planningHold = this.input.held(run);
    const publicInput = this.input.projection(run, []);
    if (publicInput.inputCounts.needsOperator) {
      for (const row of this.store.listInput('question', {
        tenantId: run.tenantId,
        runId: run.id,
      })) {
        if (row.value.question.state === 'superseded' && row.value.question.holdActive)
          add('input_receiver_unavailable', 'inspect_input', row.key);
      }
    }
    if (run.state === 'stopped') add('terminal_stopped', 'inspect_stop');
    if (run.state === 'failed') add('terminal_failed', 'inspect_stop');
    if (!terminalInputRun(run)) {
      const pendingPlacement = launches.some(
        (entry) =>
          (entry.role === 'planner' && ['reserved', 'deferred', 'unknown'].includes(entry.state)) ||
          (entry.role === 'planner' && this.retryPending(run, entry)),
      );
      if (
        run.state === 'planning' &&
        !tasks.length &&
        !planningHold &&
        !unknown &&
        !pendingPlacement &&
        !roster.some((member) => member.role === 'planner')
      )
        add('planning_orphan', 'inspect_planner');
      if (manual) add('manual_pause', 'inspect_pause');
      else if (run.state === 'paused' && !unknown && !run.summary?.reason)
        add('pause_unknown_provenance', 'inspect_pause');
      for (const row of launchRows) {
        const entry = row.value;
        if (entry.state === 'deferred')
          add('dispatch_deferred', 'inspect_launch', row.key, entry.role, false);
        if (entry.state !== 'no-start') continue;
        if (!entry.qualified) add('dispatch_not_started', 'inspect_launch', row.key, entry.role);
        else if (this.retryPending(run, entry))
          add('retry_scheduled', 'observe_retry', row.key, entry.role, false);
        else add('retry_exhausted', 'inspect_launch', row.key, entry.role);
      }
      this.taskCauses(run, tasks, add);
    }
    const blocked =
      manual ||
      unknown ||
      planningHold ||
      diagnostics.some((entry) => entry.cause === 'writer_uncertain') ||
      !['executing', 'reviewing'].includes(run.state);
    const roleKeys = new Set([
      'worker',
      'reviewer',
      ...roles
        .filter((role) => role.kind === 'worker' || role.kind === 'reviewer')
        .map((role) => role.key),
    ]);
    for (const role of roleKeys) {
      const review = roleKind(role) === 'reviewer';
      const desired = blocked ? [] : this.guards.tasksForRole(run, role);
      const covered =
        this.guards.claimSlot(run, role) === (review ? 'reviewer' : 'worker') &&
        (roster.some((member) => member.role === role) ||
          launches.some(
            (entry) => entry.role === role && ['reserved', 'deferred'].includes(entry.state),
          ));
      const key = { tenantId: run.tenantId, runId: run.id, key: role, kind: 'demand' as const };
      const existing = this.store.input('demand', run.tenantId, run.id, role)?.value;
      const signature =
        !covered && desired.length
          ? JSON.stringify(desired.map((task) => [task.id, task.attempt, task.updatedAt]))
          : '';
      const now = this.clock.now().getTime();
      const since = signature === existing?.signature ? existing.since : now;
      if (persistDemand && signature !== (existing?.signature ?? ''))
        this.store.saveInput({ ...key, value: { since, signature } });
      if (signature && now - since >= 300_000)
        add(
          review
            ? this.guards.capacity(run, role)
              ? 'reviewer_demand'
              : 'reviewer_capacity_limit'
            : this.guards.capacity(run, role)
              ? 'worker_demand'
              : 'worker_capacity_limit',
          review ? 'inspect_reviewer_capacity' : 'inspect_worker_capacity',
          '',
          role,
        );
    }
    const count = (n: number) => Math.min(n, 1000);
    const demand = {
      readyWorkers: count(
        tasks.filter(
          (task) =>
            task.state === 'ready' &&
            !this.input.held(run, task) &&
            !this.guards.coordination(run, task),
        ).length,
      ),
      claimedWorkers: count(tasks.filter((task) => task.state === 'claimed').length),
      workerRoster: count(roster.filter((member) => roleKind(member.role) === 'worker').length),
      awaitingReview: count(
        tasks.filter(
          (task) =>
            this.guards.awaitingReview(task) &&
            !this.input.held(run, task) &&
            !this.guards.coordination(run, task),
        ).length,
      ),
      reviewerRoster: count(roster.filter((member) => roleKind(member.role) === 'reviewer').length),
    };
    return { episodes, diagnostics, demand };
  }

  private retryPending(run: CrewRun, entry: LaunchRecord) {
    return (
      entry.state === 'no-start' &&
      entry.qualified &&
      (this.store.input('retryBudget', run.tenantId, run.id, entry.role)?.value.used ?? 0) < 2
    );
  }

  private taskCauses(
    run: CrewRun,
    tasks: Task[],
    add: (
      cause: string,
      nextAction: string,
      scope?: string,
      roleKey?: string,
      routable?: boolean,
    ) => void,
  ) {
    const records = this.store.listCrewRecords(run.tenantId, run.id);
    const blockers = new Map(
      records.filter((row) => row.kind === 'blocker').map((row) => [row.key, row]),
    );
    const requests = this.guards.requests(run);
    const pending = requests.filter(
      ({ result }) => result.status === 'pending' || result.status === 'needs_decision',
    );
    const effectiveTaskIds = (request: CrewChangeRecord): string[] => {
      const decision = request.result.decision as { affectedTaskIds?: string[] } | undefined;
      return decision?.affectedTaskIds ?? (request.payload.affectedTaskIds as string[]);
    };
    const workerLink = (request: CrewChangeRecord, task: Task) => {
      const { source, requester, blockerId, affectedTaskIds } = request.payload;
      if (
        source !== 'worker' ||
        typeof requester !== 'string' ||
        typeof blockerId !== 'string' ||
        !Array.isArray(affectedTaskIds) ||
        !affectedTaskIds.includes(task.id)
      )
        return undefined;
      const blocker = blockers.get(blockerId);
      return blocker?.payload.taskId === task.id &&
        blocker.payload.attempt === task.attempt &&
        blocker.payload.reporter === requester
        ? blocker
        : undefined;
    };
    const recoveries = this.guards
      .recoveries(run)
      .filter((entry) => entry.status === 'pending' || entry.status === 'needs_operator');
    for (const recovery of recoveries) {
      if (recovery.status === 'pending' && this.guards.reviewWakeExhausted(run, recovery.reviewId))
        add('stepback_unresponsive', 'inspect_planner', recovery.reviewId);
      add('review_needs_operator', 'inspect_review', recovery.reviewId);
    }
    for (const request of pending) {
      if (request.payload.source !== 'worker')
        add('coordination_pending', 'inspect_coordination', request.key);
    }

    for (const task of tasks) {
      const key = JSON.stringify([task.id, task.attempt]);
      if (this.guards.handoff(run, task)) add('coordination_pending', 'inspect_coordination', key);
      if (!['blocked', 'needs_human', 'failed'].includes(task.state)) continue;
      if (recoveries.some((entry) => entry.taskId === task.id && entry.attempt === task.attempt))
        continue;

      const provenance = this.store.input('failure', run.tenantId, run.id, key)?.value;
      const matchingBlocker = (request: CrewChangeRecord) => {
        const blocker = workerLink(request, task);
        return blocker &&
          (!provenance ||
            (provenance.reporter === blocker.payload.reporter &&
              provenance.blockerId === blocker.key))
          ? blocker
          : undefined;
      };
      const linked = pending.find(
        (request) => effectiveTaskIds(request).includes(task.id) && matchingBlocker(request),
      );
      if (linked) {
        if (linked.result.status === 'needs_decision')
          add('worker_decision_required', 'inspect_worker_decision', linked.key);
        else add('coordination_pending', 'inspect_coordination', linked.key);
        continue;
      }

      const legacy = provenance ? undefined : requests.map(matchingBlocker).find(Boolean);
      const coordinating = pending.some(
        (request) =>
          request.payload.source !== 'worker' &&
          effectiveTaskIds(request).includes(task.id) &&
          (request.payload.blockerId === undefined ||
            request.payload.blockerId === (provenance?.blockerId ?? legacy?.key)),
      );
      if (coordinating) continue;
      if (provenance || legacy) add('worker_failed', 'inspect_worker_failure', key);
      else if (task.state === 'needs_human')
        add('task_needs_human_unknown_provenance', 'inspect_task_state', key, undefined, false);
    }
  }

  observe(run: CrewRun) {
    const { episodes } = this.assess(run, true);
    return this.input.observeNotices(run, episodes);
  }

  projection(run: CrewRun) {
    const { diagnostics, demand } = this.assess(run, false);
    return this.input.projection(run, diagnostics, demand);
  }

  terminalProjection(run: CrewRun, counts?: { tasks: number; shipped: number }) {
    const diagnostics: Diagnosis[] = [];
    if (this.guards.unknown(run)) {
      diagnostics.push({ cause: 'dispatch_unknown', nextAction: 'inspect_original_dispatch' });
    }
    if (
      this.store.listInput('writer', { tenantId: run.tenantId, runId: run.id, limit: 1 }).length
    ) {
      diagnostics.push({ cause: 'writer_uncertain', nextAction: 'inspect_original_writer' });
    }
    if (run.state === 'stopped') {
      diagnostics.push({ cause: 'terminal_stopped', nextAction: 'inspect_stop' });
    }
    if (run.state === 'failed') {
      diagnostics.push({ cause: 'terminal_failed', nextAction: 'inspect_stop' });
    }
    const count = (n: number) => Math.min(n, 1000);
    const roster = this.store
      .listCrewMembers(run.id)
      .filter((member) => member.state === 'spawning' || member.state === 'active');
    const needTasks =
      run.state !== 'done' && (!counts || (counts.tasks > 0 && counts.shipped < counts.tasks));
    const tasks = needTasks ? this.store.listTasks(run.id) : [];
    let workerRoster = 0;
    let reviewerRoster = 0;
    if (roster.length > 0) {
      const roles = run.config.roles ?? [];
      const roleKind = (role: string) => roles.find((entry) => entry.key === role)?.kind ?? role;
      workerRoster = count(roster.filter((member) => roleKind(member.role) === 'worker').length);
      reviewerRoster = count(
        roster.filter((member) => roleKind(member.role) === 'reviewer').length,
      );
    }
    const demand = {
      readyWorkers: needTasks
        ? count(
            tasks.filter(
              (task) =>
                task.state === 'ready' &&
                !this.input.held(run, task) &&
                !this.guards.coordination(run, task),
            ).length,
          )
        : 0,
      claimedWorkers: needTasks
        ? count(tasks.filter((task) => task.state === 'claimed').length)
        : 0,
      workerRoster,
      awaitingReview: needTasks
        ? count(
            tasks.filter(
              (task) =>
                this.guards.awaitingReview(task) &&
                !this.input.held(run, task) &&
                !this.guards.coordination(run, task),
            ).length,
          )
        : 0,
      reviewerRoster,
    };
    return this.input.projection(run, diagnostics, demand);
  }
}
