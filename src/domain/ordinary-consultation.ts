import type { AdvisorProfile } from '../../specs/031-advisor-council/schemas';
import type { OrdinaryExecution } from '../../specs/031-advisor-council/ordinary-schemas';
import type { Caller } from './types';

export interface OrdinaryTarget {
  projectId: string;
  environmentId: string;
  engineHostId: string;
  canonicalRepoPath: string;
}
export interface OrdinaryCatalog {
  defaults: AdvisorProfile | null;
  providers: Array<{
    providerId: string;
    availability: 'available' | 'unavailable' | 'unknown';
    models: Array<{ model: string; reasoningLevels: string[] }>;
  }>;
}
export interface OrdinarySnapshot {
  threadId: string;
  projectId: string;
  environmentId: string;
  providerId: string | null;
  updatedAt: string;
  state: 'idle' | 'error' | 'other';
  runtimeState: 'idle' | 'error' | 'other';
  queuedCount: number;
  backgroundAgentCount: number;
  reportedSettings: { model: string | null; reasoningLevel: string | null } | null;
}
export interface OrdinaryConsultationRuntime {
  readonly hostId: string;
  verifyTarget(target: OrdinaryTarget, signal: AbortSignal): Promise<void>;
  catalog(
    target: OrdinaryTarget,
    signal: AbortSignal,
    options?: { includeDefaults?: boolean; deadlineAtMs?: number },
  ): Promise<OrdinaryCatalog>;
  spawn(input: {
    target: OrdinaryTarget;
    intentId: string;
    seatKey: string;
    profile: AdvisorProfile;
    prompt: string;
  }): Promise<{ threadId: string }>;
  send(input: {
    target: OrdinaryTarget;
    threadId: string;
    intentId: string;
    prompt: string;
  }): Promise<{ kind: 'sent' } | { kind: 'queued'; queuedMessageId: string }>;
  get(
    threadId: string,
    signal: AbortSignal,
    options?: { includeSettings?: boolean; deadlineAtMs?: number },
  ): Promise<OrdinarySnapshot>;
  output(threadId: string, signal: AbortSignal): Promise<string | null>;
  deleteQueued(threadId: string, queuedMessageId: string): Promise<void>;
  stop(threadId: string): Promise<void>;
}

export interface DispatchIntent {
  id: string;
  pass: number;
  seatKey: string;
  kind: 'spawn' | 'send';
  phase: 'reserved' | 'dispatching' | 'acknowledged' | 'unknown' | 'not_started';
  queueId: string | null;
}
export interface OrdinaryRecord extends Caller {
  controller: string | null;
  generation: number;
  leaseUntilMs: number;
  target: OrdinaryTarget;
  dispatchProfiles: AdvisorProfile[];
  receipts: Array<{ key: string; hash: string; stop?: boolean }>;
  intents: DispatchIntent[];
  view: OrdinaryExecution;
}
export const terminal = (view: OrdinaryExecution) =>
  ['completed', 'failed', 'stopped'].includes(view.status);
