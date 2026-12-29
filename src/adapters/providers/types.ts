import type {
  ProviderDriverId,
  QuotaWindowState,
  SlotProgressPulse,
  TurnTokenUsage,
} from '../../domain/wave1-types';

export type ProviderTurnRole = 'planner' | 'worker' | 'reviewer' | 'qa';

export type BbThreadDispatch = { executable: string } & (
  { state: 'dispatching'; threadId?: string } | { state: 'spawned' | 'settled'; threadId: string }
);

export interface ProviderTurnRequest {
  // The isolated worktree prepared for this assignment.
  cwd: string;
  prompt: string;
  role: ProviderTurnRole;
  // Optional per-turn model (`harness/model` or bare model) and reasoning effort hint.
  model?: string | null;
  reasoningLevel?: string;
  // Planner coordination returns a pact decision or a bulletin observation.
  mode?: 'coordination';
  // Omission preserves existing pact coordination turns.
  coordinationKind?: 'pact' | 'bulletin';
  // Internal opt-in allowing observation-only planner turns to return {"action":"no_action"}.
  allowNoAction?: boolean;
  // Supplied by the runner only for an eligible same-task rework.
  resumeSessionId?: string;
  signal?: AbortSignal;
  // For direct CLI launches, record before spawn and synchronously publish the
  // PID afterward. An undefined PID indicates that spawn did not create a child.
  recordProcess?: (pid: 'starting' | number | undefined) => void;
  // A BB thread can keep running after its dispatch subprocess exits.
  recordBbDispatch?: (dispatch: BbThreadDispatch) => void;
  onPulse?: (pulse: SlotProgressPulse) => void;
  // Live soft-ceiling telemetry. A terminal hard limit is returned as a result.
  onQuota?: (quota: QuotaWindowState) => void;
}

export type ProviderTurnResult = (
  | { kind: 'completed'; outcome: Record<string, unknown>; sessionId: string | null }
  | { kind: 'quota'; quota: QuotaWindowState; sessionId: string | null }
) & { tokenUsage?: TurnTokenUsage | null };

export interface ProviderDriver {
  readonly id: ProviderDriverId;
  detect(): Promise<string | null>;
  executeTurn(turn: ProviderTurnRequest): Promise<ProviderTurnResult>;
  classifyQuotaError(diagnostic: unknown, now?: Date | number): QuotaWindowState | null;
}

export interface ProviderDriverOptions {
  // Absolute path to a locally trusted executable. Uses PATH when omitted.
  executable?: string;
  pulseIntervalMs?: number;
  killGraceMs?: number;
  quotaCooldownMinutes?: number;
  quotaSoftCeilingPercent?: number;
}
