import type { SharedOutcomeRecord, SharedRunRecord } from '../domain/shared';
import type { TaskAttemptGitRecord } from '../domain/wave1-types';
import type { Store } from '../store/store';

const gitSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const digest = /^[a-f0-9]{64}$/;

export interface ReviewedReworkBase {
  git: TaskAttemptGitRecord & { reviewedSha: string };
  outcome: SharedOutcomeRecord;
}

/** A Git pin alone cannot authorize reuse of a prior attempt's work. */
function reviewedReworkBase(
  metadata: SharedRunRecord,
  git: TaskAttemptGitRecord | undefined,
  taskId: string,
  attempt: number,
): ReviewedReworkBase | undefined {
  if (
    !Number.isSafeInteger(attempt) ||
    attempt <= 0 ||
    !git ||
    git.tenantId !== metadata.tenantId ||
    git.crewRunId !== metadata.runId ||
    git.taskId !== taskId ||
    !Number.isSafeInteger(git.attempt) ||
    git.attempt < 0 ||
    git.attempt >= attempt ||
    !git.reviewedSha ||
    !gitSha.test(git.reviewedSha)
  )
    return undefined;
  const coordination = metadata.coordination;
  const outcomes = coordination?.outcomes.filter(
    (entry) => entry.taskId === taskId && entry.attempt === git.attempt,
  );
  if (!coordination || outcomes?.length !== 1) return undefined;
  const outcome = outcomes[0]!;
  if (
    outcome.outcome !== 'completed' ||
    !outcome.sourceDigest ||
    !digest.test(outcome.sourceDigest) ||
    !digest.test(outcome.evidenceDigest)
  )
    return undefined;
  const producer = coordination.assignments.find(
    (entry) => entry.assignmentId === outcome.assignmentId,
  );
  if (
    !producer ||
    producer.kind !== 'work' ||
    producer.scopeId !== metadata.scopeId ||
    producer.runId !== metadata.runId ||
    producer.taskId !== taskId ||
    producer.attempt !== git.attempt ||
    (producer.sourceDigest !== undefined && producer.sourceDigest !== outcome.sourceDigest)
  )
    return undefined;
  const sources = outcome.artifacts.filter((artifact) => artifact.kind === 'source');
  const shared = outcome.artifacts.filter(
    (artifact) => artifact.uri.length > 0 && artifact.shareWithTaskIds.includes(taskId),
  );
  if (
    sources.length !== 1 ||
    sources[0]!.digest !== outcome.sourceDigest ||
    !shared.includes(sources[0]!) ||
    ![outcome.evidenceDigest, ...outcome.checks.map((check) => check.evidenceDigest)].every(
      (evidenceDigest) =>
        digest.test(evidenceDigest) &&
        shared.some(
          (artifact) => artifact.kind === 'evidence' && artifact.digest === evidenceDigest,
        ),
    )
  )
    return undefined;
  return { git: { ...git, reviewedSha: git.reviewedSha }, outcome };
}

/** Validate a coordinator-selected pin against its retained immutable outcome evidence. */
export function isReviewedReworkBase(
  metadata: SharedRunRecord,
  git: TaskAttemptGitRecord | undefined,
  taskId: string,
  attempt: number,
): boolean {
  return reviewedReworkBase(metadata, git, taskId, attempt) !== undefined;
}

/** Select the latest earlier source, skipping attempts that never produced reviewable work. */
export function selectReworkBase(
  store: Pick<Store, 'getSharedRun' | 'listTaskAttemptGit'>,
  tenantId: string,
  runId: string,
  taskId: string,
  attempt: number,
): ReviewedReworkBase | undefined {
  const metadata = store.getSharedRun(tenantId, runId);
  if (!metadata || metadata.tenantId !== tenantId || metadata.runId !== runId) return undefined;
  const candidates = store
    .listTaskAttemptGit(tenantId, runId)
    .filter((git) => git.taskId === taskId && git.attempt < attempt)
    .sort((a, b) => b.attempt - a.attempt);
  for (const git of candidates) {
    const selected = reviewedReworkBase(metadata, git, taskId, attempt);
    if (selected) return selected;
  }
  return undefined;
}
