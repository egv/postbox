/**
 * Entity types (the persisted domain model from data-model.md). Fields use
 * camelCase in code; the SQLite store maps them to snake_case columns.
 * Timestamps are ISO-8601 UTC strings.
 */

export const DEFAULT_TENANT = 'default';

export type ActorKind = 'agent' | 'human';
export type MessageType = 'message' | 'request' | 'reply' | 'event';
export type DestKind = 'actor' | 'topic';
export type DeliveryState = 'pending' | 'acknowledged' | 'aged_out';

export interface Tenant {
  id: string;
  name: string;
  createdAt: string;
}

export interface Actor {
  id: string;
  tenantId: string;
  displayName: string;
  kind: ActorKind;
  createdAt: string;
}

export interface Credential {
  id: string;
  tenantId: string;
  actorId: string;
  tokenHash: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface Message {
  id: string;
  tenantId: string;
  correlationId: string;
  senderActorId: string;
  destKind: DestKind;
  dest: string;
  type: MessageType;
  body: unknown;
  headers: Record<string, unknown> | null;
  idempotencyKey: string | null;
  replyDeadline: string | null;
  createdAt: string;
}

export interface Delivery {
  id: string;
  tenantId: string;
  messageId: string;
  recipientActorId: string;
  state: DeliveryState;
  createdAt: string;
  ackedAt: string | null;
}

export type ReservationState = 'held' | 'released';

export interface Presence {
  actorId: string;
  tenantId: string;
  online: boolean;
  currentActivity: string | null;
  lastHeartbeatAt: string;
  updatedAt: string;
}

export interface Reservation {
  id: string;
  tenantId: string;
  path: string;
  holderActorId: string;
  crewRunId: string | null;
  state: ReservationState;
  createdAt: string;
  releasedAt: string | null;
}

/** The authenticated caller resolved by the auth middleware. */
export interface Caller {
  tenantId: string;
  actorId: string;
}
