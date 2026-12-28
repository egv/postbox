import type { Clock } from '../../domain/clock';
import type { CrossCrewBulletin, CrossCrewBulletinAggregate } from '../../domain/cross-crew';
import { PostboxError } from '../../domain/errors';
import { newId } from '../../domain/ids';
import type {
  SharedAssignmentKind,
  SharedAssignmentRecord,
  SharedBulletinBatchIdentity,
  SharedCoordinationCompleteInput,
  SharedCoordinationCompletionReceipt,
  SharedCredential,
  SharedExecutionIdentity,
  SharedInvitationRecord,
  SharedOperation,
  SharedRunRecord,
} from '../../domain/shared';
import type { Store } from '../../store/store';
import { BULLETIN_MAX_BYTES, BULLETIN_MAX_ENTRIES } from '../cross-crew-bulletins';
import type { SharedAssignmentContext, SharedRunContext } from './shared-context';

export function sameBulletinBatch(
  left: SharedBulletinBatchIdentity | undefined,
  right: SharedBulletinBatchIdentity | undefined,
): boolean {
  return (
    !!left &&
    !!right &&
    left.batchId === right.batchId &&
    left.bulletinIds.length === right.bulletinIds.length &&
    left.bulletinIds.every((id, index) => id === right.bulletinIds[index])
  );
}

export function coordinationIdentity(
  record: Pick<
    SharedInvitationRecord,
    'coordinationKind' | 'bulletinBatch' | 'pactId' | 'pactRound'
  >,
) {
  return record.coordinationKind === 'bulletin'
    ? { coordinationKind: 'bulletin' as const, bulletinBatch: record.bulletinBatch! }
    : { pactId: record.pactId, pactRound: record.pactRound };
}

function aggregate(entries: CrossCrewBulletin[]): CrossCrewBulletinAggregate {
  return {
    entries,
    summary: [...new Set(entries.map((entry) => entry.summary))].join('\n'),
    paths: [...new Set(entries.flatMap((entry) => entry.paths))].sort(),
    updatedAt: entries.at(-1)!.createdAt,
  };
}

function pending(metadata: SharedRunRecord) {
  return metadata.pendingBulletins ?? metadata.bulletins?.entries ?? [];
}

function nextSnapshot(metadata: SharedRunRecord) {
  const entries = pending(metadata).slice(0, BULLETIN_MAX_ENTRIES);
  if (!entries.length) return undefined;
  let result = aggregate(entries);
  while (
    entries.length > 1 &&
    Buffer.byteLength(JSON.stringify(result), 'utf8') > BULLETIN_MAX_BYTES
  ) {
    entries.pop();
    result = aggregate(entries);
  }
  return result;
}

export function pendingBulletinBatch(
  metadata: SharedRunRecord,
): SharedBulletinBatchIdentity | undefined {
  const snapshot = nextSnapshot(metadata);
  return (
    snapshot && { batchId: newId(), bulletinIds: snapshot.entries.map((entry) => entry.bulletinId) }
  );
}

function updatePending(metadata: SharedRunRecord, entries: CrossCrewBulletin[]) {
  metadata.pendingBulletins = entries;
  metadata.bulletins = nextSnapshot(metadata);
}

export function claimBulletins(metadata: SharedRunRecord) {
  const bulletins = nextSnapshot(metadata);
  if (!bulletins) return undefined;
  const bulletinIds = bulletins.entries.map((entry) => entry.bulletinId);
  const selected = new Set(bulletinIds);
  updatePending(
    metadata,
    pending(metadata).filter((entry) => !selected.has(entry.bulletinId)),
  );
  return { bulletinBatch: { batchId: newId(), bulletinIds }, bulletins };
}

export function consumeBulletins(assignment: SharedAssignmentRecord): void {
  delete assignment.bulletins;
}

export function restoreBulletins(
  metadata: SharedRunRecord,
  assignment: SharedAssignmentRecord,
): void {
  if (!assignment.bulletins) return;
  const entries = new Map(
    [...assignment.bulletins.entries, ...pending(metadata)].map((entry) => [
      entry.bulletinId,
      entry,
    ]),
  );
  updatePending(metadata, [...entries.values()]);
  consumeBulletins(assignment);
}

export interface CompleteCoordinationCollaborators {
  currentAssignment(
    credential: SharedCredential,
    input: SharedExecutionIdentity & {
      assignmentId: string;
      token: string;
      coordinationKind?: 'pact' | 'bulletin';
      bulletinBatch?: SharedBulletinBatchIdentity;
    },
    kind: SharedAssignmentKind,
    terminal?: 'completed' | 'reviewed',
  ): SharedAssignmentContext;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  retireInvitation(invitation: SharedInvitationRecord, reason: string): void;
  scheduleCoordination(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  notify(scopeId: string): void;
}

export function completeCoordinationAssignment(
  store: Store,
  clock: Clock,
  tenantId: string,
  credential: SharedCredential,
  input: SharedCoordinationCompleteInput,
  collaborators: CompleteCoordinationCollaborators,
): SharedCoordinationCompletionReceipt {
  if (!credential.permissions.includes('plan')) {
    throw new PostboxError('FORBIDDEN', 'Planner permission required');
  }
  const previous = store.getSharedRequest(
    tenantId,
    credential.id,
    'coordination_complete',
    input.requestId,
  );
  const context = collaborators.currentAssignment(
    credential,
    input,
    'coordination',
    previous ? 'completed' : undefined,
  );
  if (context.metadata.reconciliation?.blocked) {
    throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
  }
  const receipt = collaborators.replay(
    credential,
    'coordination_complete',
    { ...input, scopeId: context.scope.scopeId },
    (): SharedCoordinationCompletionReceipt => {
      const completedAt = clock.now().toISOString();
      context.assignment.state = 'completed';
      context.assignment.updatedAt = completedAt;
      consumeBulletins(context.assignment);
      for (const invitation of context.coordination.invitations)
        if (
          invitation.assignmentId === context.assignment.assignmentId &&
          invitation.state !== 'retired'
        )
          collaborators.retireInvitation(invitation, 'bulletin snapshot completed');
      collaborators.scheduleCoordination(
        credential,
        context,
        input.correlationId,
        'coordination_complete',
      );
      store.putSharedRun(context.metadata);
      collaborators.notify(context.scope.scopeId);
      return {
        runId: input.runId,
        sessionId: input.sessionId,
        generation: input.generation,
        processInstanceId: input.processInstanceId,
        assignmentId: input.assignmentId,
        coordinationKind: 'bulletin',
        bulletinBatch: context.assignment.bulletinBatch!,
        action: 'no_action',
        completedAt,
        replayed: false,
      };
    },
  );
  return { ...receipt, replayed: !!previous };
}
