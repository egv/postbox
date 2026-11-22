import type {
  AdvanceHandoffInput,
  LinkHandoffInput,
  ResolveFollowupInput,
} from '../../specs/029-owned-followthrough/schemas';

export interface SupervisorOrigin {
  tenantId: string;
  actorId: string;
  threadId: string;
  projectId: string;
}

export function supervisorOriginKey(origin: SupervisorOrigin): string {
  return JSON.stringify([origin.tenantId, origin.actorId, origin.threadId, origin.projectId]);
}

interface RunRecord {
  runId: string;
  origin: SupervisorOrigin;
}

export interface FollowupEvent {
  id: string;
  runId: string;
  taskId: string;
  attempt: number;
  kind: 'ship' | 'failed' | 'handoff';
  triggerId: string;
  nextDuty: string;
  evidence: string[];
  createdAt: string;
}

export type FollowupView = FollowupEvent & {
  version: number;
  status: 'needs_owner' | 'handled' | 'not_required' | 'continued' | 'cancelled';
  disposition?: Pick<ResolveFollowupInput, 'disposition' | 'reason' | 'evidence'>;
};

type Publication = Extract<AdvanceHandoffInput, { action: 'published' }>;
type Verification = Extract<AdvanceHandoffInput, { action: 'verified' }>;

export interface HandoffView extends Pick<
  LinkHandoffInput,
  'producer' | 'consumer' | 'artifact' | 'sourceEventId' | 'expectedSourceEventVersion'
> {
  id: string;
  eventId: string;
  version: number;
  stage: 'open' | AdvanceHandoffInput['action'];
  publication?: Pick<Publication, 'publishedCommit' | 'patchDigest' | 'reason' | 'evidence'> & {
    receiptId: string;
  };
  verification?: Pick<
    Verification,
    | 'publicationReceiptId'
    | 'publishedCommit'
    | 'patchDigest'
    | 'consumerWorkspace'
    | 'consumerCommit'
    | 'checks'
    | 'guidance'
    | 'reason'
    | 'evidence'
  > & { receiptId: string };
  continuation?: { attempt: number; resumed: boolean; revision: number };
  disposition?: { reason: string; evidence: string[] };
}

/** The append-only authority and receipts are separate from generic crew activity. */
export type SupervisionRecord = RunRecord &
  (
    | { kind: 'origin'; key: string }
    | { kind: 'event'; key: string; event: FollowupEvent }
    | {
        kind: 'command';
        key: string;
        operation: 'resolve';
        input: ResolveFollowupInput;
        result: FollowupView;
      }
    | {
        kind: 'command';
        key: string;
        operation: 'link';
        input: LinkHandoffInput;
        result: HandoffView;
      }
    | {
        kind: 'command';
        key: string;
        operation: 'advance';
        input: AdvanceHandoffInput;
        result: HandoffView;
      }
  );

export interface SupervisionCursor {
  after: number;
  through: number;
}

export interface SupervisionOriginPageEntry {
  sequence: number;
  origin: SupervisorOrigin;
}

export const activeHandoff = (handoff: HandoffView): boolean =>
  handoff.stage !== 'continued' && handoff.stage !== 'cancelled';
