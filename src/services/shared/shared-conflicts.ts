import { createHash } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CROSS_CREW_SUMMARY_LIMITS, CrossCrewSummarySchema } from '../../contracts/mission-control';
import type { Clock } from '../../domain/clock';
import { isPublicCrossCrewPath, isPublicCrossCrewText } from '../../domain/cross-crew-display';
import { PostboxError } from '../../domain/errors';
import { boundRecheckForTaskReview } from '../../domain/factory-legacy-recovery';
import type {
  CanonicalSharedRole,
  SharedAssignmentKind,
  SharedConflictReportInput,
  SharedConflictReportResult,
  SharedCredential,
  SharedCrossCrewConflictWarning,
  SharedExecutionIdentity,
  SharedOperation,
  SharedOutcomeRecord,
  SharedRunRecord,
  SharedScopeRecord,
  SharedSessionRecord,
} from '../../domain/shared';
import type { Review, Task } from '../../domain/types';
import { canonicalCrewPayload, type Store } from '../../store/store';
import type { BusService } from '../bus';
import { CrossCrewBulletins } from '../cross-crew-bulletins';
import type { SharedAssignmentContext, SharedRunContext } from './shared-context';

export interface SharedConflictReportCollaborators {
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  currentAssignment(
    credential: SharedCredential,
    input: SharedExecutionIdentity & {
      assignmentId: string;
      token: string;
      taskId?: string;
      attempt?: number;
    },
    kind: SharedAssignmentKind,
    terminal?: 'completed' | 'reviewed',
  ): SharedAssignmentContext;
  grant(credential: SharedCredential, scope: SharedScopeRecord): unknown;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  outcomeFor(metadata: SharedRunRecord, task: Task): SharedOutcomeRecord | undefined;
  accepted(
    metadata: SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    reviews?: Review[],
  ): boolean;
  authorized<T>(
    credential: SharedCredential,
    scopeId: string,
    operation: SharedOperation,
    action: () => T,
  ): T;
  notify(scopeId: string): void;
  hasRole(
    authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
    role: CanonicalSharedRole,
  ): boolean;
}

const warningSchema = CrossCrewSummarySchema.properties.conflictWarnings.items;
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function publicPaths(paths: readonly unknown[]): string[] {
  return [
    ...new Set(
      paths.filter(
        (path): path is string =>
          Value.Check(warningSchema.properties.paths.items, path) && isPublicCrossCrewPath(path),
      ),
    ),
  ]
    .sort(compare)
    .slice(0, CROSS_CREW_SUMMARY_LIMITS.paths);
}

/** Persists awareness only; callers establish reporting and publication authority. */
export class SharedConflicts {
  private readonly bulletins: CrossCrewBulletins;

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    bus: BusService,
    private readonly tenantId: string,
  ) {
    this.bulletins = new CrossCrewBulletins(store, clock, bus, tenantId);
  }

  reportAuthorized(
    credential: SharedCredential,
    input: SharedConflictReportInput,
    collaborators: SharedConflictReportCollaborators,
  ): SharedConflictReportResult {
    if (!credential.permissions.includes('contribute') || !credential.poolId) {
      throw new PostboxError('FORBIDDEN', 'shared authority does not permit this operation');
    }
    const context = collaborators.boundRun(credential, input.runId);
    if (
      context.metadata.tenantId !== this.tenantId ||
      context.metadata.runId !== input.runId ||
      context.metadata.scopeId !== input.scopeId ||
      context.scope.tenantId !== this.tenantId ||
      context.run.tenantId !== this.tenantId ||
      context.run.id !== input.runId
    )
      throw new PostboxError('NOT_FOUND', 'conflict run not found in scope');
    const session = collaborators.currentSession(
      credential,
      input.scopeId,
      input.sessionId,
      input.generation,
    );
    if (session.tenantId !== this.tenantId)
      throw new PostboxError('STALE_ASSIGNMENT', 'session is not current');
    if (input.authority === 'review') {
      // SHIP completes the review before publication. Only this terminal state
      // retains its exact owner/process/token authority; leases are not relaxed.
      const { assignment } = collaborators.currentAssignment(
        credential,
        input,
        'review',
        'reviewed',
      );
      if (
        assignment.state !== 'reviewed' ||
        assignment.runId !== input.runId ||
        assignment.scopeId !== input.scopeId
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'completed review authority required');
    } else if (
      !collaborators.hasRole(session, 'worker') &&
      !collaborators.hasRole(session, 'reviewer')
    ) {
      // Recovery has no live assignment. Its separate authority is a current
      // contributor session plus an independently accepted, published SHIP below.
      throw new PostboxError('FORBIDDEN', 'shared authority does not permit this operation');
    }
    collaborators.grant(credential, context.scope);
    if (input.peerRunId === input.runId)
      throw new PostboxError('BAD_REQUEST', 'a conflict requires distinct runs');
    const peer = this.store.getSharedRun(this.tenantId, input.peerRunId);
    const peerRun = this.store.getCrewRun(this.tenantId, input.peerRunId);
    if (
      !peer ||
      !peerRun ||
      peer.tenantId !== this.tenantId ||
      peer.scopeId !== input.scopeId ||
      peer.runId !== input.peerRunId ||
      peerRun.tenantId !== this.tenantId ||
      peerRun.id !== input.peerRunId
    )
      throw new PostboxError('NOT_FOUND', 'conflict run not found in scope');

    // Recovery has no assignment fence, so validate its task even for cached receipts.
    const task = this.store.getTask(this.tenantId, input.taskId);
    if (
      !task ||
      task.tenantId !== this.tenantId ||
      task.crewRunId !== input.runId ||
      task.attempt !== input.attempt
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'published task attempt changed');

    return collaborators.replay(credential, 'conflict_report', input, () => {
      const outcome = collaborators.outcomeFor(context.metadata, task);
      const recheck = boundRecheckForTaskReview({
        metadata: context.metadata,
        task,
        mode: 'cleared',
      });
      const sourceAttempt = recheck?.sourceAttempt ?? task.attempt;
      const producer = context.coordination.assignments.find(
        (assignment) => assignment.assignmentId === outcome?.assignmentId,
      );
      const bindings = context.coordination.reviewBindings.filter((binding) => {
        const assignment = context.coordination.assignments.find(
          (row) => row.assignmentId === binding.assignmentId,
        );
        return (
          (input.authority !== 'review' || binding.assignmentId === input.assignmentId) &&
          assignment?.runId === input.runId &&
          assignment.scopeId === input.scopeId &&
          assignment.taskId === input.taskId &&
          assignment.attempt === input.attempt
        );
      });
      const acceptedMetadata = {
        ...context.metadata,
        coordination: {
          ...context.coordination,
          // Legacy recheck validation also needs the prior review binding.
          reviewBindings: context.coordination.reviewBindings.filter(
            (binding) =>
              binding.taskId !== task.id ||
              binding.attempt !== task.attempt ||
              bindings.includes(binding),
          ),
        },
      };
      const reviews = this.store
        .listReviewsForTask(task.id)
        .filter(
          (review) =>
            review.tenantId === this.tenantId &&
            review.crewRunId === input.runId &&
            review.taskId === input.taskId,
        );
      const git = this.store.getTaskAttemptGit(this.tenantId, input.runId, task.id, sourceAttempt);
      const pin = this.store.getRunGitState(this.tenantId, input.runId);
      if (
        context.metadata.reconciliation?.blocked ||
        outcome?.sourceDigest !== input.sourceDigest ||
        producer?.runId !== input.runId ||
        producer.scopeId !== input.scopeId ||
        producer.taskId !== input.taskId ||
        producer.attempt !== sourceAttempt ||
        !collaborators.accepted(acceptedMetadata, context.scope, task, reviews) ||
        !git ||
        git.tenantId !== this.tenantId ||
        git.crewRunId !== input.runId ||
        git.taskId !== input.taskId ||
        git.attempt !== sourceAttempt ||
        git.baseSha !== input.baseSha ||
        git.reviewedSha !== input.reviewedSha ||
        git.integratedSha !== input.integratedSha ||
        git.baseSha === git.reviewedSha ||
        !pin ||
        pin.tenantId !== this.tenantId ||
        pin.crewRunId !== input.runId ||
        pin.integrationBranch !== `postbox/run-${input.runId}` ||
        pin.integrationSha !== input.integratedSha
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'authoritative published SHIP required');

      const publicationId = canonicalCrewPayload({
        taskId: task.id,
        attempt: task.attempt,
        sourceAttempt,
        sourceDigest: outcome.sourceDigest,
        baseSha: git.baseSha,
        reviewedSha: git.reviewedSha,
        integratedSha: git.integratedSha,
      });
      const { conflicts } = collaborators.authorized(
        credential,
        input.scopeId,
        'conflict_report',
        () =>
          this.report({
            scopeId: input.scopeId,
            runId: input.runId,
            publicationId,
            conflicts: [{ peerRunId: input.peerRunId, paths: input.paths }],
          }),
      );
      collaborators.notify(input.scopeId);
      return { runId: input.runId, ...conflicts[0]! };
    });
  }

  report(input: {
    scopeId: string;
    runId: string;
    /** Immutable publication coordinates constructed from authoritative coordinator records. */
    publicationId: string;
    conflicts: Array<{ peerRunId: string; paths: string[] }>;
  }): { conflicts: SharedCrossCrewConflictWarning[] } {
    return this.store.transaction(() => {
      this.participant(input.scopeId, input.runId);
      const grouped = new Map<string, string[]>();
      // Validate every participant before any mutation, including native run membership.
      for (const { peerRunId, paths } of input.conflicts) {
        if (peerRunId === input.runId)
          throw new PostboxError('BAD_REQUEST', 'a conflict requires distinct runs');
        this.participant(input.scopeId, peerRunId);
        grouped.set(peerRunId, [...(grouped.get(peerRunId) ?? []), ...paths]);
      }
      const conflicts: SharedCrossCrewConflictWarning[] = [];
      for (const [peerRunId, rawPaths] of grouped) {
        const paths = publicPaths(rawPaths);
        const milestoneId = `conflict:${createHash('sha256')
          .update(JSON.stringify([input.runId, peerRunId, input.publicationId, paths]))
          .digest('hex')}`;
        const published = this.bulletins.publishConflict({
          scopeId: input.scopeId,
          firstRunId: input.runId,
          secondRunId: peerRunId,
          milestoneId,
          paths,
        });
        const source = this.participant(input.scopeId, input.runId);
        const previous: unknown = source.crossCrewConflictWarnings;
        const existing = Array.isArray(previous)
          ? previous.find(
              (row: unknown): row is SharedCrossCrewConflictWarning =>
                Value.Check(warningSchema, row) &&
                row.peerRunId === peerRunId &&
                isPublicCrossCrewText(row.peerRunId) &&
                row.paths.every(isPublicCrossCrewPath),
            )
          : undefined;
        const reportedAt = published.length
          ? this.clock.now().toISOString()
          : (existing?.reportedAt ?? this.clock.now().toISOString());
        const warning = { peerRunId, paths, reportedAt };
        // Replay of a historical publication never replaces a newer pair warning.
        if (published.length) {
          this.putWarning(source, warning);
          this.putWarning(this.participant(input.scopeId, peerRunId), {
            peerRunId: input.runId,
            paths,
            reportedAt,
          });
        }
        conflicts.push(published.length ? warning : (existing ?? warning));
      }
      return { conflicts };
    });
  }

  private participant(scopeId: string, runId: string): SharedRunRecord {
    if (!Value.Check(warningSchema.properties.peerRunId, runId) || !isPublicCrossCrewText(runId))
      throw new PostboxError('BAD_REQUEST', 'conflict run identifier is not publishable');
    const metadata = this.store.getSharedRun(this.tenantId, runId);
    const run = this.store.getCrewRun(this.tenantId, runId);
    if (
      !metadata ||
      !run ||
      metadata.tenantId !== this.tenantId ||
      metadata.scopeId !== scopeId ||
      metadata.runId !== runId ||
      run.tenantId !== this.tenantId ||
      run.id !== runId
    )
      throw new PostboxError('NOT_FOUND', 'conflict run not found in scope');
    return metadata;
  }

  private putWarning(metadata: SharedRunRecord, warning: SharedCrossCrewConflictWarning): void {
    const previous: unknown = metadata.crossCrewConflictWarnings;
    const rows = new Map<string, SharedCrossCrewConflictWarning>();
    if (Array.isArray(previous)) {
      for (const row of previous) {
        if (
          !row ||
          typeof row !== 'object' ||
          Array.isArray(row) ||
          !Value.Check(warningSchema.properties.peerRunId, row.peerRunId) ||
          !isPublicCrossCrewText(row.peerRunId) ||
          row.peerRunId === metadata.runId ||
          !Array.isArray(row.paths) ||
          !Value.Check(warningSchema.properties.reportedAt, row.reportedAt) ||
          !Number.isFinite(Date.parse(row.reportedAt))
        )
          continue;
        const peer = this.store.getSharedRun(this.tenantId, row.peerRunId);
        const run = this.store.getCrewRun(this.tenantId, row.peerRunId);
        if (
          peer?.tenantId !== this.tenantId ||
          peer.scopeId !== metadata.scopeId ||
          run?.tenantId !== this.tenantId ||
          run.id !== peer.runId
        )
          continue;
        rows.set(row.peerRunId, {
          peerRunId: row.peerRunId,
          paths: publicPaths(row.paths),
          reportedAt: row.reportedAt,
        });
      }
    }
    rows.delete(warning.peerRunId);
    rows.set(warning.peerRunId, warning);
    this.store.putSharedRun({
      ...metadata,
      crossCrewConflictWarnings: [...rows.values()].slice(-CROSS_CREW_SUMMARY_LIMITS.entries),
    });
  }
}
