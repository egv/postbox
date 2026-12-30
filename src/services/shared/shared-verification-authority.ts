import { isAbsolute } from 'node:path';
import {
  isCommitOnAncestryRange,
  resolveCommittedTreeSha,
  resolveTrustedCandidateDiff,
  resolveTrustedDiffPaths,
  resolveTrustedQaDiff,
} from '../../adapters/candidate-preservation';
import { runGit } from '../../adapters/git-guards';
import { PostboxError } from '../../domain/errors';
import { isReviewedReworkBase } from '../rework-base-authority';
import type { VerificationStage } from '../../domain/placement-rules';
import type * as Coordination from '../../domain/shared';
import type { SharedScopeRecord } from '../../domain/shared';
import {
  isValidCandidateIdentity,
  isValidQaIdentity,
  sameTargetIdentity,
  validateActualDiffStructureForTarget,
} from '../../domain/verification-diff';
import type {
  ResolveTrustedStageChecksInput,
  ResolvedTrustedStageChecks,
  SharedRunWithPlacement,
} from './shared-context';
import {
  VerificationAuthorityUnavailableError,
  VerificationGitResolutionError,
  VerificationTargetObsoleteError,
} from './shared-verification-errors';
import {
  deriveStageChecksWithActualPaths,
  gitSha,
  hasUnverifiablePathChecks,
  pinnedStageChecks,
} from './shared-verification-proofs';

export type { ResolveTrustedStageChecksInput, ResolvedTrustedStageChecks } from './shared-context';

export const QA_COMPLETION_GATE_MESSAGE =
  'trusted verification check receipt authority is unavailable (deferred to Phase C); cannot complete or deliver run when pinned QA checks or path-based QA check rules apply';

const SOURCE_DIGEST_HEX = /^[a-f0-9]{64}$/;

/**
 * Shared delivery-enablement predicate matching `SharedService.deliveryEnabled`.
 * False when no QA stage, base branch, `postbox` eligible label, or PR adapter is configured.
 */
export function isDeliveryEnabled(
  metadata: Coordination.SharedRunRecord,
  scope: SharedScopeRecord,
  hasPullRequestAdapter = false,
): boolean {
  return Boolean(
    metadata.qaStage ||
    scope.qaStage ||
    scope.eligibleLabel.toLowerCase() === 'postbox' ||
    (metadata as SharedRunWithPlacement).issueLabels?.some(
      (label) => label.toLowerCase() === 'postbox',
    ) ||
    metadata.baseBranch ||
    scope.baseBranch ||
    hasPullRequestAdapter,
  );
}

/**
 * Resolve stage verification checks monotonically from an authorized coordinator
 * immutable Git diff read bound strictly to coordinator-pinned run/attempt Git
 * state, work assignment (for `work`), completed outcome -> work assignment and
 * `taskAttemptGit.reviewedSha` (for `review`), and complete current QA
 * integration pins (for `qa`). Rejects caller-supplied diffs, missing authority
 * or pins, wrong ancestors, producer/attempt mismatches, disabled A5 evidence-only
 * delivery, disabled delivery, and `qaStage: 'off'` scopes when mandatory or
 * path-triggered QA rules apply. Legacy non-opted-in scopes stay untouched.
 */
export async function resolveTrustedStageChecks(
  metadata: Coordination.SharedRunRecord,
  scope: SharedScopeRecord,
  input: ResolveTrustedStageChecksInput,
): Promise<ResolvedTrustedStageChecks> {
  const { stage, taskId } = input;
  if (
    (stage === 'work' || stage === 'review') &&
    taskId &&
    metadata.taskLabels[taskId]?.deliveryMode === 'evidence_only'
  ) {
    throw new VerificationTargetObsoleteError(
      'FORBIDDEN',
      'evidence-only delivery fulfillment is disabled until A5/C2',
    );
  }

  const pinnedChecks = pinnedStageChecks(metadata, stage, taskId);
  const policy = metadata.effectiveVerificationPolicy;
  if (!policy && pinnedChecks.length === 0) {
    return { optedIn: false, stage, pinnedChecks: [], requiredChecks: [] };
  }

  const qaOff = (metadata.qaStage ?? scope.qaStage) === 'off';
  const deliveryDisabled = !isDeliveryEnabled(
    metadata,
    scope,
    input.hasPullRequestAdapter ?? false,
  );
  if (
    stage === 'qa' &&
    (qaOff || deliveryDisabled) &&
    stageVerificationGateBlocked(metadata, 'qa')
  ) {
    throw new VerificationTargetObsoleteError('DEPENDENCY_BLOCKED', QA_COMPLETION_GATE_MESSAGE);
  }

  if (metadata.tenantId !== scope.tenantId) {
    throw new VerificationTargetObsoleteError('CONFLICT', 'run tenant does not match scope tenant');
  }
  if (metadata.scopeId !== scope.scopeId) {
    throw new VerificationTargetObsoleteError('CONFLICT', 'run scope does not match scope record');
  }

  if (input.diff !== undefined) {
    throw new PostboxError(
      'DEPENDENCY_BLOCKED',
      'caller-supplied actual diff is not accepted; coordinator must resolve diff from authorized repository',
    );
  }

  if (policy && input.policyDigest !== policy.policyDigest) {
    throw new VerificationTargetObsoleteError('CONFLICT', 'verification policy digest mismatch');
  }

  if (
    typeof input.repositoryPath !== 'string' ||
    input.repositoryPath.trim().length === 0 ||
    !isAbsolute(input.repositoryPath)
  ) {
    throw new VerificationAuthorityUnavailableError(
      'authorized repository path is required for trusted actual diff',
    );
  }

  const repositoryPath = input.repositoryPath;
  const runGitState = input.runGitState;
  if (
    !runGitState ||
    runGitState.tenantId !== metadata.tenantId ||
    runGitState.tenantId !== scope.tenantId ||
    runGitState.crewRunId !== metadata.runId ||
    !gitSha.test(runGitState.baseSha)
  ) {
    throw new VerificationAuthorityUnavailableError(
      'pinned run Git state base SHA is required for trusted actual diff',
    );
  }
  const pinnedBaseSha = runGitState.baseSha;
  const assignments = metadata.coordination?.assignments ?? [];
  const outcomes = metadata.coordination?.outcomes ?? [];

  const isAuthorizedAttemptBase = async (
    candidateBaseSha: string,
    targetTaskId: string,
    currentAttempt: number,
  ): Promise<boolean> => {
    if (candidateBaseSha === pinnedBaseSha) return true;
    if (
      gitSha.test(runGitState.integrationSha) &&
      runGitState.integrationSha !== pinnedBaseSha &&
      candidateBaseSha === runGitState.integrationSha
    ) {
      return true;
    }
    const prev = input.previousTaskAttemptGit;
    if (
      prev &&
      isReviewedReworkBase(
        metadata,
        prev,
        targetTaskId,
        currentAttempt,
        input.previousReworkBinding,
      ) &&
      prev.reviewedSha !== null &&
      gitSha.test(prev.reviewedSha) &&
      candidateBaseSha === prev.reviewedSha
    ) {
      return true;
    }
    const attemptGit = input.taskAttemptGit;
    const wcPin = input.waitingCandidate;
    const wcMatchesAttemptBase = Boolean(
      wcPin &&
      wcPin.taskId === targetTaskId &&
      wcPin.workAttempt === currentAttempt &&
      wcPin.baseSha === candidateBaseSha &&
      wcPin.policyDigest === metadata.effectiveVerificationPolicy?.policyDigest &&
      (wcPin.resumeState === 'waiting_checks' ||
        wcPin.resumeState === 'checks_passed' ||
        wcPin.resumeState === 'checks_failed') &&
      isValidCandidateIdentity(input.target) &&
      wcPin.commitSha === input.target.commitSha &&
      wcPin.treeSha === input.target.treeSha &&
      wcPin.sourceDigest === input.target.sourceDigest &&
      wcPin.originalProducerMemberId === input.target.originalProducerMemberId &&
      wcPin.originalProducerUserId === input.target.originalProducerUserId,
    );
    const hasPinnedHistoricalBase = Boolean(
      (attemptGit &&
        attemptGit.tenantId === metadata.tenantId &&
        attemptGit.crewRunId === metadata.runId &&
        attemptGit.taskId === targetTaskId &&
        attemptGit.attempt === currentAttempt &&
        attemptGit.baseSha === candidateBaseSha) ||
      wcMatchesAttemptBase,
    );
    if (
      hasPinnedHistoricalBase &&
      gitSha.test(candidateBaseSha) &&
      gitSha.test(runGitState.integrationSha) &&
      runGitState.integrationSha !== pinnedBaseSha
    ) {
      let onRange: boolean;
      try {
        onRange = await isCommitOnAncestryRange(
          repositoryPath,
          pinnedBaseSha,
          candidateBaseSha,
          runGitState.integrationSha,
        );
      } catch (error) {
        throw new VerificationGitResolutionError(
          error instanceof Error ? error.message : 'failed to verify candidate base ancestry',
        );
      }
      if (onRange) return true;
      let isShallow: string;
      try {
        ({ stdout: isShallow } = await runGit(repositoryPath, [
          'rev-parse',
          '--is-shallow-repository',
        ]));
      } catch (error) {
        throw new VerificationGitResolutionError(
          error instanceof Error
            ? error.message
            : 'failed to verify repository history completeness',
        );
      }
      if (isShallow.trim() !== 'false') {
        throw new VerificationGitResolutionError(
          'cannot disprove candidate base ancestry from shallow repository history',
        );
      }
      return false;
    }
    return false;
  };

  let pinnedTarget: Coordination.VerificationTargetIdentity;
  let resolvedDiff: unknown;
  let runPolicyPaths: string[] = [];

  if (stage === 'work') {
    if (!taskId) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'taskId is required for work stage verification',
      );
    }
    if (
      typeof input.expectedTaskAttempt !== 'number' ||
      !Number.isSafeInteger(input.expectedTaskAttempt) ||
      input.expectedTaskAttempt < 0
    ) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'current task attempt pin is required for work stage verification',
      );
    }
    const currentAttempt = input.expectedTaskAttempt;
    if (!isValidCandidateIdentity(input.target)) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'invalid candidate target identity for work stage',
      );
    }
    const candidate = input.target;
    if (candidate.scopeId !== scope.scopeId || candidate.scopeId !== metadata.scopeId) {
      throw new VerificationTargetObsoleteError('CONFLICT', 'verified diff scope mismatch');
    }
    if (candidate.runId !== metadata.runId) {
      throw new VerificationTargetObsoleteError('CONFLICT', 'verified diff run mismatch');
    }
    if (candidate.taskId !== taskId) {
      throw new VerificationTargetObsoleteError('CONFLICT', 'verified diff task mismatch');
    }
    if (candidate.workAttempt !== currentAttempt) {
      throw new VerificationTargetObsoleteError('CONFLICT', 'candidate work attempt mismatch');
    }
    if (!(await isAuthorizedAttemptBase(candidate.baseSha, taskId, currentAttempt))) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'candidate base SHA does not match an authorized run, integration, or rework base',
      );
    }
    if (input.taskAttemptGit) {
      if (
        input.taskAttemptGit.tenantId !== metadata.tenantId ||
        input.taskAttemptGit.crewRunId !== metadata.runId ||
        input.taskAttemptGit.taskId !== taskId ||
        input.taskAttemptGit.attempt !== currentAttempt
      ) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'task attempt Git record coordinates mismatch',
        );
      }
      if (input.taskAttemptGit.baseSha !== candidate.baseSha) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'candidate base SHA does not match pinned task attempt Git base',
        );
      }
      if (input.taskAttemptGit.reviewedSha !== null) {
        if (!gitSha.test(input.taskAttemptGit.reviewedSha)) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'task attempt Git reviewed SHA is invalid',
          );
        }
        if (candidate.commitSha !== input.taskAttemptGit.reviewedSha) {
          throw new VerificationTargetObsoleteError(
            'CONFLICT',
            'candidate commit SHA does not match recorded task attempt reviewed SHA',
          );
        }
      }
    }
    const wc = input.waitingCandidate;
    const wcMatchesCandidate = Boolean(
      wc &&
      wc.taskId === taskId &&
      wc.workAttempt === currentAttempt &&
      wc.baseSha === candidate.baseSha &&
      wc.commitSha === candidate.commitSha &&
      wc.treeSha === candidate.treeSha &&
      wc.sourceDigest === candidate.sourceDigest &&
      wc.originalProducerMemberId === candidate.originalProducerMemberId &&
      wc.originalProducerUserId === candidate.originalProducerUserId,
    );
    const workAssignment = assignments.find(
      (assignment) =>
        assignment.kind === 'work' &&
        assignment.scopeId === scope.scopeId &&
        assignment.runId === metadata.runId &&
        assignment.taskId === taskId &&
        assignment.attempt === currentAttempt &&
        (assignment.state === 'active' ||
          (assignment.state === 'waiting_verification' &&
            wcMatchesCandidate &&
            wc?.originalAssignmentId === assignment.assignmentId)),
    );
    if (!workAssignment) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'active work assignment pin is required for work stage verification',
      );
    }
    if (
      candidate.originalProducerMemberId !== workAssignment.memberId ||
      candidate.originalProducerUserId !== workAssignment.userId
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'verified diff original producer mismatch',
      );
    }
    if (
      workAssignment.sourceDigest !== undefined &&
      candidate.sourceDigest !== workAssignment.sourceDigest
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'candidate source digest does not match pinned work assignment',
      );
    }
    pinnedTarget = candidate;
    const bundle = input.waitingBundle;
    const bundleMatches = Boolean(
      bundle &&
      bundle.stage === 'work' &&
      bundle.scopeId === scope.scopeId &&
      bundle.runId === metadata.runId &&
      sameTargetIdentity(bundle.target, candidate) &&
      (!wc || bundle.transferKey === wc.transferKey) &&
      Array.isArray(bundle.diffEntries) &&
      Array.isArray(bundle.actualPaths) &&
      typeof bundle.diffDigest === 'string',
    );
    try {
      if (bundleMatches && bundle) {
        resolvedDiff = {
          trusted: true,
          complete: true,
          target: candidate,
          baseSha: candidate.baseSha,
          commitSha: candidate.commitSha,
          treeSha: candidate.treeSha,
          sourceDigest: candidate.sourceDigest,
          entries: bundle.diffEntries,
          actualPaths: bundle.actualPaths,
          diffDigest: bundle.diffDigest,
        };
        if (candidate.baseSha !== pinnedBaseSha) {
          runPolicyPaths = await resolveTrustedDiffPaths(
            input.repositoryPath,
            pinnedBaseSha,
            candidate.baseSha,
            { allowEmpty: true },
          );
        }
      } else {
        resolvedDiff = await resolveTrustedCandidateDiff(
          input.repositoryPath,
          scope.repositoryId,
          candidate,
        );
        if (candidate.baseSha !== pinnedBaseSha) {
          runPolicyPaths = await resolveTrustedDiffPaths(
            input.repositoryPath,
            pinnedBaseSha,
            candidate.commitSha,
            { allowEmpty: true },
          );
        }
      }
    } catch (error) {
      throw new VerificationGitResolutionError(
        error instanceof Error ? error.message : 'failed to resolve trusted candidate diff',
      );
    }
  } else if (stage === 'review') {
    if (!taskId) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'taskId is required for review stage verification',
      );
    }
    if (
      typeof input.expectedTaskAttempt !== 'number' ||
      !Number.isSafeInteger(input.expectedTaskAttempt) ||
      input.expectedTaskAttempt < 0
    ) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'current task attempt pin is required for review stage verification',
      );
    }
    const currentAttempt = input.expectedTaskAttempt;
    const suppliedCandidate = input.target !== undefined ? input.target : undefined;
    if (suppliedCandidate !== undefined && !isValidCandidateIdentity(suppliedCandidate)) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'invalid candidate target identity for review stage',
      );
    }
    if (suppliedCandidate !== undefined && suppliedCandidate.workAttempt !== currentAttempt) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'review candidate attempt does not match current task attempt',
      );
    }
    const outcome = outcomes.find(
      (entry) =>
        entry.taskId === taskId &&
        entry.attempt === currentAttempt &&
        entry.outcome === 'completed',
    );
    if (!outcome) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'current completed work outcome is required for review stage verification',
      );
    }
    if (!outcome.sourceDigest || !SOURCE_DIGEST_HEX.test(outcome.sourceDigest)) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'completed work outcome source digest pin is required for review stage verification',
      );
    }
    const workAssignment = assignments.find(
      (assignment) =>
        assignment.assignmentId === outcome.assignmentId &&
        assignment.kind === 'work' &&
        assignment.scopeId === scope.scopeId &&
        assignment.runId === metadata.runId &&
        assignment.taskId === taskId &&
        assignment.attempt === currentAttempt &&
        (assignment.state === 'completed' ||
          (input.allowLegacyRecheckProducerAssignmentId !== undefined &&
            assignment.assignmentId === input.allowLegacyRecheckProducerAssignmentId &&
            assignment.state === 'fenced')),
    );
    if (!workAssignment) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'completed work assignment referenced by outcome is required for review stage verification',
      );
    }
    const taskAttemptGit = input.taskAttemptGit;
    if (
      !taskAttemptGit ||
      taskAttemptGit.tenantId !== metadata.tenantId ||
      taskAttemptGit.crewRunId !== metadata.runId ||
      taskAttemptGit.taskId !== taskId ||
      taskAttemptGit.attempt !== currentAttempt
    ) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'pinned task attempt Git record is required for review stage verification',
      );
    }
    if (!(await isAuthorizedAttemptBase(taskAttemptGit.baseSha, taskId, currentAttempt))) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'task attempt Git base SHA does not match an authorized run, integration, or rework base',
      );
    }
    if (!taskAttemptGit.reviewedSha || !gitSha.test(taskAttemptGit.reviewedSha)) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'pinned reviewed SHA is required for review stage verification',
      );
    }
    const reviewedTreeSha =
      suppliedCandidate !== undefined
        ? suppliedCandidate.treeSha
        : await resolveCommittedTreeSha(input.repositoryPath, taskAttemptGit.reviewedSha).catch(
            (error) => {
              throw new VerificationGitResolutionError(
                error instanceof Error ? error.message : 'failed to resolve reviewed tree SHA',
              );
            },
          );
    const candidatePin: Coordination.VerificationCandidateIdentity = {
      kind: 'candidate',
      scopeId: scope.scopeId,
      runId: metadata.runId,
      taskId,
      workAttempt: currentAttempt,
      originalProducerMemberId: workAssignment.memberId,
      originalProducerUserId: workAssignment.userId,
      baseSha: taskAttemptGit.baseSha,
      commitSha: taskAttemptGit.reviewedSha,
      treeSha: reviewedTreeSha,
      sourceDigest: outcome.sourceDigest,
    };
    if (suppliedCandidate !== undefined) {
      if (
        suppliedCandidate.originalProducerMemberId !== candidatePin.originalProducerMemberId ||
        suppliedCandidate.originalProducerUserId !== candidatePin.originalProducerUserId
      ) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'verified diff original producer mismatch',
        );
      }
      if (suppliedCandidate.baseSha !== candidatePin.baseSha) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'candidate base SHA does not match pinned task attempt Git base',
        );
      }
      if (suppliedCandidate.commitSha !== candidatePin.commitSha) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'candidate commit SHA does not match pinned reviewed SHA',
        );
      }
      if (!sameTargetIdentity(suppliedCandidate, candidatePin)) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'review candidate coordinates do not match pinned state',
        );
      }
    }
    pinnedTarget = candidatePin;
    try {
      resolvedDiff = await resolveTrustedCandidateDiff(
        input.repositoryPath,
        scope.repositoryId,
        candidatePin,
      );
      if (candidatePin.baseSha !== pinnedBaseSha) {
        runPolicyPaths = await resolveTrustedDiffPaths(
          input.repositoryPath,
          pinnedBaseSha,
          candidatePin.commitSha,
          { allowEmpty: true },
        );
      }
    } catch (error) {
      throw new VerificationGitResolutionError(
        error instanceof Error ? error.message : 'failed to resolve trusted review diff',
      );
    }
  } else {
    if (
      !metadata.reviewedIntegrationSha ||
      !gitSha.test(metadata.reviewedIntegrationSha) ||
      !metadata.reviewedIntegrationTreeSha ||
      !gitSha.test(metadata.reviewedIntegrationTreeSha) ||
      typeof metadata.qaAttempt !== 'number' ||
      !Number.isSafeInteger(metadata.qaAttempt) ||
      metadata.qaAttempt < 0
    ) {
      throw new VerificationTargetObsoleteError(
        'DEPENDENCY_BLOCKED',
        'complete current QA integration pins are required for QA stage verification',
      );
    }
    if (
      !gitSha.test(runGitState.integrationSha) ||
      runGitState.integrationSha === pinnedBaseSha ||
      runGitState.integrationSha !== metadata.reviewedIntegrationSha
    ) {
      throw new VerificationTargetObsoleteError(
        'CONFLICT',
        'reviewed integration commit does not match pinned run Git integration SHA',
      );
    }
    const qaPin: Coordination.VerificationQaIdentity = {
      kind: 'integrated_qa',
      scopeId: scope.scopeId,
      runId: metadata.runId,
      qaAttempt: metadata.qaAttempt,
      integratedCommitSha: metadata.reviewedIntegrationSha,
      integratedTreeSha: metadata.reviewedIntegrationTreeSha,
    };
    if (input.target !== undefined) {
      if (!isValidQaIdentity(input.target) || !sameTargetIdentity(input.target, qaPin)) {
        throw new VerificationTargetObsoleteError(
          'CONFLICT',
          'QA target coordinates do not match pinned integration',
        );
      }
    }
    pinnedTarget = qaPin;
    try {
      resolvedDiff = await resolveTrustedQaDiff(input.repositoryPath, pinnedBaseSha, qaPin);
    } catch (error) {
      throw new VerificationGitResolutionError(
        error instanceof Error ? error.message : 'failed to resolve trusted QA diff',
      );
    }
  }

  const checked = validateActualDiffStructureForTarget(resolvedDiff, stage, pinnedTarget);
  if (!checked.ok) {
    throw new PostboxError(checked.code, checked.reason);
  }
  const { diff } = checked;

  const policyActualPaths =
    runPolicyPaths.length > 0
      ? [...new Set([...diff.actualPaths, ...runPolicyPaths])].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        )
      : diff.actualPaths;

  const requiredChecks = policy
    ? deriveStageChecksWithActualPaths(policy, {
        issueLabels: input.issueLabels ?? (metadata as SharedRunWithPlacement).issueLabels ?? [],
        plannedPaths: input.plannedPaths,
        actualPaths: policyActualPaths,
        currentChecks: pinnedChecks,
        stage,
      })
    : [...pinnedChecks];

  if (!pinnedChecks.every((checkId) => requiredChecks.includes(checkId))) {
    throw new PostboxError('CONFLICT', 'stage verification policy violated monotonicity');
  }

  if (stage === 'qa' && (qaOff || deliveryDisabled) && requiredChecks.length > 0) {
    throw new VerificationTargetObsoleteError('DEPENDENCY_BLOCKED', QA_COMPLETION_GATE_MESSAGE);
  }

  return {
    optedIn: true,
    stage,
    target: diff.target,
    baseSha: diff.baseSha,
    commitSha: diff.commitSha,
    treeSha: diff.treeSha,
    ...(diff.sourceDigest !== undefined ? { sourceDigest: diff.sourceDigest } : {}),
    diffDigest: diff.diffDigest,
    actualPaths: diff.actualPaths,
    pinnedChecks,
    requiredChecks,
    ...(policy ? { policyDigest: policy.policyDigest } : {}),
  };
}

export function stageVerificationGateBlocked(
  metadata: Coordination.SharedRunRecord,
  stage: VerificationStage,
  taskId?: string,
): boolean {
  return (
    hasUnverifiablePathChecks(metadata.effectiveVerificationPolicy, stage) ||
    pinnedStageChecks(metadata, stage, taskId).length > 0
  );
}
