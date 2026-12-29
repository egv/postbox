import {
  sha256,
  gitSha,
  assertNonEmptyToken,
  assertSha256Digest,
  assertStrictIsoTimestamp,
  timingSafeEqualHex,
  verifyEd25519AttestationSignature,
  computeVerificationReprobeReceiptDigest,
  computeVerificationEvidenceDigest,
  buildVerificationAttestationPayload,
  computeVerificationReportDigest,
  deriveVerificationJobIdentity,
  pinnedStageChecks,
  assertApprovedManifestEvidenceEntries,
} from './shared-verification-proofs';
import { isDeliveryEnabled, resolveTrustedStageChecks } from './shared-verification-authority';
import {
  VerificationSnapshotDriftError,
  VerificationAuthorityUnavailableError,
  VerificationGitResolutionError,
  VerificationTargetObsoleteError,
} from './shared-verification-errors';
import type {
  SharedRunContext,
  SharedAuthenticationContext,
  SharedRunWithPlacement,
  AuthoritativeStageSnapshotParams,
  AuthoritativeStageSnapshot,
} from './shared-context';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import { selectReworkBase } from '../rework-base-authority';
import { VERIFICATION_JOBS_PROTOCOL_V1 } from '../../domain/shared';
import { sameTargetIdentity } from '../../domain/verification-diff';
import type * as Coordination from '../../domain/shared';
import type { Task } from '../../domain/types';
import { randomBytes } from 'node:crypto';
import {
  classifyVerificationObservation,
  isPassVerificationReason,
  isUnavailableVerificationReason,
  isUnknownVerificationReason,
} from '../../domain/verification';
import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import { newId } from '../../domain/ids';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGrantRecord,
  SharedOperation,
  SharedPrincipal,
  SharedScopeRecord,
  SharedSessionRecord,
  SharedStatusInput,
} from '../../domain/shared';
import { canonicalCrewPayload, type Store } from '../../store/store';
import {
  type EffectiveVerificationPolicy,
  type VerificationStage,
} from '../../domain/placement-rules';
import { isAbsolute } from 'node:path';
import {
  MAX_READINESS_CLOCK_SKEW_MS,
  MAX_READINESS_TTL_MS,
  evaluateVerificationReadinessEligibility,
  parseStrictIsoTimestampMs,
} from '../../domain/verification-eligibility';
import {
  DEFAULT_VERIFICATION_MAX_REPLACEMENTS,
  applyReportToRecoveryState,
  currentEnvironmentRepairEpoch,
  deriveVerificationEnvironmentId,
  isEnvironmentBlockedByFailure,
} from '../../domain/verification-recovery';

// Match Store.transaction's synchronous result constraint for facade recovery/status views.
type SynchronousResult<T> = T & (T extends PromiseLike<unknown> ? never : unknown);

/** Facade-owned collaborators. InTx hooks mutate the supplied records synchronously. */
export interface SharedVerificationJobsCollaborators<RecoveryResult> {
  authenticate(bearer: string | undefined): SharedAuthenticationContext;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  scope(credential: SharedCredential, scopeId: string): SharedScopeRecord;
  grant(credential: SharedCredential, scope: SharedScopeRecord): SharedGrantRecord;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  openReplay<T>(value: unknown): T;
  recover(
    credential: SharedCredential,
    input: Coordination.SharedRecoverInput,
  ): SynchronousResult<RecoveryResult>;
  status(credential: SharedCredential, input: SharedStatusInput): SynchronousResult<RecoveryResult>;
  getSharedRepoPath(scope: Pick<SharedScopeRecord, 'owner' | 'repository'>): string | undefined;
  hasPullRequestAdapter(): boolean;
  held(assignment: Coordination.SharedAssignmentRecord): boolean;
  heldCapacityUnits(filter: { poolId?: string; hostId?: string; runId?: string }): number;
  heldVerificationGenerations(): {
    job: Coordination.SharedVerificationJobRecord;
    gen: Coordination.SharedVerificationJobGeneration;
  }[];
  clearJobRecoveryEscalationMarkers(job: Coordination.SharedVerificationJobRecord): boolean;
  reconcileVerificationOwnerNeededInTx(metadata: Coordination.SharedRunRecord): boolean;
  syncVerificationAlertIntentsInTx(
    metadata: Coordination.SharedRunRecord,
    nowIso: string,
    nowMs?: number,
  ): boolean;
  publishWaitingCandidateResumeInvitation(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  evaluateReviewRecoveryJobsInTx(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationCandidateIdentity,
    policyDigest: string,
    requiredChecksDigest: string,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  evaluateQaRecoveryJobsInTx(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    target: Coordination.VerificationQaIdentity,
    policyDigest: string,
    requiredChecksDigest: string,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  notify(scopeId: string): void;
}

type VerificationJobsStore = Pick<
  Store,
  | 'getSharedRun'
  | 'getCrewRun'
  | 'getSharedScope'
  | 'getTask'
  | 'getRunGitState'
  | 'getTaskAttemptGit'
  | 'listTaskAttemptGit'
  | 'getAttemptSource'
  | 'getPublication'
  | 'transaction'
  | 'putSharedRun'
  | 'getSharedRequest'
  | 'getCrewRevision'
  | 'listSharedRuns'
>;

type VerificationJobsConfiguration = Pick<
  SharedConfiguration,
  'approvedProfileManifests' | 'verifierKeys' | 'leasePolicy'
>;

export const DEFAULT_VERIFICATION_JOB_MAX_REPLACEMENTS = DEFAULT_VERIFICATION_MAX_REPLACEMENTS;
const VERIFICATION_INBOX_MAX_ITEMS = 200;
const MAX_RECOVERY_SNAPSHOT_RETRIES = 2;

export function verificationGrantAllows(
  grant: Coordination.SharedVerificationGrant | undefined,
  stage: VerificationStage,
  checkId: string,
  profileDigest: string,
): boolean {
  return Boolean(
    grant &&
    grant.enabled === true &&
    grant.stages.includes(stage) &&
    grant.checkIds.includes(checkId) &&
    grant.profileDigests.includes(profileDigest),
  );
}

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Owns verification jobs; Git awaits stay outside synchronous store transactions. */
export class SharedVerificationJobs<RecoveryResult> {
  constructor(
    private readonly store: VerificationJobsStore,
    private readonly clock: Clock,
    private readonly config: VerificationJobsConfiguration,
    private readonly tenantId: string,
    private readonly collaborators: SharedVerificationJobsCollaborators<RecoveryResult>,
  ) {}

  async resolveLegacyRecheckStageSnapshot(params: {
    scopeId: string;
    runId: string;
    target: Coordination.VerificationCandidateIdentity;
    policyDigest: string;
    recheckSourceAttempt: number;
    recheckProducerAssignmentId: string;
  }): Promise<AuthoritativeStageSnapshot> {
    return this.resolveAuthoritativeStageSnapshot({ ...params, stage: 'review' });
  }

  upsertLegacyRecheckPendingJobsInTx(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    derivedList: readonly ReturnType<typeof deriveVerificationJobIdentity>[],
    snapshot: AuthoritativeStageSnapshot,
    now: string,
  ): { jobIds: string[]; createdCount: number } {
    const jobIds: string[] = [];
    let createdCount = 0;
    for (const derived of derivedList) {
      const { job, created } = this.upsertPendingVerificationJobInTx(
        metadata,
        scope,
        derived,
        snapshot,
        now,
      );
      jobIds.push(job.jobId);
      if (created) createdCount += 1;
    }
    return { jobIds, createdCount };
  }

  listVerificationJobs(runId: string): Coordination.SharedVerificationJobRecord[] {
    const metadata = this.store.getSharedRun(this.tenantId, runId);
    return (metadata?.coordination?.verificationJobs ?? []).map((job) => structuredClone(job));
  }

  getVerificationJob(
    runId: string,
    jobId: string,
  ): Coordination.SharedVerificationJobRecord | undefined {
    const metadata = this.store.getSharedRun(this.tenantId, runId);
    const job = metadata?.coordination?.verificationJobs?.find((entry) => entry.jobId === jobId);
    return job ? structuredClone(job) : undefined;
  }

  async resolveAuthoritativeStageSnapshot(
    params: AuthoritativeStageSnapshotParams,
  ): Promise<AuthoritativeStageSnapshot> {
    const metadata = this.store.getSharedRun(this.tenantId, params.runId);
    if (!metadata) {
      throw new VerificationTargetObsoleteError(
        'NOT_FOUND',
        'shared run not found for verification job',
      );
    }
    if (metadata.scopeId !== params.scopeId) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job scopeId does not match shared run',
      );
    }
    if (!metadata.coordination) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'shared run coordination state is not initialized',
      );
    }
    const crewRun = this.store.getCrewRun(this.tenantId, params.runId);
    if (!crewRun) {
      throw new VerificationTargetObsoleteError(
        'NOT_FOUND',
        'crew run not found for verification job',
      );
    }
    const scope = this.store.getSharedScope(this.tenantId, params.scopeId);
    if (!scope) {
      throw new VerificationTargetObsoleteError(
        'NOT_FOUND',
        'shared scope not found for verification job',
      );
    }

    const taskId = params.target.kind === 'candidate' ? params.target.taskId : undefined;
    if (taskId && metadata.taskLabels[taskId]?.deliveryMode === 'evidence_only') {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'evidence_only tasks remain disabled for verification jobs',
      );
    }
    if (!metadata.effectiveVerificationPolicy) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'verification jobs require an admission-pinned effectiveVerificationPolicy',
      );
    }

    const task = taskId ? this.store.getTask(this.tenantId, taskId) : undefined;
    if (taskId && (!task || task.crewRunId !== metadata.runId)) {
      throw new VerificationTargetObsoleteError('NOT_FOUND', 'task not found for verification job');
    }

    const snapshotRecheck =
      task && params.stage === 'review' ? activeRecheckForTask(metadata, task) : undefined;
    const inferredRecheckSourceAttempt =
      params.recheckSourceAttempt ??
      (snapshotRecheck &&
      params.target.kind === 'candidate' &&
      params.target.workAttempt === snapshotRecheck.sourceAttempt &&
      params.target.sourceDigest === snapshotRecheck.sourceDigest
        ? snapshotRecheck.sourceAttempt
        : undefined);
    const effectiveTaskAttempt =
      task !== undefined ? (inferredRecheckSourceAttempt ?? task.attempt) : undefined;
    const effectiveRecheckProducerAssignmentId =
      params.recheckProducerAssignmentId ??
      (inferredRecheckSourceAttempt !== undefined
        ? snapshotRecheck?.priorProducerAssignmentId
        : undefined);
    const runGitState = this.store.getRunGitState(this.tenantId, metadata.runId);
    const taskAttemptGit =
      taskId && effectiveTaskAttempt !== undefined
        ? this.store.getTaskAttemptGit(this.tenantId, metadata.runId, taskId, effectiveTaskAttempt)
        : undefined;
    const previousReworkBase =
      taskId && effectiveTaskAttempt !== undefined && effectiveTaskAttempt > 0
        ? selectReworkBase(this.store, this.tenantId, metadata.runId, taskId, effectiveTaskAttempt)
        : undefined;
    const previousTaskAttemptGit = previousReworkBase?.git;
    const repositoryPath = this.collaborators.getSharedRepoPath(scope);
    if (
      typeof repositoryPath !== 'string' ||
      repositoryPath.trim().length === 0 ||
      !isAbsolute(repositoryPath)
    ) {
      throw new VerificationAuthorityUnavailableError(
        'authorized repository path is required for trusted actual diff',
      );
    }
    if (
      !runGitState ||
      runGitState.tenantId !== metadata.tenantId ||
      runGitState.tenantId !== scope.tenantId ||
      runGitState.crewRunId !== metadata.runId ||
      !gitSha.test(runGitState.baseSha)
    ) {
      throw new VerificationAuthorityUnavailableError(
        'pinned run Git state is required for verification job',
      );
    }

    const candidateTarget = params.target.kind === 'candidate' ? params.target : undefined;
    const waitingCandidate =
      params.stage === 'work' && candidateTarget && taskId && task
        ? metadata.coordination.waitingCandidates?.find(
            (entry) =>
              entry.taskId === taskId &&
              entry.workAttempt === task.attempt &&
              entry.baseSha === candidateTarget.baseSha &&
              entry.commitSha === candidateTarget.commitSha &&
              entry.treeSha === candidateTarget.treeSha &&
              entry.sourceDigest === candidateTarget.sourceDigest &&
              entry.originalProducerMemberId === candidateTarget.originalProducerMemberId &&
              entry.originalProducerUserId === candidateTarget.originalProducerUserId &&
              entry.policyDigest === params.policyDigest &&
              (entry.resumeState === 'waiting_checks' ||
                entry.resumeState === 'checks_passed' ||
                entry.resumeState === 'checks_failed'),
          )
        : undefined;
    const waitingBundle =
      params.stage === 'work' && params.target.kind === 'candidate'
        ? metadata.coordination.verificationBundles?.find(
            (entry) =>
              entry.stage === 'work' &&
              entry.scopeId === params.scopeId &&
              entry.runId === params.runId &&
              (!waitingCandidate || entry.transferKey === waitingCandidate.transferKey) &&
              sameTargetIdentity(entry.target, params.target) &&
              Array.isArray(entry.diffEntries) &&
              Array.isArray(entry.actualPaths) &&
              typeof entry.diffDigest === 'string',
          )
        : undefined;
    const resolved = await resolveTrustedStageChecks(metadata, scope, {
      stage: params.stage,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(repositoryPath !== undefined ? { repositoryPath } : {}),
      ...(runGitState !== undefined ? { runGitState } : {}),
      ...(taskAttemptGit !== undefined ? { taskAttemptGit } : {}),
      ...(previousTaskAttemptGit !== undefined ? { previousTaskAttemptGit } : {}),
      previousReworkBinding: previousReworkBase?.binding,
      ...(effectiveTaskAttempt !== undefined ? { expectedTaskAttempt: effectiveTaskAttempt } : {}),
      ...(effectiveRecheckProducerAssignmentId !== undefined
        ? { allowLegacyRecheckProducerAssignmentId: effectiveRecheckProducerAssignmentId }
        : {}),
      hasPullRequestAdapter: this.collaborators.hasPullRequestAdapter(),
      target: params.target,
      policyDigest: params.policyDigest,
      ...(waitingCandidate !== undefined ? { waitingCandidate } : {}),
      ...(waitingBundle !== undefined ? { waitingBundle } : {}),
    });

    if (!resolved.optedIn) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'verification jobs require an admission-pinned effectiveVerificationPolicy',
      );
    }
    if (!repositoryPath) {
      throw new VerificationAuthorityUnavailableError(
        'authorized repository path is required for trusted actual diff',
      );
    }
    if (!runGitState) {
      throw new VerificationAuthorityUnavailableError(
        'pinned run Git state is required for verification job',
      );
    }
    const canonicalList = (values: readonly string[]) =>
      [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const workAssignmentSourceDigest =
      taskId && task && params.stage === 'work'
        ? metadata.coordination.assignments.find(
            (entry) =>
              entry.kind === 'work' &&
              entry.scopeId === metadata.scopeId &&
              entry.runId === metadata.runId &&
              entry.taskId === taskId &&
              entry.attempt === task.attempt &&
              (entry.state === 'active' ||
                (entry.state === 'waiting_verification' &&
                  waitingCandidate?.originalAssignmentId === entry.assignmentId)),
          )?.sourceDigest
        : undefined;
    return {
      resolved,
      pinnedChecks: canonicalList(resolved.pinnedChecks),
      issueLabels: canonicalList((metadata as SharedRunWithPlacement).issueLabels ?? []),
      qaStage: metadata.qaStage ?? scope.qaStage,
      deliveryEnabled: isDeliveryEnabled(
        metadata,
        scope,
        this.collaborators.hasPullRequestAdapter(),
      ),
      repositoryPath,
      runGitBaseSha: runGitState.baseSha,
      runGitIntegrationSha: runGitState.integrationSha ?? null,
      ...(taskId
        ? {
            taskAttemptBaseSha: taskAttemptGit?.baseSha,
            taskAttemptReviewedSha: taskAttemptGit ? taskAttemptGit.reviewedSha : undefined,
            previousTaskAttemptReviewedSha: previousTaskAttemptGit
              ? previousTaskAttemptGit.reviewedSha
              : undefined,
            previousReworkBaseKey: previousReworkBase
              ? canonicalCrewPayload(previousReworkBase)
              : undefined,
            ...(params.stage === 'work' && waitingCandidate !== undefined
              ? {
                  waitingCandidateId: waitingCandidate.waitingCandidateId,
                  waitingCandidateBaseSha: waitingCandidate.baseSha,
                }
              : {}),
            ...(workAssignmentSourceDigest !== undefined ? { workAssignmentSourceDigest } : {}),
          }
        : {}),
    };
  }

  private validateResolvedVerificationJobSnapshot(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    params: {
      scopeId: string;
      runId: string;
      stage: VerificationStage;
      target: Coordination.VerificationTargetIdentity;
      checkId: string;
      profileVersion: string;
      profileDigest: string;
      policyDigest: string;
      inputsDigest: string;
      requiredChecksDigest: string;
    },
    snapshot: AuthoritativeStageSnapshot,
  ): void {
    const { resolved } = snapshot;
    const canonicalList = (values: readonly string[]) =>
      [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const {
      scopeId,
      runId,
      stage,
      target,
      checkId,
      profileVersion,
      profileDigest,
      policyDigest,
      inputsDigest,
      requiredChecksDigest,
    } = params;
    if (metadata.scopeId !== scopeId || metadata.scopeId !== scope.scopeId) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job scopeId does not match shared run',
      );
    }
    if (metadata.runId !== runId) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job runId does not match shared run',
      );
    }
    if (
      target.kind === 'candidate' &&
      metadata.taskLabels[target.taskId]?.deliveryMode === 'evidence_only'
    ) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'evidence_only tasks remain disabled for verification jobs',
      );
    }

    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'verification jobs require an admission-pinned effectiveVerificationPolicy',
      );
    }
    if (policy.policyDigest !== policyDigest || resolved.policyDigest !== policy.policyDigest) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job policyDigest does not match pinned effectiveVerificationPolicy',
      );
    }
    const currentPinnedChecks = canonicalList(
      pinnedStageChecks(metadata, stage, target.kind === 'candidate' ? target.taskId : undefined),
    );
    if (canonicalCrewPayload(currentPinnedChecks) !== canonicalCrewPayload(snapshot.pinnedChecks)) {
      throw new VerificationSnapshotDriftError(
        'stage pinned checks drifted since verification snapshot was resolved',
      );
    }
    const currentIssueLabels = canonicalList(
      (metadata as SharedRunWithPlacement).issueLabels ?? [],
    );
    if (canonicalCrewPayload(currentIssueLabels) !== canonicalCrewPayload(snapshot.issueLabels)) {
      throw new VerificationSnapshotDriftError(
        'issue labels drifted since verification snapshot was resolved',
      );
    }
    if ((metadata.qaStage ?? scope.qaStage) !== snapshot.qaStage) {
      throw new VerificationSnapshotDriftError(
        'effective qaStage drifted since verification snapshot was resolved',
      );
    }
    const currentDeliveryEnabled = isDeliveryEnabled(
      metadata,
      scope,
      this.collaborators.hasPullRequestAdapter(),
    );
    if (currentDeliveryEnabled !== snapshot.deliveryEnabled) {
      throw new VerificationSnapshotDriftError(
        'delivery configuration drifted since verification snapshot was resolved',
      );
    }
    const currentRepositoryPath = this.collaborators.getSharedRepoPath(scope);
    if (
      typeof currentRepositoryPath !== 'string' ||
      currentRepositoryPath.trim().length === 0 ||
      !isAbsolute(currentRepositoryPath)
    ) {
      throw new VerificationAuthorityUnavailableError(
        'authorized repository path is required for trusted actual diff',
      );
    }
    if (currentRepositoryPath !== snapshot.repositoryPath) {
      throw new VerificationSnapshotDriftError(
        'authorized repository path drifted since verification snapshot was resolved',
      );
    }
    if (resolved.stage !== stage || !sameTargetIdentity(resolved.target, target)) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job target no longer matches coordinator-resolved target',
      );
    }
    if (resolved.requiredChecks.length === 0 || !resolved.requiredChecks.includes(checkId)) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'verification check is not in the coordinator-resolved stage check set',
      );
    }

    const checkPin = policy.checks[checkId];
    if (!checkPin) {
      throw new VerificationTargetObsoleteError(
        'FORBIDDEN',
        'verification job checkId has no pinned profile in effectiveVerificationPolicy',
      );
    }
    if (checkPin.profileVersion !== profileVersion) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job profileVersion does not match pinned check profile',
      );
    }
    if (checkPin.profileDigest !== profileDigest) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job profileDigest does not match pinned check profile',
      );
    }
    if (checkPin.inputsDigest !== undefined && checkPin.inputsDigest !== inputsDigest) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job inputsDigest does not match pinned check inputs',
      );
    }

    const uniqueSortedChecks = [...new Set(resolved.requiredChecks)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const expectedEntries: Coordination.VerificationRequiredCheck[] = uniqueSortedChecks.map(
      (id) => {
        const pin = policy.checks[id];
        if (!pin) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'resolved stage check is missing profile pin in effectiveVerificationPolicy',
          );
        }
        return {
          checkId: id,
          stage,
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
        };
      },
    );
    const expectedRequiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
    if (requiredChecksDigest !== expectedRequiredChecksDigest) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verification job requiredChecksDigest does not match complete resolved stage checks',
      );
    }

    const assignments = metadata.coordination?.assignments ?? [];
    const outcomes = metadata.coordination?.outcomes ?? [];
    const runGitState = this.store.getRunGitState(this.tenantId, metadata.runId);
    if (
      !runGitState ||
      runGitState.tenantId !== metadata.tenantId ||
      runGitState.crewRunId !== metadata.runId ||
      !gitSha.test(runGitState.baseSha)
    ) {
      throw new VerificationAuthorityUnavailableError(
        'pinned run Git state is required for verification job',
      );
    }
    if (
      runGitState.baseSha !== snapshot.runGitBaseSha ||
      (runGitState.integrationSha ?? null) !== snapshot.runGitIntegrationSha
    ) {
      throw new VerificationSnapshotDriftError(
        'run Git state drifted since verification snapshot was resolved',
      );
    }

    if (target.kind === 'candidate') {
      const task = this.store.getTask(this.tenantId, target.taskId);
      if (!task || task.crewRunId !== metadata.runId) {
        throw new VerificationTargetObsoleteError(
          'NOT_FOUND',
          'task not found for verification job',
        );
      }
      const validatorRecheck =
        stage === 'review' ? activeRecheckForTask(metadata, task) : undefined;
      const recheckValid =
        validatorRecheck !== undefined &&
        (validatorRecheck.state === 'checking' || validatorRecheck.state === 'review_ready') &&
        target.workAttempt === validatorRecheck.sourceAttempt &&
        target.baseSha === validatorRecheck.baseSha &&
        target.commitSha === validatorRecheck.commitSha &&
        target.treeSha === validatorRecheck.treeSha &&
        target.sourceDigest === validatorRecheck.sourceDigest &&
        target.originalProducerMemberId === validatorRecheck.originalProducerMemberId &&
        target.originalProducerUserId === validatorRecheck.originalProducerUserId &&
        policyDigest === validatorRecheck.policyDigest;
      if (target.workAttempt !== task.attempt && !recheckValid) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'candidate workAttempt does not match current task attempt',
        );
      }

      const waitingCandidateForBase =
        stage === 'work'
          ? metadata.coordination?.waitingCandidates?.find(
              (entry) =>
                entry.taskId === target.taskId &&
                entry.workAttempt === task.attempt &&
                entry.baseSha === target.baseSha &&
                entry.commitSha === target.commitSha &&
                entry.treeSha === target.treeSha &&
                entry.sourceDigest === target.sourceDigest &&
                entry.originalProducerMemberId === target.originalProducerMemberId &&
                entry.originalProducerUserId === target.originalProducerUserId &&
                entry.policyDigest === policyDigest &&
                (entry.resumeState === 'waiting_checks' ||
                  entry.resumeState === 'checks_passed' ||
                  entry.resumeState === 'checks_failed'),
            )
          : undefined;
      if (stage === 'work') {
        const wc = waitingCandidateForBase;
        const workAssignment = assignments.find(
          (entry) =>
            entry.kind === 'work' &&
            entry.scopeId === metadata.scopeId &&
            entry.runId === metadata.runId &&
            entry.taskId === target.taskId &&
            entry.attempt === task.attempt &&
            (entry.state === 'active' ||
              (entry.state === 'waiting_verification' &&
                wc?.originalAssignmentId === entry.assignmentId)),
        );
        if (!workAssignment) {
          throw new VerificationTargetObsoleteError(
            'DEPENDENCY_BLOCKED',
            'active work assignment pin is required for work stage verification job',
          );
        }
        if (
          target.originalProducerMemberId !== workAssignment.memberId ||
          target.originalProducerUserId !== workAssignment.userId
        ) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate original producer does not match active work assignment',
          );
        }
        if (workAssignment.sourceDigest !== snapshot.workAssignmentSourceDigest) {
          throw new VerificationSnapshotDriftError(
            'active work assignment sourceDigest drifted since verification snapshot was resolved',
          );
        }
        if (
          workAssignment.sourceDigest !== undefined &&
          target.sourceDigest !== workAssignment.sourceDigest
        ) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate sourceDigest does not match active work assignment',
          );
        }
      } else {
        const reviewOutcomeAttempt = recheckValid ? validatorRecheck!.sourceAttempt : task.attempt;
        const outcome = outcomes.find(
          (entry) =>
            entry.taskId === target.taskId &&
            entry.attempt === reviewOutcomeAttempt &&
            entry.outcome === 'completed',
        );
        if (!outcome || !outcome.sourceDigest) {
          throw new VerificationTargetObsoleteError(
            'DEPENDENCY_BLOCKED',
            'completed work outcome pin is required for review stage verification job',
          );
        }
        const workAssignment = assignments.find(
          (entry) =>
            entry.assignmentId === outcome.assignmentId &&
            entry.kind === 'work' &&
            entry.scopeId === metadata.scopeId &&
            entry.runId === metadata.runId &&
            entry.taskId === target.taskId &&
            entry.attempt === reviewOutcomeAttempt &&
            (entry.state === 'completed' ||
              (recheckValid &&
                entry.state === 'fenced' &&
                entry.assignmentId === validatorRecheck!.priorProducerAssignmentId)),
        );
        if (!workAssignment) {
          throw new VerificationTargetObsoleteError(
            'DEPENDENCY_BLOCKED',
            'completed work assignment pin is required for review stage verification job',
          );
        }
        if (
          target.originalProducerMemberId !== workAssignment.memberId ||
          target.originalProducerUserId !== workAssignment.userId
        ) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate original producer does not match completed work assignment',
          );
        }
        if (target.sourceDigest !== outcome.sourceDigest) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate sourceDigest does not match completed work outcome',
          );
        }
      }

      const attemptGitNumber = recheckValid ? validatorRecheck!.sourceAttempt : task.attempt;
      const attemptGit = this.store.getTaskAttemptGit(
        this.tenantId,
        metadata.runId,
        target.taskId,
        attemptGitNumber,
      );
      const previousReworkBase =
        attemptGitNumber > 0
          ? selectReworkBase(
              this.store,
              this.tenantId,
              metadata.runId,
              target.taskId,
              attemptGitNumber,
            )
          : undefined;
      const prevAttemptGit = previousReworkBase?.git;
      const wcMatchesPinnedBase = Boolean(
        stage === 'work' &&
        waitingCandidateForBase !== undefined &&
        waitingCandidateForBase.waitingCandidateId === snapshot.waitingCandidateId &&
        waitingCandidateForBase.baseSha === snapshot.waitingCandidateBaseSha &&
        waitingCandidateForBase.baseSha === target.baseSha,
      );
      if (
        stage === 'work' &&
        (waitingCandidateForBase?.waitingCandidateId !== snapshot.waitingCandidateId ||
          waitingCandidateForBase?.baseSha !== snapshot.waitingCandidateBaseSha)
      ) {
        throw new VerificationSnapshotDriftError(
          'waiting candidate pin drifted since verification snapshot was resolved',
        );
      }
      const allowedBase =
        target.baseSha === runGitState.baseSha ||
        (gitSha.test(runGitState.integrationSha) &&
          runGitState.integrationSha !== runGitState.baseSha &&
          target.baseSha === runGitState.integrationSha) ||
        (prevAttemptGit?.reviewedSha !== null &&
          prevAttemptGit?.reviewedSha !== undefined &&
          target.baseSha === prevAttemptGit.reviewedSha) ||
        (attemptGit !== undefined && target.baseSha === attemptGit.baseSha) ||
        wcMatchesPinnedBase;
      if (!allowedBase) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'candidate baseSha does not match pinned run, integration, or rework base',
        );
      }
      if (stage === 'review' && (!attemptGit || !attemptGit.reviewedSha)) {
        throw new VerificationTargetObsoleteError(
          'DEPENDENCY_BLOCKED',
          'pinned task attempt reviewedSha is required for review stage verification job',
        );
      }
      if (attemptGit?.baseSha !== snapshot.taskAttemptBaseSha) {
        throw new VerificationSnapshotDriftError(
          'task attempt Git baseSha drifted since verification snapshot was resolved',
        );
      }
      if (
        (attemptGit ? attemptGit.reviewedSha : undefined) !== snapshot.taskAttemptReviewedSha ||
        (prevAttemptGit ? prevAttemptGit.reviewedSha : undefined) !==
          snapshot.previousTaskAttemptReviewedSha ||
        (previousReworkBase ? canonicalCrewPayload(previousReworkBase) : undefined) !==
          snapshot.previousReworkBaseKey
      ) {
        throw new VerificationSnapshotDriftError(
          'task attempt Git reviewedSha drifted since verification snapshot was resolved',
        );
      }
      if (attemptGit) {
        if (attemptGit.baseSha !== target.baseSha) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate baseSha does not match pinned task attempt Git base',
          );
        }
        if (attemptGit.reviewedSha !== null && attemptGit.reviewedSha !== target.commitSha) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate commitSha does not match pinned task attempt reviewedSha',
          );
        }
      }
      return;
    }

    if (metadata.qaStage === 'off' && resolved.requiredChecks.length > 0) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'qaStage is off while mandatory QA verification checks apply',
      );
    }
    if (metadata.qaState !== 'in_qa') {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'run qaState is not in_qa for QA verification job',
      );
    }
    if (typeof metadata.qaAttempt !== 'number' || target.qaAttempt !== metadata.qaAttempt) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'qaAttempt does not match current run qaAttempt',
      );
    }
    if (
      typeof metadata.reviewedIntegrationSha !== 'string' ||
      target.integratedCommitSha !== metadata.reviewedIntegrationSha
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'integratedCommitSha does not match current reviewedIntegrationSha',
      );
    }
    if (
      typeof metadata.reviewedIntegrationTreeSha !== 'string' ||
      target.integratedTreeSha !== metadata.reviewedIntegrationTreeSha
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'integratedTreeSha does not match current reviewedIntegrationTreeSha',
      );
    }
    if (
      !gitSha.test(runGitState.integrationSha) ||
      runGitState.integrationSha === runGitState.baseSha ||
      runGitState.integrationSha !== metadata.reviewedIntegrationSha
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'reviewedIntegrationSha does not match pinned run Git integrationSha',
      );
    }
  }

  async ensurePendingVerificationJob(
    input: Coordination.SharedPendingVerificationJobInput,
  ): Promise<{
    job: Coordination.SharedVerificationJobRecord;
    created: boolean;
  }> {
    const derived = deriveVerificationJobIdentity(input);
    const { identityKey } = derived;

    // Resolve authoritative target, tree, sourceDigest, and monotonic stage checks via C1a
    // once OUTSIDE the synchronous write transaction, then recheck current pins inside it.
    const snapshot = await this.resolveAuthoritativeStageSnapshot({
      scopeId: identityKey.scopeId,
      runId: identityKey.runId,
      stage: identityKey.stage,
      target: identityKey.target,
      policyDigest: identityKey.policyDigest,
    });

    return this.store.transaction(() => {
      const metadata = this.store.getSharedRun(this.tenantId, identityKey.runId);
      if (!metadata) {
        throw new PostboxError('NOT_FOUND', 'shared run not found for verification job');
      }
      if (!metadata.coordination) {
        throw new PostboxError('CONFLICT', 'shared run coordination state is not initialized');
      }
      const crewRun = this.store.getCrewRun(this.tenantId, identityKey.runId);
      if (!crewRun) {
        throw new PostboxError('NOT_FOUND', 'crew run not found for verification job');
      }
      const scope = this.store.getSharedScope(this.tenantId, identityKey.scopeId);
      if (!scope) {
        throw new PostboxError('NOT_FOUND', 'shared scope not found for verification job');
      }

      const result = this.upsertPendingVerificationJobInTx(
        metadata,
        scope,
        derived,
        snapshot,
        this.clock.now().toISOString(),
      );
      if (!result.created) return result;
      this.store.putSharedRun(metadata);
      this.collaborators.notify(identityKey.scopeId);
      return result;
    });
  }

  upsertPendingVerificationJobInTx(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    derived: ReturnType<typeof deriveVerificationJobIdentity>,
    snapshot: AuthoritativeStageSnapshot,
    now: string,
  ): {
    job: Coordination.SharedVerificationJobRecord;
    created: boolean;
  } {
    const { identityKey, jobId, inputDigest, requiredChecksDigest, transferKey } = derived;
    this.validateResolvedVerificationJobSnapshot(
      metadata,
      scope,
      {
        scopeId: identityKey.scopeId,
        runId: identityKey.runId,
        stage: identityKey.stage,
        target: identityKey.target,
        checkId: identityKey.checkId,
        profileVersion: identityKey.profileVersion,
        profileDigest: identityKey.profileDigest,
        policyDigest: identityKey.policyDigest,
        inputsDigest: identityKey.inputsDigest,
        requiredChecksDigest,
      },
      snapshot,
    );

    const jobs = (metadata.coordination!.verificationJobs ??= []);

    // 1. Check existing logical job FIRST before any supersession mutation so replays
    //    (including superseded replays) are strictly idempotent and never disturb current work.
    const existing = jobs.find((entry) => entry.jobId === jobId);
    if (existing) {
      if (!sameTargetIdentity(existing.target, identityKey.target)) {
        throw new PostboxError('CONFLICT', 'existing verification job target identity mismatch');
      }
      if (existing.requiredChecksDigest !== requiredChecksDigest) {
        throw new PostboxError(
          'CONFLICT',
          'conflicting requiredChecksDigest for existing verification job',
        );
      }
      if (
        transferKey !== undefined &&
        existing.transferKey !== undefined &&
        existing.transferKey !== transferKey
      ) {
        throw new PostboxError('CONFLICT', 'conflicting transferKey for existing verification job');
      }
      return { job: structuredClone(existing), created: false };
    }

    // 2. Reject late sibling checks for an already-superseded target without creating a job
    //    or disturbing current work.
    const sameSlotJobs = jobs.filter((prior) => {
      if (
        prior.scopeId !== identityKey.scopeId ||
        prior.runId !== identityKey.runId ||
        prior.stage !== identityKey.stage
      ) {
        return false;
      }
      return identityKey.target.kind === 'integrated_qa'
        ? prior.target.kind === 'integrated_qa'
        : prior.target.kind === 'candidate' && prior.target.taskId === identityKey.target.taskId;
    });
    if (
      sameSlotJobs.some(
        (prior) =>
          prior.state === 'superseded' && sameTargetIdentity(prior.target, identityKey.target),
      )
    ) {
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'cannot create verification job for a superseded target',
      );
    }

    // 3. Collect non-superseded prior jobs bound to a different target in the same slot.
    //    Supersede ONLY when independent coordinator pins prove the incoming target supersedes
    //    the prior target; fail closed on ambiguous unpinned competing work targets on the same attempt.
    const toSupersede: Coordination.SharedVerificationJobRecord[] = [];
    for (const prior of sameSlotJobs) {
      if (prior.state === 'superseded' || sameTargetIdentity(prior.target, identityKey.target)) {
        continue;
      }
      if (identityKey.stage === 'work') {
        if (prior.target.kind !== 'candidate' || identityKey.target.kind !== 'candidate') {
          throw new PostboxError(
            'CONFLICT',
            'competing verification target kind mismatch for work stage',
          );
        }
        if (prior.target.workAttempt === identityKey.target.workAttempt) {
          const pinnedSourceAdvance =
            snapshot.workAssignmentSourceDigest !== undefined &&
            snapshot.workAssignmentSourceDigest === identityKey.target.sourceDigest &&
            prior.target.sourceDigest !== identityKey.target.sourceDigest;
          const pinnedReviewedAdvance =
            snapshot.taskAttemptReviewedSha !== null &&
            snapshot.taskAttemptReviewedSha !== undefined &&
            snapshot.taskAttemptReviewedSha === identityKey.target.commitSha &&
            prior.target.commitSha !== identityKey.target.commitSha;
          const pinnedBaseAdvance =
            snapshot.taskAttemptBaseSha !== undefined &&
            snapshot.taskAttemptBaseSha === identityKey.target.baseSha &&
            prior.target.baseSha !== identityKey.target.baseSha;
          if (!pinnedSourceAdvance && !pinnedReviewedAdvance && !pinnedBaseAdvance) {
            throw new PostboxError(
              'CONFLICT',
              'competing unpinned work verification target exists for the same attempt',
            );
          }
        }
      }
      toSupersede.push(prior);
    }

    for (const prior of toSupersede) {
      prior.state = 'superseded';
      this.collaborators.clearJobRecoveryEscalationMarkers(prior);
      prior.eligibilityGeneration += 1;
      prior.updatedAt = now;
      for (const gen of prior.generations) {
        if (gen.state === 'active') {
          gen.state = 'fenced';
          gen.tokenHash = sha256(randomBytes(32).toString('base64url'));
          gen.updatedAt = now;
        }
      }
    }
    if (toSupersede.length > 0) {
      this.collaborators.reconcileVerificationOwnerNeededInTx(metadata);
    }

    const job: Coordination.SharedVerificationJobRecord = {
      jobId,
      runId: identityKey.runId,
      scopeId: identityKey.scopeId,
      stage: identityKey.stage,
      target: identityKey.target,
      checkId: identityKey.checkId,
      profileVersion: identityKey.profileVersion,
      profileDigest: identityKey.profileDigest,
      policyDigest: identityKey.policyDigest,
      inputsDigest: identityKey.inputsDigest,
      inputDigest,
      requiredChecksDigest,
      eligibilityGeneration: 1,
      state: 'pending',
      latestGeneration: 0,
      generations: [],
      ...(transferKey !== undefined ? { transferKey } : {}),
      recovery: {
        replacementsUsed: 0,
        maxReplacements: DEFAULT_VERIFICATION_JOB_MAX_REPLACEMENTS,
        failedEnvironments: [],
      },
      createdAt: now,
      updatedAt: now,
    };
    jobs.push(job);
    return { job: structuredClone(job), created: true };
  }

  async allocateVerificationJobGeneration(
    input: Coordination.AllocateVerificationJobGenerationInput,
  ): Promise<{
    job: Coordination.SharedVerificationJobRecord;
    generation: Coordination.SharedVerificationJobGeneration;
  }> {
    const runId = assertNonEmptyToken(input.runId, 'runId');
    const jobId = assertSha256Digest(input.jobId, 'jobId');
    if (
      !Number.isSafeInteger(input.expectedEligibilityGeneration) ||
      input.expectedEligibilityGeneration < 1
    ) {
      throw new PostboxError('BAD_REQUEST', 'invalid expectedEligibilityGeneration');
    }
    if (!Number.isSafeInteger(input.sessionGeneration) || input.sessionGeneration < 0) {
      throw new PostboxError('BAD_REQUEST', 'invalid sessionGeneration');
    }
    const leaseId = assertNonEmptyToken(input.leaseId, 'leaseId');
    const credentialId = assertNonEmptyToken(input.credentialId, 'credentialId');
    const userId = assertNonEmptyToken(input.userId, 'userId');
    const poolId = assertNonEmptyToken(input.poolId, 'poolId');
    const hostId = assertNonEmptyToken(input.hostId, 'hostId');
    const agentId = assertNonEmptyToken(input.agentId, 'agentId');
    const sessionId = assertNonEmptyToken(input.sessionId, 'sessionId');
    const processInstanceId = assertNonEmptyToken(input.processInstanceId, 'processInstanceId');
    const workspaceId =
      input.workspaceId === undefined
        ? undefined
        : assertNonEmptyToken(input.workspaceId, 'workspaceId');
    const tokenHash = assertSha256Digest(input.tokenHash, 'tokenHash');
    const claimNonceHash = assertSha256Digest(input.claimNonceHash, 'claimNonceHash');
    const leaseExpiresAt = assertStrictIsoTimestamp(input.leaseExpiresAt, 'leaseExpiresAt');
    const renewBy = assertStrictIsoTimestamp(input.renewBy, 'renewBy');
    const noProgressDeadlineAt = assertStrictIsoTimestamp(
      input.noProgressDeadlineAt,
      'noProgressDeadlineAt',
    );
    const continuousDeadlineAt = assertStrictIsoTimestamp(
      input.continuousDeadlineAt,
      'continuousDeadlineAt',
    );
    const probeDigest = assertSha256Digest(input.probeDigest, 'probeDigest');
    const environmentId = assertSha256Digest(input.environmentId, 'environmentId');
    const attemptFingerprint = assertSha256Digest(input.attemptFingerprint, 'attemptFingerprint');

    const preMetadata = this.store.getSharedRun(this.tenantId, runId);
    if (!preMetadata?.coordination) {
      throw new PostboxError('NOT_FOUND', 'shared run not found for verification job generation');
    }
    const preJob = preMetadata.coordination.verificationJobs?.find(
      (entry) => entry.jobId === jobId,
    );
    if (!preJob) {
      throw new PostboxError('NOT_FOUND', 'verification job not found');
    }
    if (preJob.eligibilityGeneration !== input.expectedEligibilityGeneration) {
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'verification job eligibility generation is stale',
      );
    }
    if (preJob.state === 'superseded') {
      throw new PostboxError('STALE_ASSIGNMENT', 'verification job has been superseded');
    }
    if (preJob.state !== 'pending') {
      throw new PostboxError('CONFLICT', 'verification job is not pending');
    }
    if (preJob.generations.some((entry) => entry.state === 'active' || entry.state === 'suspect')) {
      throw new PostboxError(
        'CONFLICT',
        'verification job already has an active or suspect generation',
      );
    }

    const snapshot = await this.resolveAuthoritativeStageSnapshot({
      scopeId: preJob.scopeId,
      runId: preJob.runId,
      stage: preJob.stage,
      target: preJob.target,
      policyDigest: preJob.policyDigest,
    });

    return this.store.transaction(() => {
      const metadata = this.store.getSharedRun(this.tenantId, runId);
      if (!metadata?.coordination) {
        throw new PostboxError('NOT_FOUND', 'shared run not found for verification job generation');
      }
      const scope = this.store.getSharedScope(this.tenantId, metadata.scopeId);
      if (!scope) {
        throw new PostboxError('NOT_FOUND', 'shared scope not found for verification job');
      }
      const job = metadata.coordination.verificationJobs?.find((entry) => entry.jobId === jobId);
      if (!job) {
        throw new PostboxError('NOT_FOUND', 'verification job not found');
      }
      if (job.eligibilityGeneration !== input.expectedEligibilityGeneration) {
        throw new PostboxError(
          'STALE_ASSIGNMENT',
          'verification job eligibility generation is stale',
        );
      }
      if (job.state === 'superseded') {
        throw new PostboxError('STALE_ASSIGNMENT', 'verification job has been superseded');
      }
      if (job.state !== 'pending') {
        throw new PostboxError('CONFLICT', 'verification job is not pending');
      }
      if (job.generations.some((entry) => entry.state === 'active' || entry.state === 'suspect')) {
        throw new PostboxError(
          'CONFLICT',
          'verification job already has an active or suspect generation',
        );
      }

      // Recheck current persisted pins against the immutable C1a snapshot inside the transaction.
      this.validateResolvedVerificationJobSnapshot(
        metadata,
        scope,
        {
          scopeId: job.scopeId,
          runId: job.runId,
          stage: job.stage,
          target: job.target,
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          requiredChecksDigest: job.requiredChecksDigest,
        },
        snapshot,
      );

      const now = this.clock.now().toISOString();
      const nextGeneration = job.latestGeneration + 1;
      const generation: Coordination.SharedVerificationJobGeneration = {
        generation: nextGeneration,
        leaseId,
        credentialId,
        userId,
        poolId,
        hostId,
        agentId,
        sessionId,
        sessionGeneration: input.sessionGeneration,
        processInstanceId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        tokenHash,
        claimNonceHash,
        leaseRevision: 0,
        renewSequence: 0,
        leaseExpiresAt,
        renewBy,
        noProgressDeadlineAt,
        continuousDeadlineAt,
        probeDigest,
        environmentId,
        attemptFingerprint,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      };
      job.latestGeneration = nextGeneration;
      job.generations.push(generation);
      job.state = 'leased';
      job.updatedAt = now;
      this.store.putSharedRun(metadata);
      this.collaborators.notify(metadata.scopeId);
      return { job: structuredClone(job), generation: structuredClone(generation) };
    });
  }

  assertCandidateVerificationCoordinates(
    context: SharedRunContext,
    task: Task,
    producer: Coordination.SharedAssignmentRecord,
    stage: 'work' | 'review',
    envelopeAttempt: number,
    envelopeSourceDigest: string | undefined,
    results: readonly Coordination.VerificationCheckResult[],
  ): void {
    if (results.length === 0) return;
    const coordRecheck =
      stage === 'review' ? activeRecheckForTask(context.metadata, task) : undefined;
    const expectedTargetWorkAttempt = coordRecheck ? coordRecheck.sourceAttempt : task.attempt;
    const taskAttemptGit = this.store.getTaskAttemptGit(
      this.tenantId,
      context.run.id,
      task.id,
      expectedTargetWorkAttempt,
    );
    for (const result of results) {
      if (
        result.stage !== stage ||
        result.target.kind !== 'candidate' ||
        result.target.scopeId !== context.scope.scopeId ||
        result.target.runId !== context.run.id ||
        result.target.taskId !== task.id ||
        result.target.workAttempt !== expectedTargetWorkAttempt ||
        envelopeAttempt !== task.attempt ||
        result.target.originalProducerMemberId !== producer.memberId ||
        result.target.originalProducerUserId !== producer.userId ||
        (envelopeSourceDigest !== undefined &&
          result.target.sourceDigest !== envelopeSourceDigest) ||
        (taskAttemptGit !== undefined && result.target.baseSha !== taskAttemptGit.baseSha) ||
        (taskAttemptGit?.reviewedSha != null &&
          result.target.commitSha !== taskAttemptGit.reviewedSha)
      ) {
        throw new PostboxError(
          'CONFLICT',
          'verification result coordinates do not match task envelope',
        );
      }
    }
  }

  private assertApprovedManifestEvidence(
    expectedEvidence: readonly {
      readonly kind: string;
      readonly requiredDigests: readonly string[];
    }[],
    evidence: readonly Coordination.VerificationEvidenceManifestEntry[],
  ): void {
    assertApprovedManifestEvidenceEntries(expectedEvidence, evidence);
  }

  private lookupApprovedExecutionPins(
    metadata: Coordination.SharedRunRecord,
    job: Coordination.SharedVerificationJobRecord,
    attestation: Coordination.VerificationAttestation,
  ) {
    const approvedManifest = this.config.approvedProfileManifests?.find(
      (entry) =>
        entry.checkId === job.checkId &&
        entry.profileVersion === job.profileVersion &&
        entry.profileDigest === job.profileDigest &&
        entry.inputsDigest === job.inputsDigest,
    );
    if (!approvedManifest) {
      throw new PostboxError(
        'FORBIDDEN',
        'approved profile manifest is not configured for verification job',
      );
    }
    if (attestation.executorRef !== approvedManifest.executorRef) {
      throw new PostboxError(
        'CONFLICT',
        'attestation executorRef does not match approved profile manifest',
      );
    }
    if (attestation.sandboxBoundaryId !== approvedManifest.isolation.sandboxBoundary) {
      throw new PostboxError(
        'CONFLICT',
        'attestation sandboxBoundaryId does not match approved profile manifest',
      );
    }
    if (job.transferKey === undefined) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'verification job transferKey is required for bundle binding',
      );
    }
    const bundle = metadata.coordination?.verificationBundles?.find(
      (entry) =>
        entry.transferKey === job.transferKey &&
        entry.scopeId === job.scopeId &&
        entry.runId === job.runId &&
        entry.stage === job.stage &&
        sameTargetIdentity(entry.target, job.target),
    );
    if (!bundle) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'coordinator-verified verification bundle record is required for transferKey',
      );
    }
    if (!timingSafeEqualHex(attestation.inputBundleDigest, bundle.bundleDigest)) {
      throw new PostboxError(
        'CONFLICT',
        'attestation inputBundleDigest does not match coordinator bundle record',
      );
    }
    return { approvedManifest, bundle };
  }

  private assertVerificationReportAuthority(
    credential: SharedCredential,
    input: Pick<
      Coordination.SharedVerificationReportInput,
      | 'runId'
      | 'sessionId'
      | 'sessionGeneration'
      | 'processInstanceId'
      | 'jobId'
      | 'generation'
      | 'leaseId'
      | 'token'
    >,
    nowMs: number,
  ) {
    const metadata = this.store.getSharedRun(this.tenantId, input.runId);
    if (!metadata || !credential.scopeIds.includes(metadata.scopeId)) {
      throw new PostboxError('NOT_FOUND', 'shared run not found for verification report');
    }
    if (metadata.reconciliation?.blocked) {
      throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
    }
    const scope = this.collaborators.scope(credential, metadata.scopeId);
    const grant = this.collaborators.grant(credential, scope);
    const session = this.collaborators.currentSession(
      credential,
      scope.scopeId,
      input.sessionId,
      input.sessionGeneration,
    );
    const run = this.store.getCrewRun(this.tenantId, input.runId);
    if (!run) {
      throw new PostboxError('NOT_FOUND', 'crew run not found for verification report');
    }
    const job = metadata.coordination?.verificationJobs?.find(
      (entry) => entry.jobId === input.jobId,
    );
    if (!job) {
      throw new PostboxError('NOT_FOUND', 'verification job not found');
    }
    if (
      !verificationGrantAllows(
        credential.verificationGrant,
        job.stage,
        job.checkId,
        job.profileDigest,
      ) ||
      !verificationGrantAllows(grant.verificationGrant, job.stage, job.checkId, job.profileDigest)
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'positive verificationGrant required on credential and pool grant',
      );
    }
    if (!session.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
      throw new PostboxError(
        'FORBIDDEN',
        'session protocolCapabilities must include verification-jobs-v1',
      );
    }
    const gen = job.generations.find((entry) => entry.generation === input.generation);
    if (
      !gen ||
      gen.leaseId !== input.leaseId ||
      gen.credentialId !== credential.id ||
      gen.userId !== credential.userId ||
      gen.poolId !== session.poolId ||
      gen.hostId !== session.hostId ||
      gen.agentId !== session.agentId ||
      gen.sessionId !== session.sessionId ||
      gen.sessionGeneration !== session.generation ||
      gen.processInstanceId !== input.processInstanceId ||
      !timingSafeEqualHex(gen.tokenHash, sha256(input.token))
    ) {
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'verification job generation owner/lease/token is not current',
      );
    }
    const isTerminalRejectedState =
      job.state === 'superseded' ||
      gen.state === 'suspect' ||
      gen.state === 'fenced' ||
      gen.state === 'expired';
    if (isTerminalRejectedState) {
      throw new PostboxError(
        'STALE_ASSIGNMENT',
        'verification job generation is suspect, fenced, expired, or superseded',
      );
    }
    if (job.latestGeneration !== gen.generation) {
      throw new PostboxError('STALE_ASSIGNMENT', 'verification job generation is no longer latest');
    }
    if (
      Date.parse(gen.leaseExpiresAt) <= nowMs ||
      Date.parse(gen.noProgressDeadlineAt) <= nowMs ||
      Date.parse(gen.continuousDeadlineAt) <= nowMs ||
      ['done', 'stopped', 'failed'].includes(run.state)
    ) {
      throw new PostboxError('STALE_ASSIGNMENT', 'verification job lease or run expired');
    }
    return { metadata, scope, grant, session, run, job, gen };
  }

  private lookupApprovedProfileManifest(job: Coordination.SharedVerificationJobRecord) {
    return this.config.approvedProfileManifests?.find(
      (entry) =>
        entry.checkId === job.checkId &&
        entry.profileVersion === job.profileVersion &&
        entry.profileDigest === job.profileDigest &&
        entry.inputsDigest === job.inputsDigest,
    );
  }

  /** Stable §3.8 execution environment identity (excludes agent/session/process/probe churn). */
  private deriveStableEnvironmentId(params: {
    hostId: string;
    poolId: string;
    sandboxBoundaryId: string;
    executorRef: string;
    profileDigest: string;
    inputsDigest: string;
  }): string {
    return deriveVerificationEnvironmentId(params);
  }

  async recoverAsync(
    bearer: string | undefined,
    input: Coordination.SharedRecoverInput,
    principal: SharedPrincipal,
  ): Promise<RecoveryResult> {
    for (let attempt = 0; attempt <= MAX_RECOVERY_SNAPSHOT_RETRIES; attempt += 1) {
      const pre = this.store.transaction(() => {
        const current = this.collaborators.authenticate(bearer);
        reject(
          current.principal.userId === principal.userId &&
            current.principal.poolId === principal.poolId,
        );
        const context = this.collaborators.boundRun(current.credential, input.runId);
        reject(current.credential.permissions.includes('operator'));
        const assignment = context.coordination.assignments.find(
          (a) => a.assignmentId === input.assignmentId,
        );
        if (assignment) {
          return {
            kind: 'ordinary' as const,
            result: this.collaborators.recover(current.credential, input),
          };
        }
        let matchedJob: Coordination.SharedVerificationJobRecord | undefined;
        let matchedGen: Coordination.SharedVerificationJobGeneration | undefined;
        for (const job of context.coordination.verificationJobs ?? []) {
          for (const gen of job.generations) {
            if (`vjob:${job.jobId}:g${gen.generation}` === input.assignmentId) {
              matchedJob = job;
              matchedGen = gen;
              break;
            }
          }
          if (matchedJob) break;
        }
        if (!matchedJob || !matchedGen) {
          throw new PostboxError('NOT_FOUND', 'assignment not found');
        }
        const existingReplay = this.store.getSharedRequest(
          this.tenantId,
          current.credential.id,
          'recover',
          input.requestId,
        );
        const crewRun = this.store.getCrewRun(this.tenantId, matchedJob.runId);
        const shouldResolveSnapshot =
          !existingReplay &&
          !context.metadata.reconciliation?.blocked &&
          crewRun !== undefined &&
          !['done', 'stopped', 'failed'].includes(crewRun.state) &&
          matchedJob.state === 'suspect' &&
          matchedGen.state === 'suspect' &&
          matchedJob.latestGeneration === matchedGen.generation;
        return {
          kind: 'vjob' as const,
          shouldResolveSnapshot,
          snapshotParams: {
            scopeId: matchedJob.scopeId,
            runId: matchedJob.runId,
            stage: matchedJob.stage,
            target: structuredClone(matchedJob.target),
            policyDigest: matchedJob.policyDigest,
          },
        };
      });
      if (pre.kind === 'ordinary') return pre.result;

      let snapshotOutcome:
        | {
            kind: 'resolved';
            snapshot: AuthoritativeStageSnapshot;
          }
        | { kind: 'obsolete' }
        | { kind: 'not_needed' } = { kind: 'not_needed' };
      if (pre.shouldResolveSnapshot) {
        try {
          snapshotOutcome = {
            kind: 'resolved',
            snapshot: await this.resolveAuthoritativeStageSnapshot(pre.snapshotParams),
          };
        } catch (error) {
          if (error instanceof VerificationGitResolutionError) {
            throw new PostboxError('DEPENDENCY_BLOCKED', error.message);
          }
          if (error instanceof VerificationTargetObsoleteError) {
            snapshotOutcome = { kind: 'obsolete' };
          } else {
            throw error;
          }
        }
      }

      try {
        return this.store.transaction<RecoveryResult>(() => {
          const current = this.collaborators.authenticate(bearer);
          reject(
            current.principal.userId === principal.userId &&
              current.principal.poolId === principal.poolId,
          );
          const context = this.collaborators.boundRun(current.credential, input.runId);
          reject(current.credential.permissions.includes('operator'));
          return this.recoverVerificationJob(current.credential, context, input, snapshotOutcome);
        });
      } catch (error) {
        if (
          error instanceof VerificationSnapshotDriftError &&
          attempt < MAX_RECOVERY_SNAPSHOT_RETRIES
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new PostboxError('CONFLICT', 'verification snapshot drifted repeatedly during recovery');
  }

  private recoverVerificationJob(
    credential: SharedCredential,
    context: SharedRunContext,
    input: Coordination.SharedRecoverInput,
    snapshotOutcome:
      | {
          kind: 'resolved';
          snapshot: AuthoritativeStageSnapshot;
        }
      | { kind: 'obsolete' }
      | { kind: 'not_needed' },
  ): SynchronousResult<RecoveryResult> {
    let matchedJob: Coordination.SharedVerificationJobRecord | undefined;
    let matchedGen: Coordination.SharedVerificationJobGeneration | undefined;
    for (const job of context.coordination.verificationJobs ?? []) {
      for (const gen of job.generations) {
        if (`vjob:${job.jobId}:g${gen.generation}` === input.assignmentId) {
          matchedJob = job;
          matchedGen = gen;
          break;
        }
      }
      if (matchedJob) break;
    }
    if (!matchedJob || !matchedGen) {
      throw new PostboxError('NOT_FOUND', 'assignment not found');
    }
    const job = matchedJob;
    const gen = matchedGen;
    return this.collaborators.replay(
      credential,
      'recover',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        const quarantine = context.coordination.quarantines.find(
          (q) =>
            q.assignmentId === input.assignmentId &&
            q.recordKind === 'verification_job' &&
            q.jobId === job.jobId &&
            q.generation === gen.generation,
        );
        if (gen.state !== 'suspect' || !quarantine) {
          throw new PostboxError(
            'STALE_ASSIGNMENT',
            'only suspect verification job generations may recover',
          );
        }
        if (
          this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision ||
          gen.leaseRevision !== input.expectedLeaseRevision
        ) {
          throw new PostboxError('STALE_REVISION', 'run/lease revision changed');
        }
        if (input.proofKind !== 'verified_stop') {
          throw new PostboxError(
            'CONFLICT',
            'verified_stop proof is required to recover a suspect verification job',
          );
        }

        // Require affirmative authoritative evidence of obsolete pins before retirement.
        // Unavailable authority, failed Git reads, transient drift, or unclassified errors
        // abort BEFORE mutating quarantine/gen/job/recoveries/replay on both stores.
        let targetCurrent = false;
        const crewRun = this.store.getCrewRun(this.tenantId, job.runId);
        const positivelyObsoleteInTx =
          Boolean(context.metadata.reconciliation?.blocked) ||
          !crewRun ||
          ['done', 'stopped', 'failed'].includes(crewRun.state) ||
          job.state !== 'suspect' ||
          job.latestGeneration !== gen.generation;
        if (positivelyObsoleteInTx) {
          targetCurrent = false;
        } else if (snapshotOutcome.kind === 'obsolete') {
          targetCurrent = false;
        } else if (snapshotOutcome.kind === 'not_needed') {
          throw new VerificationSnapshotDriftError(
            'verification recovery precondition changed before commit',
          );
        } else {
          try {
            this.validateResolvedVerificationJobSnapshot(
              context.metadata,
              context.scope,
              job,
              snapshotOutcome.snapshot,
            );
            targetCurrent = true;
          } catch (error) {
            if (error instanceof VerificationTargetObsoleteError) {
              targetCurrent = false;
            } else {
              throw error;
            }
          }
        }

        const now = this.clock.now().toISOString();
        context.coordination.quarantines = context.coordination.quarantines.filter(
          (q) => q.assignmentId !== input.assignmentId,
        );
        context.coordination.recoveries.push({
          requestId: input.requestId,
          assignmentId: input.assignmentId,
          processInstanceId: gen.processInstanceId,
          userId: credential.userId,
          proofKind: input.proofKind,
          proofEvidenceDigest: input.proofEvidenceDigest,
          at: now,
        });
        gen.state = 'fenced';
        gen.leaseRevision += 1;
        gen.updatedAt = now;
        job.eligibilityGeneration += 1;
        job.updatedAt = now;
        if (job.state === 'suspect') {
          if (job.latestGeneration === gen.generation && targetCurrent) {
            if (job.recovery.replacementsUsed < job.recovery.maxReplacements) {
              job.state = 'pending';
            } else {
              job.state = 'escalated';
              job.recovery.exhaustedEscalatedAt ??= now;
              context.metadata.ownerNeeded = true;
            }
          } else {
            job.state = 'superseded';
            this.collaborators.clearJobRecoveryEscalationMarkers(job);
            this.collaborators.reconcileVerificationOwnerNeededInTx(context.metadata);
          }
        }
        this.collaborators.syncVerificationAlertIntentsInTx(context.metadata, now, Date.parse(now));
        this.store.putSharedRun(context.metadata);
        this.collaborators.notify(context.scope.scopeId);
        return this.collaborators.status(credential, {
          contractVersion: '1.0',
          correlationId: input.correlationId,
          runId: input.runId,
        });
      },
    );
  }

  private assertVerificationSessionBase(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    sessionGeneration: number,
  ) {
    if (!credential.scopeIds.includes(scopeId)) {
      throw new PostboxError('FORBIDDEN', 'credential is not authorized for requested scope');
    }
    const scope = this.collaborators.scope(credential, scopeId);
    const grant = this.collaborators.grant(credential, scope);
    const session = this.collaborators.currentSession(
      credential,
      scope.scopeId,
      sessionId,
      sessionGeneration,
    );
    if (!session.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
      throw new PostboxError(
        'FORBIDDEN',
        'session protocolCapabilities must include verification-jobs-v1',
      );
    }
    if (
      credential.verificationGrant?.enabled !== true ||
      grant.verificationGrant?.enabled !== true
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'positive verificationGrant required on credential and pool grant',
      );
    }
    return { scope, grant, session };
  }

  checkVerificationJobEligibility(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    grant: SharedGrantRecord,
    credential: SharedCredential,
    session: SharedSessionRecord,
    job: Coordination.SharedVerificationJobRecord,
    nowMs: number,
  ):
    | {
        ok: true;
        probeDigest: string;
        environmentId: string;
        repairedByProof?: Coordination.SharedEnvironmentRepairProof;
      }
    | { ok: false; code: 'FORBIDDEN' | 'DEPENDENCY_BLOCKED'; reason: string } {
    if (metadata.reconciliation?.blocked) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'repository execution is quarantined',
      };
    }
    const run = this.store.getCrewRun(this.tenantId, job.runId);
    if (!run || ['done', 'stopped', 'failed'].includes(run.state)) {
      return {
        ok: false,
        code: 'DEPENDENCY_BLOCKED',
        reason: 'verification job run is terminal or missing',
      };
    }
    if (
      !verificationGrantAllows(
        credential.verificationGrant,
        job.stage,
        job.checkId,
        job.profileDigest,
      ) ||
      !verificationGrantAllows(grant.verificationGrant, job.stage, job.checkId, job.profileDigest)
    ) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'verificationGrant does not authorize job stage/checkId/profileDigest',
      };
    }
    const approvedManifest = this.lookupApprovedProfileManifest(job);
    if (!approvedManifest) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'approved profile manifest is not configured for verification job',
      };
    }
    const verifierKey = this.config.verifierKeys?.find(
      (entry) =>
        entry.tenantId === this.tenantId &&
        entry.scopeId === scope.scopeId &&
        entry.poolId === session.poolId &&
        entry.hostId === session.hostId &&
        entry.revokedAt === null &&
        Date.parse(entry.expiresAt) > nowMs &&
        entry.allowedProfileDigests.includes(job.profileDigest) &&
        entry.allowedSandboxBoundaryIds.includes(approvedManifest.isolation.sandboxBoundary),
    );
    if (!verifierKey) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        reason: 'trusted verifier key is not configured for host/profile/boundary',
      };
    }
    const pin = metadata.effectiveVerificationPolicy?.checks?.[job.checkId];
    if (
      !metadata.effectiveVerificationPolicy ||
      !pin ||
      pin.profileVersion !== job.profileVersion ||
      pin.profileDigest !== job.profileDigest ||
      (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest)
    ) {
      return {
        ok: false,
        code: 'DEPENDENCY_BLOCKED',
        reason: 'effective verification policy pin does not match verification job',
      };
    }
    const environmentId = this.deriveStableEnvironmentId({
      hostId: session.hostId,
      poolId: session.poolId,
      sandboxBoundaryId: approvedManifest.isolation.sandboxBoundary,
      executorRef: approvedManifest.executorRef,
      profileDigest: job.profileDigest,
      inputsDigest: job.inputsDigest,
    });
    // Build a read-only B4 policy overlay binding authoritative job/manifest inputsDigest
    // and normalized requiredCapabilities without mutating metadata.effectiveVerificationPolicy.
    const requiredCapabilities = [
      ...new Set([...(pin.requiredCapabilities ?? []), ...approvedManifest.requiredCapabilities]),
    ].sort();
    const b4Policy: EffectiveVerificationPolicy = {
      ...metadata.effectiveVerificationPolicy,
      checks: {
        ...metadata.effectiveVerificationPolicy.checks,
        [job.checkId]: {
          ...pin,
          inputsDigest: job.inputsDigest,
          requiredCapabilities,
        },
      },
    };
    const readiness = evaluateVerificationReadinessEligibility({
      scopeId: scope.scopeId,
      stage: job.stage,
      policy: b4Policy,
      requiredChecks: [job.checkId],
      session,
      grantCapabilities: grant.capabilities,
      credentialCapabilities: credential.capabilities,
      nowMs,
      requireNotDraining: true,
      requireAuthorityLists: true,
    });
    if (!readiness.eligible) {
      return {
        ok: false,
        code: 'DEPENDENCY_BLOCKED',
        reason: `session lacks fresh matching readiness offer (${readiness.status})`,
      };
    }
    const offer = session.readiness?.find((entry) => entry.checkId === job.checkId);
    if (!offer || offer.inputsDigest !== job.inputsDigest) {
      return {
        ok: false,
        code: 'DEPENDENCY_BLOCKED',
        reason: 'session readiness offer missing or inputsDigest mismatch for verification job',
      };
    }
    const offerProbedAtMs = parseStrictIsoTimestampMs(offer.probedAt);
    const failureCheck = isEnvironmentBlockedByFailure({
      failedEnvironments: job.recovery.failedEnvironments,
      environmentId,
      repairs: scope.environmentRepairs,
      offerProbedAtMs,
    });
    if (failureCheck.blocked) {
      return {
        ok: false,
        code: 'DEPENDENCY_BLOCKED',
        reason:
          failureCheck.reason === 'missing_fresh_probe_after_repair'
            ? 'repaired environment requires a fresh ready probe strictly after repairedAt'
            : 'environment previously failed this verification job without repair proof',
      };
    }
    return {
      ok: true,
      probeDigest: offer.probeDigest,
      environmentId,
      ...(failureCheck.repairedByProof ? { repairedByProof: failureCheck.repairedByProof } : {}),
    };
  }

  async verificationInboxAsync(
    bearer: string | undefined,
    input: Coordination.SharedVerificationInboxInput,
    principal: SharedPrincipal,
  ): Promise<Coordination.SharedVerificationInboxView> {
    const pre = this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const { scope, grant, session } = this.assertVerificationSessionBase(
        current.credential,
        input.scopeId,
        input.sessionId,
        input.sessionGeneration,
      );
      const nowMs = this.clock.now().getTime();
      const candidates: Array<{
        createdAt: string;
        runId: string;
        jobId: string;
        snapshotKey: string;
        snapshotParams: {
          scopeId: string;
          runId: string;
          stage: VerificationStage;
          target: Coordination.VerificationTargetIdentity;
          policyDigest: string;
        };
      }> = [];
      for (const metadata of this.store.listSharedRuns(this.tenantId)) {
        if (metadata.scopeId !== scope.scopeId) continue;
        if (input.runId !== undefined && metadata.runId !== input.runId) continue;
        if (metadata.reconciliation?.blocked) continue;
        const crewRun = this.store.getCrewRun(this.tenantId, metadata.runId);
        if (!crewRun || ['done', 'stopped', 'failed'].includes(crewRun.state)) continue;
        for (const job of metadata.coordination?.verificationJobs ?? []) {
          if (job.state !== 'pending') continue;
          const elig = this.checkVerificationJobEligibility(
            metadata,
            scope,
            grant,
            current.credential,
            session,
            job,
            nowMs,
          );
          if (!elig.ok) continue;
          const snapshotParams = {
            scopeId: job.scopeId,
            runId: job.runId,
            stage: job.stage,
            target: structuredClone(job.target),
            policyDigest: job.policyDigest,
          };
          candidates.push({
            createdAt: job.createdAt,
            runId: metadata.runId,
            jobId: job.jobId,
            snapshotKey: canonicalCrewPayload(snapshotParams),
            snapshotParams,
          });
        }
      }
      candidates.sort((a, b) =>
        a.createdAt < b.createdAt
          ? -1
          : a.createdAt > b.createdAt
            ? 1
            : a.runId < b.runId
              ? -1
              : a.runId > b.runId
                ? 1
                : a.jobId < b.jobId
                  ? -1
                  : a.jobId > b.jobId
                    ? 1
                    : 0,
      );
      return { scopeId: scope.scopeId, candidates };
    });

    const snapshots = new Map<string, AuthoritativeStageSnapshot | undefined>();
    for (const candidate of pre.candidates) {
      if (snapshots.has(candidate.snapshotKey)) continue;
      try {
        snapshots.set(
          candidate.snapshotKey,
          await this.resolveAuthoritativeStageSnapshot(candidate.snapshotParams),
        );
      } catch (error) {
        if (!(error instanceof PostboxError)) throw error;
        snapshots.set(candidate.snapshotKey, undefined);
      }
    }

    return this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const { scope, grant, session } = this.assertVerificationSessionBase(
        current.credential,
        input.scopeId,
        input.sessionId,
        input.sessionGeneration,
      );
      const nowMs = this.clock.now().getTime();
      const items: Coordination.SharedVerificationInboxItem[] = [];
      for (const candidate of pre.candidates) {
        const snapshot = snapshots.get(candidate.snapshotKey);
        if (!snapshot) continue;
        const metadata = this.store.getSharedRun(this.tenantId, candidate.runId);
        if (!metadata || metadata.scopeId !== scope.scopeId) continue;
        if (metadata.reconciliation?.blocked) continue;
        const crewRun = this.store.getCrewRun(this.tenantId, metadata.runId);
        if (!crewRun || ['done', 'stopped', 'failed'].includes(crewRun.state)) continue;
        const job = metadata.coordination?.verificationJobs?.find(
          (entry) => entry.jobId === candidate.jobId,
        );
        if (!job || job.state !== 'pending') continue;
        const elig = this.checkVerificationJobEligibility(
          metadata,
          scope,
          grant,
          current.credential,
          session,
          job,
          nowMs,
        );
        if (!elig.ok) continue;
        try {
          this.validateResolvedVerificationJobSnapshot(metadata, scope, job, snapshot);
        } catch (error) {
          if (!(error instanceof PostboxError)) throw error;
          continue;
        }
        items.push({
          jobId: job.jobId,
          runId: job.runId,
          scopeId: job.scopeId,
          stage: job.stage,
          target: structuredClone(job.target),
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          inputDigest: job.inputDigest,
          requiredChecksDigest: job.requiredChecksDigest,
          eligibilityGeneration: job.eligibilityGeneration,
          state: job.state,
          ...(job.transferKey !== undefined ? { transferKey: job.transferKey } : {}),
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
        });
        if (items.length >= VERIFICATION_INBOX_MAX_ITEMS) break;
      }
      return { scopeId: scope.scopeId, items };
    });
  }

  async verificationClaim(
    bearer: string | undefined,
    input: Coordination.SharedVerificationClaimInput,
    principal: SharedPrincipal,
  ): Promise<Coordination.SharedVerificationClaimView> {
    const preAuth = this.collaborators.authenticate(bearer);
    reject(
      preAuth.principal.userId === principal.userId &&
        preAuth.principal.poolId === principal.poolId,
    );
    const preBase = this.assertVerificationSessionBase(
      preAuth.credential,
      input.scopeId,
      input.sessionId,
      input.sessionGeneration,
    );
    const preMetadata = this.store.getSharedRun(this.tenantId, input.runId);
    if (
      !preMetadata ||
      preMetadata.scopeId !== preBase.scope.scopeId ||
      !preMetadata.coordination
    ) {
      throw new PostboxError('NOT_FOUND', 'shared run not found for verification claim');
    }
    const preJob = preMetadata.coordination.verificationJobs?.find(
      (entry) => entry.jobId === input.jobId,
    );
    if (!preJob) {
      throw new PostboxError('NOT_FOUND', 'verification job not found');
    }
    const preElig = this.checkVerificationJobEligibility(
      preMetadata,
      preBase.scope,
      preBase.grant,
      preAuth.credential,
      preBase.session,
      preJob,
      this.clock.now().getTime(),
    );
    if (!preElig.ok) {
      throw new PostboxError(preElig.code, preElig.reason);
    }
    const preReplay = this.store.getSharedRequest(
      this.tenantId,
      preAuth.credential.id,
      'verification_claim',
      input.requestId,
    );
    if (!preReplay) {
      if (preJob.state === 'superseded' || preJob.state === 'suspect') {
        throw new PostboxError('STALE_ASSIGNMENT', 'verification job is not claimable');
      }
      if (preJob.state !== 'pending') {
        throw new PostboxError('CONFLICT', 'verification job is not pending');
      }
      if (preJob.eligibilityGeneration !== input.expectedEligibilityGeneration) {
        throw new PostboxError(
          'STALE_ASSIGNMENT',
          'verification job eligibility generation is stale',
        );
      }
    }

    const snapshot = await this.resolveAuthoritativeStageSnapshot({
      scopeId: preJob.scopeId,
      runId: preJob.runId,
      stage: preJob.stage,
      target: preJob.target,
      policyDigest: preJob.policyDigest,
    });

    return this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const nowDate = this.clock.now();
      const nowMs = nowDate.getTime();
      const now = nowDate.toISOString();
      const { scope, grant, session } = this.assertVerificationSessionBase(
        current.credential,
        input.scopeId,
        input.sessionId,
        input.sessionGeneration,
      );
      const metadata = this.store.getSharedRun(this.tenantId, input.runId);
      if (!metadata || metadata.scopeId !== scope.scopeId || !metadata.coordination) {
        throw new PostboxError('NOT_FOUND', 'shared run not found for verification claim');
      }
      const job = metadata.coordination.verificationJobs?.find(
        (entry) => entry.jobId === input.jobId,
      );
      if (!job) {
        throw new PostboxError('NOT_FOUND', 'verification job not found');
      }
      const elig = this.checkVerificationJobEligibility(
        metadata,
        scope,
        grant,
        current.credential,
        session,
        job,
        nowMs,
      );
      if (!elig.ok) {
        throw new PostboxError(elig.code, elig.reason);
      }
      const { environmentId } = elig;

      // Recheck current C1a/C1b pins against authoritative snapshot inside the transaction.
      this.validateResolvedVerificationJobSnapshot(
        metadata,
        scope,
        {
          scopeId: job.scopeId,
          runId: job.runId,
          stage: job.stage,
          target: job.target,
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          requiredChecksDigest: job.requiredChecksDigest,
        },
        snapshot,
      );

      // Durable scoped sealed replay (026 FR-008): verify current authority/owner/fence before opening.
      const existingReplay = this.store.getSharedRequest(
        this.tenantId,
        current.credential.id,
        'verification_claim',
        input.requestId,
      );
      if (existingReplay) {
        const fingerprint = sha256(
          canonicalCrewPayload({
            userId: current.credential.userId,
            poolId: current.credential.poolId,
            input: { ...input, scopeId: scope.scopeId },
          }),
        );
        if (existingReplay.fingerprint !== fingerprint) {
          throw new PostboxError('CONFLICT', 'request ID reused with changed payload');
        }
        const replayed = this.collaborators.openReplay<Coordination.SharedVerificationClaimView>(
          existingReplay.response,
        );
        const replayedGen = job.generations.find(
          (entry) => entry.generation === replayed.generation,
        );
        if (
          job.state !== 'leased' ||
          job.latestGeneration !== replayed.generation ||
          !replayedGen ||
          replayedGen.state !== 'active' ||
          replayedGen.leaseId !== replayed.leaseId ||
          replayedGen.credentialId !== current.credential.id ||
          replayedGen.userId !== current.credential.userId ||
          replayedGen.sessionId !== session.sessionId ||
          replayedGen.sessionGeneration !== session.generation ||
          replayedGen.environmentId !== environmentId ||
          Date.parse(replayedGen.leaseExpiresAt) <= nowMs ||
          Date.parse(replayedGen.noProgressDeadlineAt) <= nowMs ||
          Date.parse(replayedGen.continuousDeadlineAt) <= nowMs
        ) {
          throw new PostboxError(
            'STALE_ASSIGNMENT',
            'verification claim replay is no longer active or current',
          );
        }
        return replayed;
      }

      return this.collaborators.replay(
        current.credential,
        'verification_claim',
        { ...input, scopeId: scope.scopeId },
        () => {
          if (job.state === 'superseded' || job.state === 'suspect') {
            throw new PostboxError('STALE_ASSIGNMENT', 'verification job is not claimable');
          }
          if (job.state !== 'pending') {
            throw new PostboxError('CONFLICT', 'verification job is not pending');
          }
          if (job.eligibilityGeneration !== input.expectedEligibilityGeneration) {
            throw new PostboxError(
              'STALE_ASSIGNMENT',
              'verification job eligibility generation is stale',
            );
          }
          if (
            job.generations.some((entry) => entry.state === 'active' || entry.state === 'suspect')
          ) {
            throw new PostboxError(
              'CONFLICT',
              'verification job already has an active or suspect generation',
            );
          }

          // Shared capacity accounting across both assignments and verification jobs.
          if (
            this.collaborators.heldCapacityUnits({ poolId: session.poolId }) >=
              Math.min(grant.maxConcurrent, current.credential.maxConcurrent) ||
            this.collaborators.heldCapacityUnits({
              poolId: session.poolId,
              hostId: session.hostId,
            }) >= session.maxConcurrent ||
            this.collaborators.heldCapacityUnits({ runId: metadata.runId }) >= scope.maxConcurrent
          ) {
            throw new PostboxError('CAPACITY_EXCEEDED', 'pool, host or run capacity unavailable');
          }

          // If a workspaceId is requested, enforce grant ownership, exclusivity, and quarantine blocks.
          if (input.workspaceId !== undefined) {
            const wsAllowed =
              session.workspaceIds.includes(input.workspaceId) &&
              grant.workspaces.some(
                (w) => w.id === input.workspaceId && w.repositoryId === scope.repositoryId,
              );
            if (!wsAllowed) {
              throw new PostboxError(
                'FORBIDDEN',
                'requested verification workspace is not granted',
              );
            }
            const runs = this.store.listSharedRuns(this.tenantId);
            const heldAssign = runs
              .flatMap((r) => r.coordination?.assignments ?? [])
              .some(
                (a) =>
                  this.collaborators.held(a) &&
                  a.poolId === session.poolId &&
                  a.hostId === session.hostId &&
                  a.workspaceId === input.workspaceId,
              );
            const heldVjob = this.collaborators
              .heldVerificationGenerations()
              .some(
                ({ gen }) =>
                  gen.poolId === session.poolId &&
                  gen.hostId === session.hostId &&
                  gen.workspaceId === input.workspaceId,
              );
            const quarantined = runs
              .flatMap((r) => r.coordination?.quarantines ?? [])
              .some(
                (q) =>
                  q.poolId === session.poolId &&
                  q.hostId === session.hostId &&
                  q.workspaceId === input.workspaceId,
              );
            if (heldAssign || heldVjob || quarantined) {
              throw new PostboxError(
                'CAPACITY_EXCEEDED',
                'requested verification workspace is unavailable',
              );
            }
          }

          const token = randomBytes(32).toString('base64url');
          const claimNonce = randomBytes(32).toString('base64url');
          const leaseId = `vlease-${newId()}`;
          const nextGeneration = job.latestGeneration + 1;
          const noProgressDeadlineAt = new Date(
            nowMs + (this.config.leasePolicy?.noProgressMs ?? 900_000),
          ).toISOString();
          const continuousDeadlineAt = new Date(
            nowMs + (this.config.leasePolicy?.continuousMs ?? 14_400_000),
          ).toISOString();
          const leaseExpiresAt = new Date(
            Math.min(
              nowMs + 60_000,
              Date.parse(noProgressDeadlineAt),
              Date.parse(continuousDeadlineAt),
            ),
          ).toISOString();
          const renewBy = new Date(
            Math.min(nowMs + 20_000, Date.parse(leaseExpiresAt)),
          ).toISOString();
          const attemptFingerprint = sha256(
            canonicalCrewPayload({
              jobId: job.jobId,
              generation: nextGeneration,
              environmentId,
              probeDigest: elig.probeDigest,
              poolId: session.poolId,
              hostId: session.hostId,
              agentId: session.agentId,
              processInstanceId: input.processInstanceId,
            }),
          );
          const generation: Coordination.SharedVerificationJobGeneration = {
            generation: nextGeneration,
            leaseId,
            credentialId: current.credential.id,
            userId: current.credential.userId,
            poolId: session.poolId,
            hostId: session.hostId,
            agentId: session.agentId,
            sessionId: session.sessionId,
            sessionGeneration: session.generation,
            processInstanceId: input.processInstanceId,
            ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
            tokenHash: sha256(token),
            claimNonceHash: sha256(claimNonce),
            leaseRevision: 0,
            renewSequence: 0,
            leaseExpiresAt,
            renewBy,
            noProgressDeadlineAt,
            continuousDeadlineAt,
            probeDigest: elig.probeDigest,
            environmentId,
            attemptFingerprint,
            state: 'active',
            createdAt: now,
            updatedAt: now,
          };
          job.generations.push(generation);
          job.latestGeneration = nextGeneration;
          job.state = 'leased';
          job.updatedAt = now;
          this.store.putSharedRun(metadata);
          this.collaborators.notify(scope.scopeId);

          return {
            jobId: job.jobId,
            runId: job.runId,
            scopeId: job.scopeId,
            stage: job.stage,
            target: structuredClone(job.target),
            checkId: job.checkId,
            profileVersion: job.profileVersion,
            profileDigest: job.profileDigest,
            policyDigest: job.policyDigest,
            inputsDigest: job.inputsDigest,
            inputDigest: job.inputDigest,
            requiredChecksDigest: job.requiredChecksDigest,
            ...(job.transferKey !== undefined ? { transferKey: job.transferKey } : {}),
            generation: nextGeneration,
            eligibilityGeneration: job.eligibilityGeneration,
            leaseId,
            token,
            claimNonce,
            environmentId,
            probeDigest: elig.probeDigest,
            ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
            processInstanceId: input.processInstanceId,
            leaseRevision: 0,
            renewSequence: 0,
            leaseExpiresAt,
            renewBy,
            noProgressDeadlineAt,
            continuousDeadlineAt,
            state: job.state,
            generationState: generation.state,
            createdAt: now,
          };
        },
      );
    });
  }

  async verificationRenew(
    bearer: string | undefined,
    input: Coordination.SharedVerificationRenewInput,
    principal: SharedPrincipal,
  ): Promise<Coordination.SharedVerificationRenewView> {
    const preAuth = this.collaborators.authenticate(bearer);
    reject(
      preAuth.principal.userId === principal.userId &&
        preAuth.principal.poolId === principal.poolId,
    );
    const preNowMs = this.clock.now().getTime();
    const pre = this.assertVerificationReportAuthority(preAuth.credential, input, preNowMs);
    const preElig = this.checkVerificationJobEligibility(
      pre.metadata,
      pre.scope,
      pre.grant,
      preAuth.credential,
      pre.session,
      pre.job,
      preNowMs,
    );
    if (!preElig.ok) {
      throw new PostboxError(preElig.code, preElig.reason);
    }
    if (preElig.environmentId !== pre.gen.environmentId) {
      throw new PostboxError('CONFLICT', 'verification session environmentId does not match lease');
    }

    const snapshot = await this.resolveAuthoritativeStageSnapshot({
      scopeId: pre.job.scopeId,
      runId: pre.job.runId,
      stage: pre.job.stage,
      target: pre.job.target,
      policyDigest: pre.job.policyDigest,
    });

    return this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const nowDate = this.clock.now();
      const nowMs = nowDate.getTime();
      const now = nowDate.toISOString();
      const { metadata, scope, grant, session, job, gen } = this.assertVerificationReportAuthority(
        current.credential,
        input,
        nowMs,
      );
      const elig = this.checkVerificationJobEligibility(
        metadata,
        scope,
        grant,
        current.credential,
        session,
        job,
        nowMs,
      );
      if (!elig.ok) {
        throw new PostboxError(elig.code, elig.reason);
      }
      if (elig.environmentId !== gen.environmentId) {
        throw new PostboxError(
          'CONFLICT',
          'verification session environmentId does not match lease',
        );
      }
      if (job.state !== 'leased' || gen.state !== 'active') {
        throw new PostboxError('STALE_ASSIGNMENT', 'verification job generation is not active');
      }
      this.validateResolvedVerificationJobSnapshot(
        metadata,
        scope,
        {
          scopeId: job.scopeId,
          runId: job.runId,
          stage: job.stage,
          target: job.target,
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          requiredChecksDigest: job.requiredChecksDigest,
        },
        snapshot,
      );
      return this.collaborators.replay(
        current.credential,
        'verification_renew',
        { ...input, scopeId: scope.scopeId },
        () => {
          if (
            input.expectedLeaseRevision !== gen.leaseRevision ||
            input.renewSequence !== gen.renewSequence + 1
          ) {
            throw new PostboxError(
              'STALE_REVISION',
              'verification lease revision/sequence changed',
            );
          }
          gen.leaseRevision += 1;
          gen.renewSequence = input.renewSequence;
          gen.leaseExpiresAt = new Date(
            Math.min(
              nowMs + 60_000,
              Date.parse(gen.noProgressDeadlineAt),
              Date.parse(gen.continuousDeadlineAt),
            ),
          ).toISOString();
          gen.renewBy = new Date(
            Math.min(nowMs + 20_000, Date.parse(gen.leaseExpiresAt)),
          ).toISOString();
          gen.updatedAt = now;
          job.updatedAt = now;
          this.store.putSharedRun(metadata);

          return {
            jobId: job.jobId,
            runId: job.runId,
            scopeId: job.scopeId,
            generation: gen.generation,
            leaseId: gen.leaseId,
            processInstanceId: gen.processInstanceId,
            leaseRevision: gen.leaseRevision,
            renewSequence: gen.renewSequence,
            leaseExpiresAt: gen.leaseExpiresAt,
            renewBy: gen.renewBy,
            noProgressDeadlineAt: gen.noProgressDeadlineAt,
            continuousDeadlineAt: gen.continuousDeadlineAt,
            sessionExpiresAt: session.expiresAt,
            state: gen.state,
          };
        },
      );
    });
  }

  async reportVerification(
    bearer: string | undefined,
    input: Coordination.SharedVerificationReportInput,
    principal: SharedPrincipal,
  ): Promise<Coordination.SharedVerificationReportView> {
    const preAuth = this.collaborators.authenticate(bearer);
    reject(
      preAuth.principal.userId === principal.userId &&
        preAuth.principal.poolId === principal.poolId,
    );
    const preNowMs = this.clock.now().getTime();
    const pre = this.assertVerificationReportAuthority(preAuth.credential, input, preNowMs);
    const closedStatesPre = new Set<Coordination.VerificationJobGenerationState>([
      'passed',
      'assertion_failed',
      'unavailable',
      'unknown',
    ]);
    const isNoExecNegative =
      (input.reprobe.status === 'unavailable' && input.result.outcome === 'unavailable') ||
      (input.reprobe.status === 'unknown' && input.result.outcome === 'unknown');
    const isClosedPre =
      closedStatesPre.has(pre.gen.state) && pre.job.acceptedGeneration === pre.gen.generation;
    if (!isClosedPre && !isNoExecNegative) {
      const preElig = this.checkVerificationJobEligibility(
        pre.metadata,
        pre.scope,
        pre.grant,
        preAuth.credential,
        pre.session,
        pre.job,
        preNowMs,
      );
      if (!preElig.ok) {
        throw new PostboxError(preElig.code, preElig.reason);
      }
      if (preElig.environmentId !== pre.gen.environmentId) {
        throw new PostboxError(
          'CONFLICT',
          'verification session environmentId does not match leased generation',
        );
      }
    }

    // Resolve authoritative C1a/C1b stage snapshot OUTSIDE the synchronous store transaction.
    const snapshot = await this.resolveAuthoritativeStageSnapshot({
      scopeId: pre.job.scopeId,
      runId: pre.job.runId,
      stage: pre.job.stage,
      target: pre.job.target,
      policyDigest: pre.job.policyDigest,
    });

    return this.store.transaction(() => {
      const current = this.collaborators.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      const nowDate = this.clock.now();
      const nowMs = nowDate.getTime();
      const now = nowDate.toISOString();
      const { metadata, scope, grant, session, job, gen } = this.assertVerificationReportAuthority(
        current.credential,
        input,
        nowMs,
      );

      // Drift recheck against the C1a/C1b snapshot (current stage authority, source, Git, policy, requiredChecksDigest).
      this.validateResolvedVerificationJobSnapshot(
        metadata,
        scope,
        {
          scopeId: job.scopeId,
          runId: job.runId,
          stage: job.stage,
          target: job.target,
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          requiredChecksDigest: job.requiredChecksDigest,
        },
        snapshot,
      );

      const incomingReportDigest = computeVerificationReportDigest(input);
      const nonceHash = sha256(input.attestation.nonce);
      const closedGenStates = new Set<Coordination.VerificationJobGenerationState>([
        'passed',
        'assertion_failed',
        'unavailable',
        'unknown',
      ]);

      // Exact job & target coordinate pinning.
      const { result, reprobe, attestation, evidence } = input;
      if (
        result.stage !== job.stage ||
        !sameTargetIdentity(result.target, job.target) ||
        result.checkId !== job.checkId ||
        result.profileVersion !== job.profileVersion ||
        result.profileDigest !== job.profileDigest ||
        result.policyDigest !== job.policyDigest ||
        result.inputDigest !== job.inputDigest ||
        result.requiredChecksDigest !== job.requiredChecksDigest ||
        result.assignmentGeneration !== gen.generation
      ) {
        throw new PostboxError(
          'CONFLICT',
          'verification report result coordinates do not match leased job',
        );
      }

      // Independent coordinator lookup for approved manifest, required boundary, and expected bundle digest.
      const { approvedManifest } = this.lookupApprovedExecutionPins(metadata, job, attestation);

      // Non-circular claim nonce binding.
      if (!timingSafeEqualHex(nonceHash, gen.claimNonceHash)) {
        throw new PostboxError('FORBIDDEN', 'invalid verification claim nonce');
      }

      // Operator-provisioned Ed25519 verifier key registry lookup (fail closed).
      const verifierKey = this.config.verifierKeys?.find(
        (entry) =>
          entry.keyId === attestation.keyId &&
          entry.tenantId === this.tenantId &&
          entry.scopeId === scope.scopeId &&
          entry.poolId === gen.poolId &&
          entry.hostId === gen.hostId &&
          entry.revokedAt === null &&
          Date.parse(entry.expiresAt) > nowMs &&
          entry.allowedProfileDigests.includes(job.profileDigest) &&
          entry.allowedSandboxBoundaryIds.includes(approvedManifest.isolation.sandboxBoundary),
      );
      if (!verifierKey) {
        throw new PostboxError('FORBIDDEN', 'untrusted or unauthorized verifier key');
      }

      if (attestation.environmentId !== gen.environmentId) {
        throw new PostboxError(
          'CONFLICT',
          'attestation environmentId does not match leased generation',
        );
      }

      // Ed25519 signature verification over canonical attestation payload.
      const attestationPayload = buildVerificationAttestationPayload({
        jobId: job.jobId,
        generation: gen.generation,
        leaseId: gen.leaseId,
        nonce: attestation.nonce,
        result,
        inputsDigest: job.inputsDigest,
        inputBundleDigest: attestation.inputBundleDigest,
        reprobe,
        executorRef: attestation.executorRef,
        sandboxBoundaryId: attestation.sandboxBoundaryId,
        environmentId: attestation.environmentId,
        evidenceBundleDigest: attestation.evidenceBundleDigest,
        issuedAt: attestation.issuedAt,
      });
      const canonicalAttestation = canonicalCrewPayload(attestationPayload);
      const expectedAttestationDigest = sha256(canonicalAttestation);
      if (
        attestation.algorithm !== 'ed25519' ||
        !timingSafeEqualHex(attestation.attestationDigest, expectedAttestationDigest) ||
        !verifyEd25519AttestationSignature(
          verifierKey.publicKey,
          canonicalAttestation,
          attestation.signature,
        )
      ) {
        throw new PostboxError('FORBIDDEN', 'invalid verification attestation signature');
      }

      // Exact authorized replay for an already-closed generation (AFTER authority, deadlines,
      // latestGeneration, snapshot, manifest, bundle, key, and signature checks).
      if (
        closedGenStates.has(gen.state) &&
        job.acceptedGeneration === gen.generation &&
        job.acceptedReportDigest !== undefined &&
        job.acceptedResult !== undefined &&
        job.acceptedAttestation !== undefined
      ) {
        if (
          !timingSafeEqualHex(nonceHash, job.acceptedAttestation.nonceHash) ||
          !timingSafeEqualHex(incomingReportDigest, job.acceptedReportDigest) ||
          attestation.keyId !== job.acceptedAttestation.keyId ||
          attestation.attestationDigest !== job.acceptedAttestation.attestationDigest ||
          attestation.signature !== job.acceptedAttestation.signature ||
          attestation.reprobeReceiptDigest !== job.acceptedAttestation.reprobeReceiptDigest ||
          attestation.evidenceBundleDigest !== job.acceptedAttestation.evidenceBundleDigest
        ) {
          throw new PostboxError(
            'CONFLICT',
            'conflicting verification report replay for closed generation',
          );
        }
        const retained = metadata.coordination?.verificationEvidence?.find(
          (entry) =>
            entry.evidenceRef === job.acceptedEvidenceRef &&
            entry.jobId === job.jobId &&
            entry.generation === gen.generation &&
            timingSafeEqualHex(entry.evidenceDigest, job.acceptedResult!.evidenceDigest),
        );
        if (!retained) {
          throw new PostboxError(
            'CONFLICT',
            'retained evidence manifest missing for acceptedEvidenceRef',
          );
        }
        return {
          jobId: job.jobId,
          runId: job.runId,
          scopeId: job.scopeId,
          generation: gen.generation,
          state: job.state,
          generationState: gen.state,
          acceptedResult: structuredClone(job.acceptedResult),
          acceptedAttestation: structuredClone(job.acceptedAttestation),
          acceptedReportDigest: job.acceptedReportDigest,
          ...(job.acceptedEvidenceRef !== undefined
            ? { acceptedEvidenceRef: job.acceptedEvidenceRef }
            : {}),
          acceptedGeneration: job.acceptedGeneration,
          ...(job.acceptedAt !== undefined ? { acceptedAt: job.acceptedAt } : {}),
          outcome: job.acceptedResult.outcome,
          reason: job.acceptedResult.reason,
          replayed: true,
        };
      }

      if (job.state !== 'leased' || gen.state !== 'active') {
        throw new PostboxError('STALE_ASSIGNMENT', 'verification job generation is not active');
      }

      // Live B4 readiness recheck inside the transaction (after Git reads) for executed results.
      let executedRepairedByProof: Coordination.SharedEnvironmentRepairProof | undefined;
      if (!isNoExecNegative) {
        const elig = this.checkVerificationJobEligibility(
          metadata,
          scope,
          grant,
          current.credential,
          session,
          job,
          nowMs,
        );
        if (!elig.ok) {
          throw new PostboxError(elig.code, elig.reason);
        }
        if (elig.environmentId !== gen.environmentId) {
          throw new PostboxError(
            'CONFLICT',
            'verification session environmentId does not match leased generation',
          );
        }
        executedRepairedByProof = elig.repairedByProof;
      }

      // Reprobe receipt digest & freshness checks.
      const expectedReprobeDigest = computeVerificationReprobeReceiptDigest(reprobe);
      if (
        !timingSafeEqualHex(reprobe.receiptDigest, expectedReprobeDigest) ||
        !timingSafeEqualHex(reprobe.receiptDigest, attestation.reprobeReceiptDigest)
      ) {
        throw new PostboxError('CONFLICT', 'reprobe receipt digest mismatch');
      }
      const reprobedAtMs = parseStrictIsoTimestampMs(reprobe.probedAt);
      const reprobeExpiresAtMs = parseStrictIsoTimestampMs(reprobe.expiresAt);
      const issuedAtMs = parseStrictIsoTimestampMs(attestation.issuedAt);
      const genCreatedAtMs = parseStrictIsoTimestampMs(gen.createdAt);
      if (
        genCreatedAtMs === null ||
        reprobedAtMs === null ||
        reprobeExpiresAtMs === null ||
        reprobedAtMs < genCreatedAtMs ||
        reprobedAtMs > nowMs + MAX_READINESS_CLOCK_SKEW_MS ||
        reprobeExpiresAtMs <= reprobedAtMs ||
        reprobeExpiresAtMs - reprobedAtMs > MAX_READINESS_TTL_MS ||
        reprobeExpiresAtMs <= nowMs
      ) {
        throw new PostboxError('CONFLICT', 'reprobe receipt is stale, invalid, or expired');
      }
      if (executedRepairedByProof) {
        const repairedAtMs = parseStrictIsoTimestampMs(executedRepairedByProof.repairedAt);
        if (repairedAtMs === null || reprobedAtMs <= repairedAtMs) {
          throw new PostboxError(
            'CONFLICT',
            'reprobe receipt must be strictly newer than environment repair proof',
          );
        }
      }
      if (
        issuedAtMs === null ||
        issuedAtMs < reprobedAtMs ||
        issuedAtMs > nowMs + MAX_READINESS_CLOCK_SKEW_MS
      ) {
        throw new PostboxError(
          'CONFLICT',
          'verification attestation issuedAt is invalid or out of sequence',
        );
      }

      // Evidence manifest digest + expectedEvidence verification.
      const computedEvidenceDigest = computeVerificationEvidenceDigest(evidence);
      if (
        !timingSafeEqualHex(computedEvidenceDigest, result.evidenceDigest) ||
        !timingSafeEqualHex(computedEvidenceDigest, attestation.evidenceBundleDigest)
      ) {
        throw new PostboxError('CONFLICT', 'evidence manifest digest mismatch');
      }
      if (result.outcome === 'pass') {
        this.assertApprovedManifestEvidence(approvedManifest.expectedEvidence, evidence);
      }

      // Strict pre-exec reprobe handling + server-derived classification.
      const pinDiverged =
        reprobe.profileDigest !== job.profileDigest || reprobe.inputsDigest !== job.inputsDigest;
      let classified: ReturnType<typeof classifyVerificationObservation>;
      if (pinDiverged) {
        // Pin divergence is NEVER retryable infra unavailable; always fail closed unknown -> escalated.
        classified = classifyVerificationObservation({
          outcome: 'unknown',
          reason: 'contradictory_observation',
          trusted: true,
          evidenceDigest: result.evidenceDigest,
        });
      } else if (reprobe.status === 'unavailable') {
        if (result.outcome !== 'unavailable') {
          throw new PostboxError('CONFLICT', 'unavailable reprobe requires unavailable result');
        }
        if (
          reprobe.outcome !== 'unavailable' ||
          reprobe.trusted !== true ||
          !isUnavailableVerificationReason(reprobe.reason)
        ) {
          classified = classifyVerificationObservation({
            outcome: 'unknown',
            reason: 'untrusted_observation',
            trusted: true,
            evidenceDigest: result.evidenceDigest,
          });
        } else if (result.reason !== reprobe.reason) {
          throw new PostboxError('CONFLICT', 'unavailable reprobe reason must match result reason');
        } else {
          classified = classifyVerificationObservation({
            outcome: 'unavailable',
            reason: reprobe.reason,
            trusted: true,
            evidenceDigest: result.evidenceDigest,
          });
        }
      } else if (reprobe.status === 'unknown') {
        if (result.outcome !== 'unknown') {
          throw new PostboxError('CONFLICT', 'unknown reprobe requires unknown result');
        }
        if (reprobe.outcome !== 'unknown') {
          classified = classifyVerificationObservation({
            outcome: 'unknown',
            reason: 'contradictory_observation',
            trusted: true,
            evidenceDigest: result.evidenceDigest,
          });
        } else if (result.reason !== reprobe.reason) {
          throw new PostboxError('CONFLICT', 'unknown reprobe reason must match result reason');
        } else {
          classified = classifyVerificationObservation({
            outcome: 'unknown',
            reason: isUnknownVerificationReason(reprobe.reason)
              ? reprobe.reason
              : 'unknown_outcome',
            trusted: reprobe.trusted,
            evidenceDigest: result.evidenceDigest,
          });
        }
      } else {
        if (result.outcome === 'unavailable') {
          throw new PostboxError(
            'CONFLICT',
            'ready reprobe cannot produce retryable unavailable result',
          );
        }
        if (
          reprobe.outcome !== 'pass' ||
          reprobe.trusted !== true ||
          !isPassVerificationReason(reprobe.reason)
        ) {
          classified = classifyVerificationObservation({
            outcome: 'unknown',
            reason: 'untrusted_observation',
            trusted: true,
            evidenceDigest: result.evidenceDigest,
          });
        } else {
          classified = classifyVerificationObservation({
            outcome: result.outcome,
            reason: result.reason,
            trusted: true,
            evidenceDigest: result.evidenceDigest,
          });
        }
      }

      const nextGenState: Coordination.VerificationJobGenerationState =
        classified.outcome === 'pass'
          ? 'passed'
          : classified.outcome === 'assertion_failure'
            ? 'assertion_failed'
            : classified.isRetryableUnavailable
              ? 'unavailable'
              : 'unknown';
      const recoveryTransition = applyReportToRecoveryState({
        classified,
        recovery: job.recovery,
        failedGeneration: gen.generation,
        environmentId: gen.environmentId,
        failedProbeDigest: reprobe.probeDigest,
        repairEpoch: currentEnvironmentRepairEpoch(scope.environmentRepairs, gen.environmentId),
        nowIso: now,
      });
      const nextJobState = recoveryTransition.nextJobState;

      const acceptedResult: Coordination.VerificationCheckResult = {
        ...result,
        outcome: classified.outcome,
        reason: classified.reason,
      };
      const acceptedAttestation: Coordination.SharedAcceptedVerificationAttestation = {
        keyId: attestation.keyId,
        algorithm: 'ed25519',
        nonceHash,
        issuedAt: attestation.issuedAt,
        executorRef: attestation.executorRef,
        sandboxBoundaryId: attestation.sandboxBoundaryId,
        environmentId: attestation.environmentId,
        inputBundleDigest: attestation.inputBundleDigest,
        reprobeReceiptDigest: attestation.reprobeReceiptDigest,
        evidenceBundleDigest: attestation.evidenceBundleDigest,
        attestationDigest: attestation.attestationDigest,
        signature: attestation.signature,
      };
      const acceptedEvidenceRef = `vjob-evidence:${job.jobId}:g${gen.generation}:${result.evidenceDigest}`;
      const retainedList = (metadata.coordination!.verificationEvidence ??= []);
      const existingRetained = retainedList.find(
        (entry) => entry.evidenceRef === acceptedEvidenceRef,
      );
      if (existingRetained) {
        if (!timingSafeEqualHex(existingRetained.evidenceDigest, result.evidenceDigest)) {
          throw new PostboxError(
            'CONFLICT',
            'conflicting retained verification evidence reference',
          );
        }
      } else {
        retainedList.push({
          evidenceRef: acceptedEvidenceRef,
          jobId: job.jobId,
          generation: gen.generation,
          evidenceDigest: result.evidenceDigest,
          entries: structuredClone(evidence),
          retainedAt: now,
        });
      }

      gen.state = nextGenState;
      if (classified.outcome !== 'pass') gen.failureReason = classified.reason;
      else delete gen.failureReason;
      gen.evidenceDigest = result.evidenceDigest;
      gen.updatedAt = now;

      job.state = nextJobState;
      job.acceptedResult = acceptedResult;
      job.acceptedAttestation = acceptedAttestation;
      job.acceptedReportDigest = incomingReportDigest;
      job.acceptedEvidenceRef = acceptedEvidenceRef;
      job.acceptedGeneration = gen.generation;
      job.acceptedAt = now;
      job.recovery = recoveryTransition.nextRecovery;
      if (recoveryTransition.ownerNeeded) {
        metadata.ownerNeeded = true;
      }
      job.updatedAt = now;
      this.collaborators.syncVerificationAlertIntentsInTx(metadata, now, nowMs);

      // C3: if this work verification job belongs to a waiting candidate, evaluate resume transition.
      // Zero synthesized outcome, completion, review, or verdict!
      if (job.stage === 'work') {
        for (const wc of metadata.coordination!.waitingCandidates ?? []) {
          if (wc.resumeState !== 'waiting_checks' || !wc.verificationJobIds.includes(job.jobId)) {
            continue;
          }
          const jobs = metadata.coordination!.verificationJobs ?? [];
          const wcJobs = wc.verificationJobIds
            .map((id) => jobs.find((entry) => entry.jobId === id))
            .filter(
              (entry): entry is Coordination.SharedVerificationJobRecord => entry !== undefined,
            );
          if (wcJobs.length !== wc.verificationJobIds.length) continue;
          const failedJobIds = wcJobs
            .filter((entry) => entry.state === 'assertion_failed')
            .map((entry) => entry.jobId);
          if (failedJobIds.length > 0) {
            wc.resumeState = 'checks_failed';
            wc.failedJobIds = failedJobIds;
            wc.updatedAt = now;
            metadata.waitReason = 'waiting_on_worker_slot';
            this.collaborators.publishWaitingCandidateResumeInvitation(
              current.credential,
              scope,
              metadata,
              wc,
              input.correlationId,
              'verification_report',
            );
          } else if (wcJobs.every((entry) => entry.state === 'passed')) {
            wc.resumeState = 'checks_passed';
            wc.updatedAt = now;
            metadata.waitReason = 'waiting_on_worker_slot';
            this.collaborators.publishWaitingCandidateResumeInvitation(
              current.credential,
              scope,
              metadata,
              wc,
              input.correlationId,
              'verification_report',
            );
          }
        }
      }
      // C4: if this review verification job targets a candidate, evaluate fresh independent review recovery.
      // Zero auto-SHIP, zero cap burn, zero mutation of prior NEEDS_WORK verdicts!
      if (job.stage === 'review' && job.target.kind === 'candidate') {
        this.collaborators.evaluateReviewRecoveryJobsInTx(
          current.credential,
          scope,
          metadata,
          job.target,
          job.policyDigest,
          job.requiredChecksDigest,
          input.correlationId,
          'verification_report',
        );
      }
      // C5: if this QA verification job targets an integrated QA pin, evaluate fresh independent QA recovery.
      // Zero auto-QA_PASS, zero auto-QA_FAIL, zero qaAttempt burn, zero PR publication!
      if (job.stage === 'qa' && job.target.kind === 'integrated_qa') {
        this.collaborators.evaluateQaRecoveryJobsInTx(
          current.credential,
          scope,
          metadata,
          job.target,
          job.policyDigest,
          job.requiredChecksDigest,
          input.correlationId,
          'verification_report',
        );
      }
      // Zero auto-verdict or PR publication: only the verification job, waiting candidate / review recovery invitation, and retained evidence records are updated.
      this.store.putSharedRun(metadata);
      this.collaborators.notify(scope.scopeId);

      return {
        jobId: job.jobId,
        runId: job.runId,
        scopeId: job.scopeId,
        generation: gen.generation,
        state: job.state,
        generationState: gen.state,
        acceptedResult: structuredClone(acceptedResult),
        acceptedAttestation: structuredClone(acceptedAttestation),
        acceptedReportDigest: incomingReportDigest,
        acceptedEvidenceRef,
        acceptedGeneration: gen.generation,
        acceptedAt: now,
        outcome: classified.outcome,
        reason: classified.reason,
        replayed: false,
      };
    });
  }
}
