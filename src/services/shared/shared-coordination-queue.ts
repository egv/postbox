import type { CrossCrewBulletin, CrossCrewBulletinAggregate } from '../../domain/cross-crew';
import { newId } from '../../domain/ids';
import type {
  SharedAssignmentRecord,
  SharedBulletinBatchIdentity,
  SharedInvitationRecord,
  SharedRunRecord,
} from '../../domain/shared';
import { BULLETIN_MAX_BYTES, BULLETIN_MAX_ENTRIES } from '../cross-crew-bulletins';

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
