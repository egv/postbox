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

export interface Topic {
  id: string;
  tenantId: string;
  name: string;
  createdAt: string;
}

export interface Subscription {
  id: string;
  tenantId: string;
  topicId: string;
  actorId: string;
  createdAt: string;
}

export type CrewRunState =
  'planning' | 'executing' | 'reviewing' | 'paused' | 'done' | 'stopped' | 'failed';
export type CrewRole = 'planner' | 'worker' | 'reviewer';
export type CrewMemberState = 'spawning' | 'active' | 'dead' | 'finished';

export interface CrewRunConfig {
  mode: 'autonomous' | 'single_wave';
  workerConcurrency: number;
  reviewIterationCap: number;
  models: { planner?: string; worker?: string; reviewer?: string };
}

export interface CrewWorkingContext {
  repoPath: string;
  baseBranch?: string;
  isolation: 'shared' | 'worktree';
}

export interface CrewRun {
  id: string;
  tenantId: string;
  brief: string;
  workingContext: CrewWorkingContext;
  config: CrewRunConfig;
  state: CrewRunState;
  summary: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrewMember {
  id: string;
  tenantId: string;
  crewRunId: string;
  role: CrewRole;
  bbThreadId: string | null;
  state: CrewMemberState;
  lastHeartbeatAt: string | null;
  currentActivity: string | null;
  createdAt: string;
}

export interface Task {
  id: string;
  tenantId: string;
  crewRunId: string;
  description: string;
  dependsOn: string[];
  state: 'blocked' | 'ready' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'needs_human';
  claimedBy: string | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
}

export interface Review {
  id: string;
  tenantId: string;
  crewRunId: string;
  taskId: string;
  attempt: number;
  decision: 'SHIP' | 'NEEDS_WORK' | 'MAJOR_RETHINK';
  feedback: string;
  createdAt: string;
}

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
