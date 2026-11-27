import { createHash } from 'node:crypto';
import { systemClock, type Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type { ProviderDriverId, SessionReusePolicy } from '../domain/wave1-types';

export interface SessionPolicyOptions {
  reviewerLifecycle?: 'per_attempt' | 'pooled';
  reworkAffinitySeconds?: number;
  maxParallelWorkers?: number;
  maxParallelReviewers?: number;
}

export interface AttemptTarget {
  runId: string;
  taskId: string;
  attempt: number;
}

export interface TaskAffinity {
  preferredActorId: string;
  affinityUntil: string;
}

interface WorkerAvailability {
  state: 'online' | 'active' | 'spawning' | 'offline' | 'dead' | 'finished' | 'suspect';
  busy: boolean;
}

type ReviewSession = AttemptTarget & {
  id: string;
  role: 'reviewer' | 'qa';
  policy: Extract<SessionReusePolicy, 'fresh_per_attempt'>;
  state: 'active' | 'finished';
};

const taskKey = (runId: string, taskId: string) => JSON.stringify([runId, taskId]);
const bounded = (value: number | undefined, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(Math.trunc(value), max))
    : fallback;

export class SessionPolicy {
  readonly config: Readonly<Required<SessionPolicyOptions>>;
  private readonly affinities = new Map<
    string,
    TaskAffinity & { attempt: number; released: boolean }
  >();
  private readonly workers = new Map<
    string,
    {
      attempt: number;
      actorId: string;
      provider: ProviderDriverId;
      sessionId: string;
    }
  >();
  private readonly reviews = new Map<string, ReviewSession>();

  constructor(
    options: SessionPolicyOptions = {},
    private readonly clock: Clock = systemClock,
  ) {
    const maxParallelWorkers = bounded(options.maxParallelWorkers, 1, 1, Number.MAX_SAFE_INTEGER);
    this.config = Object.freeze({
      reviewerLifecycle: options.reviewerLifecycle ?? 'per_attempt',
      reworkAffinitySeconds: bounded(options.reworkAffinitySeconds, 45, 0, 600),
      maxParallelWorkers,
      maxParallelReviewers: bounded(
        options.maxParallelReviewers,
        Math.min(2, maxParallelWorkers),
        1,
        Number.MAX_SAFE_INTEGER,
      ),
    });
  }

  recordRework(target: AttemptTarget, preferredActorId: string): TaskAffinity {
    const key = taskKey(target.runId, target.taskId);
    const previous = this.affinities.get(key);
    if (
      !Number.isInteger(target.attempt) ||
      target.attempt <= 0 ||
      (previous &&
        (previous.attempt > target.attempt ||
          (previous.attempt === target.attempt && previous.preferredActorId !== preferredActorId)))
    ) {
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'rework affinity requires the current rework attempt and previous worker',
      );
    }
    const affinityUntil =
      previous?.attempt === target.attempt
        ? previous.affinityUntil
        : new Date(
            this.clock.now().getTime() + this.config.reworkAffinitySeconds * 1_000,
          ).toISOString();
    if (previous?.attempt !== target.attempt)
      this.affinities.set(key, {
        preferredActorId,
        affinityUntil,
        attempt: target.attempt,
        released: false,
      });
    return { preferredActorId, affinityUntil };
  }

  canClaim(target: AttemptTarget, actorId: string, preferredWorker?: WorkerAvailability): boolean {
    const affinity = this.activeAffinity(target);
    if (!affinity) return true;
    if (
      !preferredWorker ||
      preferredWorker.busy ||
      !['online', 'active', 'spawning'].includes(preferredWorker.state)
    ) {
      affinity.released = true;
      return true;
    }
    return actorId === affinity.preferredActorId;
  }

  rememberWorkerSession(
    target: AttemptTarget,
    actorId: string,
    provider: ProviderDriverId,
    sessionId: string,
  ): void {
    const key = taskKey(target.runId, target.taskId);
    const previous = this.workers.get(key);
    if (previous && previous.attempt > target.attempt) return;
    this.workers.set(key, { attempt: target.attempt, actorId, provider, sessionId });
  }

  workerSession(
    target: AttemptTarget,
    actorId: string,
    provider: ProviderDriverId,
  ): {
    policy: Extract<SessionReusePolicy, 'sticky_rework'>;
    resumeSessionId?: string;
  } {
    const affinity = this.activeAffinity(target);
    const previous = this.workers.get(taskKey(target.runId, target.taskId));
    const resume =
      affinity?.preferredActorId === actorId &&
      previous?.actorId === actorId &&
      previous.provider === provider &&
      previous.attempt === target.attempt - 1;
    return { policy: 'sticky_rework', ...(resume ? { resumeSessionId: previous.sessionId } : {}) };
  }

  beginReview(target: AttemptTarget, role: ReviewSession['role']): ReviewSession {
    if (this.reviews.size >= this.config.maxParallelReviewers)
      throw new PostboxError('CAPACITY_EXCEEDED', 'reviewer slots are busy');
    const review: ReviewSession = {
      ...target,
      id: newId(),
      role,
      policy: 'fresh_per_attempt',
      state: 'active',
    };
    this.reviews.set(review.id, review);
    return { ...review };
  }

  assertReviewTarget(id: string, target: AttemptTarget): void {
    const review = this.reviews.get(id);
    if (
      !review ||
      review.runId !== target.runId ||
      review.taskId !== target.taskId ||
      review.attempt !== target.attempt
    )
      throw new PostboxError('FORBIDDEN', 'review session is not bound to this task attempt');
  }

  finishReview(id: string, target: AttemptTarget): ReviewSession {
    this.assertReviewTarget(id, target);
    const review = this.reviews.get(id)!;
    this.reviews.delete(id);
    return { ...review, state: 'finished' };
  }

  releaseReview(id: string): void {
    this.reviews.delete(id);
  }

  finishTask(runId: string, taskId: string): void {
    const key = taskKey(runId, taskId);
    this.affinities.delete(key);
    this.workers.delete(key);
  }

  private activeAffinity(target: AttemptTarget) {
    const affinity = this.affinities.get(taskKey(target.runId, target.taskId));
    if (
      affinity?.attempt === target.attempt &&
      !affinity.released &&
      Date.parse(affinity.affinityUntil) > this.clock.now().getTime()
    ) {
      return affinity;
    }
  }
}

export function verifyCharterPin(
  pin: string | null | undefined,
  markdown: string | undefined,
): string | undefined {
  if (pin == null) return markdown;
  if (markdown === undefined || createHash('sha256').update(markdown, 'utf8').digest('hex') !== pin)
    throw new PostboxError('CONFLICT', 'Charter content does not match the pinned SHA-256 digest');
  return markdown;
}
