import type { Clock } from '../../domain/clock';
import type { SharedRunRecord } from '../../domain/shared';
import type { Task } from '../../domain/types';
import type { Store } from '../../store/store';
import type { BusService } from '../bus';
import { CrossCrewBulletins, type CrossCrewMilestone } from '../cross-crew-bulletins';
import { sharedServiceAccess } from '../shared-access';
import type { SharedRunContext } from './shared-context';

interface MilestoneObservers {
  sweepTimeouts(): void;
  observeLeases(metadata: SharedRunRecord): void;
  sweepRecovery(
    metadata: SharedRunRecord,
    nowMs: number,
    now: string,
    notifyScopes: Set<string>,
  ): void;
  failDependencies(scopeId: string, runId: string, now: string): boolean;
  notify(scopeId: string): void;
}

/** Publishes accepted lifecycle transitions and observes durable failure state. */
export class SharedMilestones {
  private readonly bulletins: CrossCrewBulletins;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    bus: BusService,
    private readonly tenantId: string,
    private readonly observers: MilestoneObservers,
  ) {
    this.bulletins = new CrossCrewBulletins(store, clock, bus, tenantId);
  }

  shippedTask({ metadata, scope, run }: SharedRunContext, task: Task, reviewId: string): void {
    this.publish({
      scopeId: scope.scopeId,
      sourceRunId: run.id,
      milestoneId: `ship:${task.id}:${task.attempt}:${reviewId}`,
      kind: 'peer_shipped_task',
      summary: `Peer task accepted: ${metadata.taskLabels[task.id]?.title ?? task.id}`,
      paths: metadata.taskLabels[task.id]?.territory ?? metadata.territory ?? run.territory ?? [],
    });
  }

  /** Server-owned observation; timeouts never establish process cessation. */
  observe(): void {
    this.observers.sweepTimeouts();
    const notifyScopes = new Set<string>();
    this.store.transaction(() => {
      const nowDate = this.clock.now();
      const nowMs = nowDate.getTime();
      const now = nowDate.toISOString();
      for (const session of this.store.listSharedSessions(this.tenantId))
        if (session.status === 'active' && Date.parse(session.expiresAt) <= nowMs)
          this.store.putSharedSession({ ...session, status: 'suspect', updatedAt: now });
      for (const record of this.store.listSharedRuns(this.tenantId)) {
        // An earlier source can publish to this run during the same sweep.
        const metadata = this.store.getSharedRun(this.tenantId, record.runId)!;
        this.observers.observeLeases(metadata);
        this.observers.sweepRecovery(metadata, nowMs, now, notifyScopes);
        const run = this.store.getCrewRun(this.tenantId, metadata.runId);
        if (
          (run && ['failed', 'stopped'].includes(run.state)) ||
          metadata.reconciliation?.blocked
        ) {
          if (this.failDependencies(metadata.scopeId, metadata.runId, now))
            notifyScopes.add(metadata.scopeId);
        } else if (this.observeFailure(metadata.scopeId, metadata.runId)) {
          notifyScopes.add(metadata.scopeId);
        }
      }
    });
    for (const scopeId of notifyScopes) this.observers.notify(scopeId);
  }

  failDependencies(scopeId: string, runId: string, now: string): boolean {
    const changed = this.observers.failDependencies(scopeId, runId, now);
    // Awareness also reaches territory/contract peers when there are no waiters.
    return this.observeFailure(scopeId, runId) || changed;
  }

  publish(input: CrossCrewMilestone): void {
    // Callers have either accepted an authorized transition or observed native server
    // state. Background observations have no live runner credential; the publisher
    // revalidates both participants' tenant and scope before sending any bus message.
    sharedServiceAccess(
      {
        tenantId: this.tenantId,
        credentialId: 'shared-milestones',
        userId: 'shared-milestones',
        poolId: null,
      },
      input.scopeId,
      'reconcile',
    )(() => this.bulletins.publish(input, { boundPayload: true }));
  }

  observeFailure(scopeId: string, runId: string): boolean {
    return this.store.transaction(() => {
      const metadata = this.store.getSharedRun(this.tenantId, runId);
      const run = this.store.getCrewRun(this.tenantId, runId);
      if (!metadata?.coordination || metadata.scopeId !== scopeId || !run) return false;
      const terminal = ['failed', 'stopped'].includes(run.state) ? run.state : undefined;
      const blocked = metadata.reconciliation?.blocked;
      const quarantines = [
        ...new Set((metadata.coordination.quarantines ?? []).map((entry) => entry.assignmentId)),
      ].sort();
      const causes = [
        ...(terminal ? [`run:${terminal}`] : []),
        ...(blocked ? [`authority:${blocked}`] : []),
        ...quarantines.map((id) => `quarantine:${id}`),
      ];
      const previous = metadata.failureMilestone?.causes ?? [];
      if (JSON.stringify(causes) === JSON.stringify(previous)) return false;
      const revision = (metadata.failureMilestone?.revision ?? 0) + 1;
      metadata.failureMilestone = { causes, revision };
      this.store.putSharedRun(metadata);
      // Remember partial and complete recovery without reporting a new failure.
      if (!causes.some((cause) => !previous.includes(cause))) return false;
      const tasks = this.store.listTasks(runId).filter((task) => task.tenantId === this.tenantId);
      const paths = tasks.length
        ? tasks.flatMap(
            (task) =>
              metadata.taskLabels[task.id]?.territory ?? metadata.territory ?? run.territory ?? [],
          )
        : (metadata.territory ?? run.territory ?? []);
      this.publish({
        scopeId,
        sourceRunId: runId,
        milestoneId: `failure:${revision}`,
        kind: 'peer_failed',
        summary: terminal
          ? `Peer run ${terminal}`
          : blocked
            ? `Peer execution quarantined: ${blocked}`
            : 'Peer execution quarantined pending recovery',
        paths,
      });
      return true;
    });
  }
}
