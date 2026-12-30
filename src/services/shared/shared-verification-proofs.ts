import { type C3AcceptedCheckProof } from '../../domain/c3-headers';
import { runGit } from '../../adapters/git-guards';
import {
  isValidCandidateIdentity,
  isValidQaIdentity,
  sameTargetIdentity,
} from '../../domain/verification-diff';
import { isCommitOnAncestryRange } from '../../adapters/candidate-preservation';
import type * as Coordination from '../../domain/shared';
import type { RunGitState, TaskAttemptGitRecord } from '../../domain/wave1-types';
import type { Task } from '../../domain/types';
import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { isPassVerificationReason } from '../../domain/verification';
import { PostboxError } from '../../domain/errors';
import type { SharedConfiguration, SharedScopeRecord } from '../../domain/shared';
import { canonicalCrewPayload } from '../../store/store';
import {
  evaluateStageRequiredChecks,
  isValidCheckId,
  mergeRequiredChecks,
  type EffectiveVerificationPolicy,
  type PlacementRole,
  type VerificationStage,
} from '../../domain/placement-rules';
import { isAbsolute } from 'node:path';
import { parseStrictIsoTimestampMs } from '../../domain/verification-eligibility';
import {
  isReviewedReworkBase,
  type ReviewedReworkBase,
  type ReworkSourceBinding,
} from '../rework-base-authority';

export const gitSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const SHA256_DIGEST_RE = /^[a-f0-9]{64}$/;
const PROFILE_VERSION_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

export function assertNonEmptyToken(value: unknown, label: string, maxLength = 128): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new PostboxError('BAD_REQUEST', `invalid ${label}`);
  }
  return value;
}

export function assertSha256Digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_DIGEST_RE.test(value)) {
    throw new PostboxError('BAD_REQUEST', `invalid SHA-256 digest for ${label}`);
  }
  return value;
}

export function assertStrictIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || parseStrictIsoTimestampMs(value) === undefined) {
    throw new PostboxError('BAD_REQUEST', `invalid ISO timestamp for ${label}`);
  }
  return value;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (!SHA256_DIGEST_RE.test(a) || !SHA256_DIGEST_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function computeVerificationReprobeReceiptDigest(
  reprobe: Omit<Coordination.VerificationReprobeReceipt, 'receiptDigest'>,
): string {
  return sha256(
    canonicalCrewPayload({
      probeDigest: reprobe.probeDigest,
      probedAt: reprobe.probedAt,
      expiresAt: reprobe.expiresAt,
      profileDigest: reprobe.profileDigest,
      inputsDigest: reprobe.inputsDigest,
      status: reprobe.status,
      outcome: reprobe.outcome,
      reason: reprobe.reason,
      trusted: reprobe.trusted,
    }),
  );
}

export function computeVerificationEvidenceDigest(
  evidence: readonly Coordination.VerificationEvidenceManifestEntry[],
): string {
  return sha256(canonicalCrewPayload(evidence));
}

export function buildVerificationAttestationPayload(params: {
  jobId: string;
  generation: number;
  leaseId: string;
  nonce: string;
  result: Coordination.VerificationCheckResult;
  inputsDigest: string;
  inputBundleDigest: string;
  reprobe: Coordination.VerificationReprobeReceipt;
  executorRef: string;
  sandboxBoundaryId: string;
  environmentId: string;
  evidenceBundleDigest: string;
  issuedAt: string;
}): Record<string, unknown> {
  return {
    jobId: params.jobId,
    generation: params.generation,
    leaseId: params.leaseId,
    nonce: params.nonce,
    stage: params.result.stage,
    target: params.result.target,
    checkId: params.result.checkId,
    profileVersion: params.result.profileVersion,
    profileDigest: params.result.profileDigest,
    policyDigest: params.result.policyDigest,
    inputsDigest: params.inputsDigest,
    inputDigest: params.result.inputDigest,
    requiredChecksDigest: params.result.requiredChecksDigest,
    inputBundleDigest: params.inputBundleDigest,
    reprobeReceiptDigest: params.reprobe.receiptDigest,
    reprobeProbeDigest: params.reprobe.probeDigest,
    reprobeProbedAt: params.reprobe.probedAt,
    reprobeExpiresAt: params.reprobe.expiresAt,
    reprobeStatus: params.reprobe.status,
    reprobeOutcome: params.reprobe.outcome,
    reprobeReason: params.reprobe.reason,
    reprobeTrusted: params.reprobe.trusted,
    executorRef: params.executorRef,
    sandboxBoundaryId: params.sandboxBoundaryId,
    environmentId: params.environmentId,
    resultOutcome: params.result.outcome,
    resultReason: params.result.reason,
    resultEvidenceDigest: params.result.evidenceDigest,
    evidenceBundleDigest: params.evidenceBundleDigest,
    issuedAt: params.issuedAt,
  };
}

export function computeVerificationReportDigest(
  envelope: Pick<
    Coordination.VerificationReportEnvelope,
    'result' | 'reprobe' | 'attestation' | 'evidence'
  >,
): string {
  return sha256(
    canonicalCrewPayload({
      result: envelope.result,
      reprobe: envelope.reprobe,
      attestation: envelope.attestation,
      evidence: envelope.evidence,
    }),
  );
}

export function verifyEd25519AttestationSignature(
  publicKeyPem: string,
  canonicalPayload: string,
  signatureBase64: string,
): boolean {
  try {
    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') return false;
    const signature = Buffer.from(signatureBase64, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== signatureBase64) return false;
    return cryptoVerify(null, Buffer.from(canonicalPayload), publicKey, signature);
  } catch {
    return false;
  }
}

export function deriveVerificationJobIdentity(
  input: Coordination.SharedPendingVerificationJobInput,
): {
  identityKey: Coordination.SharedVerificationJobIdentityKey;
  jobId: string;
  inputDigest: string;
  requiredChecksDigest: string;
  transferKey?: string;
} {
  const scopeId = assertNonEmptyToken(input.scopeId, 'scopeId');
  const runId = assertNonEmptyToken(input.runId, 'runId');
  if (!isValidCheckId(input.checkId)) {
    throw new PostboxError('BAD_REQUEST', 'invalid verification job checkId');
  }
  if (typeof input.profileVersion !== 'string' || !PROFILE_VERSION_RE.test(input.profileVersion)) {
    throw new PostboxError('BAD_REQUEST', 'invalid verification job profileVersion');
  }
  const profileDigest = assertSha256Digest(input.profileDigest, 'profileDigest');
  const policyDigest = assertSha256Digest(input.policyDigest, 'policyDigest');
  const inputsDigest = assertSha256Digest(input.inputsDigest, 'inputsDigest');
  const requiredChecksDigest = assertSha256Digest(
    input.requiredChecksDigest,
    'requiredChecksDigest',
  );
  const transferKey =
    input.transferKey === undefined
      ? undefined
      : assertNonEmptyToken(input.transferKey, 'transferKey', 256);

  let normalizedTarget: Coordination.VerificationTargetIdentity;
  if (input.stage === 'qa') {
    if (!isValidQaIdentity(input.target)) {
      throw new PostboxError(
        'BAD_REQUEST',
        'qa verification job requires integrated_qa target identity',
      );
    }
    normalizedTarget = {
      kind: 'integrated_qa',
      scopeId: input.target.scopeId,
      runId: input.target.runId,
      qaAttempt: input.target.qaAttempt,
      integratedCommitSha: input.target.integratedCommitSha,
      integratedTreeSha: input.target.integratedTreeSha,
    };
  } else if (input.stage === 'work' || input.stage === 'review') {
    if (!isValidCandidateIdentity(input.target)) {
      throw new PostboxError(
        'BAD_REQUEST',
        `${input.stage} verification job requires candidate target identity`,
      );
    }
    normalizedTarget = {
      kind: 'candidate',
      scopeId: input.target.scopeId,
      runId: input.target.runId,
      taskId: input.target.taskId,
      workAttempt: input.target.workAttempt,
      originalProducerMemberId: input.target.originalProducerMemberId,
      originalProducerUserId: input.target.originalProducerUserId,
      baseSha: input.target.baseSha,
      commitSha: input.target.commitSha,
      treeSha: input.target.treeSha,
      sourceDigest: input.target.sourceDigest,
    };
  } else {
    throw new PostboxError('BAD_REQUEST', 'invalid verification job stage');
  }

  if (normalizedTarget.scopeId !== scopeId || normalizedTarget.runId !== runId) {
    throw new PostboxError(
      'BAD_REQUEST',
      'verification job target scopeId/runId must match job scopeId/runId',
    );
  }

  const identityKey: Coordination.SharedVerificationJobIdentityKey = {
    scopeId,
    runId,
    stage: input.stage,
    target: normalizedTarget,
    checkId: input.checkId,
    profileVersion: input.profileVersion,
    profileDigest,
    policyDigest,
    inputsDigest,
  };
  const jobId = sha256(canonicalCrewPayload(identityKey));
  const inputDigest = sha256(
    canonicalCrewPayload({
      stage: input.stage,
      target: normalizedTarget,
      checkId: input.checkId,
      profileVersion: input.profileVersion,
      profileDigest,
      policyDigest,
      inputsDigest,
    }),
  );

  return {
    identityKey,
    jobId,
    inputDigest,
    requiredChecksDigest,
    ...(transferKey !== undefined ? { transferKey } : {}),
  };
}
const STAGE_TO_PLACEMENT_ROLE: Readonly<Record<VerificationStage, PlacementRole>> = {
  work: 'dev',
  review: 'reviewer',
  qa: 'qa',
};

/**
 * Pure, monotonic per-stage check derivation against an admission-pinned
 * effective verification policy when verified actual changed paths are
 * supplied (for task `work`/`review` or integrated `qa`).
 *
 * NOTE: Authoritative actual-diff/receipt ingestion is deferred to Phase C and
 * is intentionally NOT performed by SharedService in B1b.
 */
export function deriveStageChecksWithActualPaths(
  policy: EffectiveVerificationPolicy,
  input: {
    issueLabels?: readonly string[];
    plannedPaths?: readonly string[];
    actualPaths: readonly string[];
    currentChecks?: readonly string[];
    stage: VerificationStage;
  },
): string[] {
  const evaluated = evaluateStageRequiredChecks(policy, {
    issueLabels: input.issueLabels,
    plannedPaths: input.plannedPaths,
    actualPaths: input.actualPaths,
    stage: input.stage,
  });
  return mergeRequiredChecks(input.currentChecks ?? [], evaluated);
}

/**
 * True when an admission-pinned policy contains at least one path-matched
 * `requireChecks` rule that could apply to `stage`. Because B1b has no
 * authoritative actual-diff/receipt ingestion (deferred to Phase C), opted-in
 * stages with potentially applicable path-based checks must fail closed before
 * positive advancement rather than treating unobserved actual paths as empty
 * or planned paths as exhaustive.
 */
export function hasUnverifiablePathChecks(
  policy: EffectiveVerificationPolicy | undefined,
  stage: VerificationStage,
): boolean {
  if (!policy) return false;
  const role = STAGE_TO_PLACEMENT_ROLE[stage];
  return policy.rules.some(
    (rule) =>
      Boolean(rule.requireChecks?.length) &&
      Boolean(rule.match.paths?.length) &&
      (!rule.match.roles?.length || rule.match.roles.includes(role)),
  );
}

/**
 * Deduplicated union of pinned mandatory checks attached to a stage (task/run
 * stage check fields plus the admission-pinned effective policy stage list).
 */
export function pinnedStageChecks(
  metadata: Coordination.SharedRunRecord,
  stage: VerificationStage,
  taskId?: string,
): string[] {
  const taskLabel = taskId ? metadata.taskLabels[taskId] : undefined;
  const stageChecks =
    stage === 'work'
      ? taskLabel?.workChecks
      : stage === 'review'
        ? taskLabel?.reviewChecks
        : metadata.qaChecks;
  return mergeRequiredChecks(
    stageChecks ?? [],
    metadata.effectiveVerificationPolicy?.stageChecks[stage] ?? [],
  );
}

export function assertApprovedManifestEvidenceEntries(
  expectedEvidence: readonly {
    readonly kind: string;
    readonly requiredDigests: readonly string[];
  }[],
  evidence: readonly Coordination.VerificationEvidenceManifestEntry[],
): void {
  if (evidence.length === 0) {
    throw new PostboxError('CONFLICT', 'passing verification report requires evidence entries');
  }
  const byKind = new Map<string, Record<string, string>>();
  for (const entry of evidence) {
    if (byKind.has(entry.kind)) {
      throw new PostboxError(
        'CONFLICT',
        'verification report evidence contains duplicate kind entries',
      );
    }
    byKind.set(entry.kind, entry.digests);
  }
  const sha256Hex = /^[0-9a-f]{64}$/;
  for (const expected of expectedEvidence) {
    const actualDigests = byKind.get(expected.kind);
    if (!actualDigests) {
      throw new PostboxError(
        'CONFLICT',
        `verification report evidence missing required kind ${expected.kind}`,
      );
    }
    for (const digestName of expected.requiredDigests) {
      const value = actualDigests[digestName];
      if (typeof value !== 'string' || !sha256Hex.test(value)) {
        throw new PostboxError(
          'CONFLICT',
          `verification report evidence missing required digest ${expected.kind}.${digestName}`,
        );
      }
    }
  }
}

export function resolveAuthoritativeWorkInputsDigest(
  config: Pick<SharedConfiguration, 'approvedProfileManifests'>,
  pin: {
    readonly profileVersion: string;
    readonly profileDigest: string;
    readonly inputsDigest?: string;
  },
  checkId: string,
): string {
  const matches = (config.approvedProfileManifests ?? []).filter(
    (entry) =>
      entry.checkId === checkId &&
      entry.profileVersion === pin.profileVersion &&
      entry.profileDigest === pin.profileDigest,
  );
  if (pin.inputsDigest !== undefined) {
    if (matches.length > 0 && !matches.some((entry) => entry.inputsDigest === pin.inputsDigest)) {
      throw new PostboxError(
        'CONFLICT',
        `policy inputsDigest does not match approved profile manifest for ${checkId}`,
      );
    }
    return pin.inputsDigest;
  }
  const uniqueInputs = [...new Set(matches.map((entry) => entry.inputsDigest))];
  if (uniqueInputs.length === 1 && uniqueInputs[0]) {
    return uniqueInputs[0];
  }
  throw new PostboxError(
    'DEPENDENCY_BLOCKED',
    `missing unique approved profile manifest inputsDigest for mandatory work check ${checkId}`,
  );
}

export function activeWaitingCandidateForTask(
  metadata: Coordination.SharedRunRecord,
  task: Pick<Task, 'id' | 'attempt'>,
): Coordination.SharedWaitingCandidateRecord | undefined {
  return metadata.coordination?.waitingCandidates?.find(
    (entry) => entry.taskId === task.id && entry.workAttempt === task.attempt && !entry.completedAt,
  );
}

export function computeWaitingCandidateProofDigest(
  metadata: Coordination.SharedRunRecord,
  wc: Coordination.SharedWaitingCandidateRecord,
): string {
  const jobsById = new Map(
    (metadata.coordination?.verificationJobs ?? []).map((j) => [j.jobId, j]),
  );
  const evidence = metadata.coordination?.verificationEvidence ?? [];
  const bundles = metadata.coordination?.verificationBundles ?? [];
  const jobSnapshots = [...wc.verificationJobIds].sort().map((jobId) => {
    const job = jobsById.get(jobId);
    if (!job) return { jobId, missing: true };
    const gen =
      job.acceptedGeneration !== undefined
        ? job.generations.find((g) => g.generation === job.acceptedGeneration)
        : undefined;
    const retained = job.acceptedEvidenceRef
      ? evidence.find((e) => e.evidenceRef === job.acceptedEvidenceRef)
      : undefined;
    const bundle = job.transferKey
      ? bundles.find((b) => b.transferKey === job.transferKey)
      : undefined;
    return {
      jobId: job.jobId,
      state: job.state,
      checkId: job.checkId,
      profileVersion: job.profileVersion,
      profileDigest: job.profileDigest,
      policyDigest: job.policyDigest,
      inputsDigest: job.inputsDigest,
      inputDigest: job.inputDigest,
      requiredChecksDigest: job.requiredChecksDigest,
      transferKey: job.transferKey ?? null,
      latestGeneration: job.latestGeneration ?? null,
      generationsCount: job.generations.length,
      maxGeneration: job.generations.reduce((m, entry) => Math.max(m, entry.generation), 0),
      acceptedGeneration: job.acceptedGeneration ?? null,
      acceptedAt: job.acceptedAt ?? null,
      acceptedReportDigest: job.acceptedReportDigest ?? null,
      acceptedEvidenceRef: job.acceptedEvidenceRef ?? null,
      acceptedResult: job.acceptedResult ?? null,
      acceptedAttestation: job.acceptedAttestation ?? null,
      genState: gen?.state ?? null,
      genFailureReason: gen?.failureReason ?? null,
      genEvidenceDigest: gen?.evidenceDigest ?? null,
      genNonceHash: gen?.claimNonceHash ?? null,
      genEnvironmentId: gen?.environmentId ?? null,
      retainedDigest: retained?.evidenceDigest ?? null,
      retainedEntriesDigest: retained ? computeVerificationEvidenceDigest(retained.entries) : null,
      bundleDigest: bundle?.bundleDigest ?? null,
    };
  });
  return sha256(
    canonicalCrewPayload({
      waitingCandidateId: wc.waitingCandidateId,
      resumeState: wc.resumeState,
      baseSha: wc.baseSha,
      commitSha: wc.commitSha,
      treeSha: wc.treeSha,
      sourceDigest: wc.sourceDigest,
      policyDigest: wc.policyDigest,
      requiredChecks: [...wc.requiredChecks].sort(),
      requiredChecksDigest: wc.requiredChecksDigest,
      verificationJobIds: [...wc.verificationJobIds].sort(),
      transferKey: wc.transferKey,
      updatedAt: wc.updatedAt,
      jobSnapshots,
    }),
  );
}

export function hasConflictingWaitingCandidateTaskAttemptGit(
  wc: Pick<Coordination.SharedWaitingCandidateRecord, 'baseSha' | 'commitSha'>,
  taskAttemptGit:
    Pick<TaskAttemptGitRecord, 'baseSha' | 'reviewedSha' | 'integratedSha'> | undefined,
): boolean {
  if (!taskAttemptGit) return false;
  return (
    taskAttemptGit.baseSha !== wc.baseSha ||
    (taskAttemptGit.reviewedSha !== null && taskAttemptGit.reviewedSha !== wc.commitSha) ||
    (taskAttemptGit.integratedSha ?? null) !== null
  );
}

export type WaitingCandidateBaseAuthorityStatus =
  'authorized' | 'needs_ancestry_check' | 'unauthorized';

export interface WaitingCandidateBaseAuthorityParams {
  tenantId: string;
  scope: SharedScopeRecord;
  metadata: Coordination.SharedRunRecord;
  wc: Pick<
    Coordination.SharedWaitingCandidateRecord,
    'taskId' | 'workAttempt' | 'baseSha' | 'commitSha' | 'policyDigest' | 'resumeState'
  >;
  runGitState: RunGitState | undefined;
  taskAttemptGit: TaskAttemptGitRecord | undefined;
  previousTaskAttemptGit: TaskAttemptGitRecord | undefined;
  previousReworkBinding?: ReworkSourceBinding;
}

export function evaluateWaitingCandidateBaseAuthoritySync(
  params: WaitingCandidateBaseAuthorityParams,
): WaitingCandidateBaseAuthorityStatus {
  const { tenantId, scope, metadata, wc, runGitState, taskAttemptGit, previousTaskAttemptGit } =
    params;
  if (
    !runGitState ||
    runGitState.tenantId !== tenantId ||
    runGitState.tenantId !== scope.tenantId ||
    runGitState.crewRunId !== metadata.runId ||
    !gitSha.test(runGitState.baseSha)
  ) {
    return 'unauthorized';
  }
  if (hasConflictingWaitingCandidateTaskAttemptGit(wc, taskAttemptGit)) {
    return 'unauthorized';
  }
  if (
    !gitSha.test(wc.baseSha) ||
    wc.policyDigest !== metadata.effectiveVerificationPolicy?.policyDigest ||
    (wc.resumeState !== 'waiting_checks' &&
      wc.resumeState !== 'checks_passed' &&
      wc.resumeState !== 'checks_failed')
  ) {
    return 'unauthorized';
  }
  if (wc.baseSha === runGitState.baseSha) return 'authorized';
  if (
    gitSha.test(runGitState.integrationSha) &&
    runGitState.integrationSha !== runGitState.baseSha &&
    wc.baseSha === runGitState.integrationSha
  ) {
    return 'authorized';
  }
  if (
    previousTaskAttemptGit &&
    previousTaskAttemptGit.tenantId === tenantId &&
    isReviewedReworkBase(
      metadata,
      previousTaskAttemptGit,
      wc.taskId,
      wc.workAttempt,
      params.previousReworkBinding,
    ) &&
    previousTaskAttemptGit.reviewedSha !== null &&
    gitSha.test(previousTaskAttemptGit.reviewedSha) &&
    wc.baseSha === previousTaskAttemptGit.reviewedSha
  ) {
    return 'authorized';
  }
  if (
    gitSha.test(runGitState.integrationSha) &&
    runGitState.integrationSha !== runGitState.baseSha
  ) {
    return 'needs_ancestry_check';
  }
  return 'unauthorized';
}

export async function verifyWaitingCandidateBaseAuthority(
  params: WaitingCandidateBaseAuthorityParams & { repositoryPath: string | undefined },
): Promise<boolean> {
  const sync = evaluateWaitingCandidateBaseAuthoritySync(params);
  if (sync === 'authorized') return true;
  if (sync === 'unauthorized') return false;
  const { repositoryPath, runGitState, wc } = params;
  if (
    typeof repositoryPath !== 'string' ||
    repositoryPath.trim().length === 0 ||
    !isAbsolute(repositoryPath) ||
    !runGitState ||
    !gitSha.test(runGitState.integrationSha)
  ) {
    return false;
  }
  try {
    const { stdout: isShallow } = await runGit(repositoryPath, [
      'rev-parse',
      '--is-shallow-repository',
    ]);
    if (isShallow.trim() !== 'false') return false;
    return await isCommitOnAncestryRange(
      repositoryPath,
      runGitState.baseSha,
      wc.baseSha,
      runGitState.integrationSha,
    );
  } catch {
    return false;
  }
}

export function waitingCandidateBaseAuthorityDriftKey(params: {
  scopeRevision: number;
  runGitState: RunGitState | undefined;
  taskAttemptGit: TaskAttemptGitRecord | undefined;
  previousTaskAttemptGit: TaskAttemptGitRecord | undefined;
  previousReworkBase?: ReviewedReworkBase;
  wc: Pick<
    Coordination.SharedWaitingCandidateRecord,
    'waitingCandidateId' | 'baseSha' | 'commitSha' | 'policyDigest' | 'resumeState'
  >;
}): string {
  return sha256(
    canonicalCrewPayload({
      scopeRevision: params.scopeRevision,
      previousReworkBase: params.previousReworkBase,
      waitingCandidateId: params.wc.waitingCandidateId,
      wcBaseSha: params.wc.baseSha,
      wcCommitSha: params.wc.commitSha,
      wcPolicyDigest: params.wc.policyDigest,
      wcResumeState: params.wc.resumeState,
      runGitBaseSha: params.runGitState?.baseSha ?? null,
      runGitIntegrationSha: params.runGitState?.integrationSha ?? null,
      taskAttemptGit: params.taskAttemptGit
        ? {
            baseSha: params.taskAttemptGit.baseSha,
            reviewedSha: params.taskAttemptGit.reviewedSha,
            integratedSha: params.taskAttemptGit.integratedSha,
          }
        : null,
      previousTaskAttemptGit: params.previousTaskAttemptGit
        ? {
            baseSha: params.previousTaskAttemptGit.baseSha,
            reviewedSha: params.previousTaskAttemptGit.reviewedSha,
            integratedSha: params.previousTaskAttemptGit.integratedSha,
          }
        : null,
    }),
  );
}

export function hasValidResumedRecordBinding(
  wc: Coordination.SharedWaitingCandidateRecord,
  assignment: Pick<
    Coordination.SharedAssignmentRecord,
    'tokenHash' | 'processInstanceId' | 'sessionId' | 'generation'
  >,
  currentProofDigest: string,
): boolean {
  return Boolean(
    wc.resumedAt &&
    wc.resumeIncarnationId &&
    wc.resumedTokenHash &&
    wc.resumedProcessInstanceId &&
    wc.resumedSessionId &&
    typeof wc.resumedGeneration === 'number' &&
    wc.recordedAt &&
    wc.recordedResumeIncarnationId === wc.resumeIncarnationId &&
    wc.resumedTokenHash === assignment.tokenHash &&
    wc.resumedProcessInstanceId === assignment.processInstanceId &&
    wc.resumedSessionId === assignment.sessionId &&
    wc.resumedGeneration === assignment.generation &&
    wc.recordedProofDigest === currentProofDigest,
  );
}

export function validateWaitingCandidateAcceptedProofs(params: {
  config: Pick<SharedConfiguration, 'approvedProfileManifests' | 'verifierKeys'>;
  scope: SharedScopeRecord;
  metadata: Coordination.SharedRunRecord;
  wc: Coordination.SharedWaitingCandidateRecord;
  snapshotRequiredChecks: readonly string[];
  nowMs: number;
  callerRequiredChecksDigest?: string;
}): {
  expectedRequiredChecks: string[];
  expectedRequiredChecksDigest: string;
  acceptedCheckProofs: C3AcceptedCheckProof[];
} {
  const { config, scope, metadata, wc, snapshotRequiredChecks, nowMs, callerRequiredChecksDigest } =
    params;
  const policy = metadata.effectiveVerificationPolicy;
  if (!policy || policy.policyDigest !== wc.policyDigest) {
    throw new PostboxError('CONFLICT', 'verification policy drifted since candidate deferral');
  }
  const canonicalList = (values: readonly string[]) =>
    [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedRequiredChecks = canonicalList([
    ...pinnedStageChecks(metadata, 'work', wc.taskId),
    ...snapshotRequiredChecks,
  ]);
  if (expectedRequiredChecks.length === 0) {
    throw new PostboxError('CONFLICT', 'derived mandatory work check set is empty');
  }
  const wcSorted = canonicalList(wc.requiredChecks);
  if (
    wcSorted.length !== expectedRequiredChecks.length ||
    wcSorted.some((id, idx) => id !== expectedRequiredChecks[idx])
  ) {
    throw new PostboxError(
      'CONFLICT',
      'waiting candidate requiredChecks does not match independently derived mandatory work checks',
    );
  }
  const expectedEntries: Coordination.VerificationRequiredCheck[] = expectedRequiredChecks.map(
    (id) => {
      const pin = policy.checks[id];
      if (!pin) {
        throw new PostboxError(
          'CONFLICT',
          'mandatory work check is missing profile pin in effectiveVerificationPolicy',
        );
      }
      return {
        checkId: id,
        stage: 'work',
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      };
    },
  );
  const expectedRequiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
  if (
    wc.requiredChecksDigest !== expectedRequiredChecksDigest ||
    (callerRequiredChecksDigest !== undefined &&
      callerRequiredChecksDigest !== expectedRequiredChecksDigest)
  ) {
    throw new PostboxError('CONFLICT', 'waiting candidate requiredChecksDigest mismatch');
  }
  if (wc.verificationJobIds.length === 0) {
    throw new PostboxError('CONFLICT', 'preserved waiting candidate has no verification jobs');
  }
  const expectedTarget: Coordination.VerificationCandidateIdentity = {
    kind: 'candidate',
    scopeId: scope.scopeId,
    runId: metadata.runId,
    taskId: wc.taskId,
    workAttempt: wc.workAttempt,
    originalProducerMemberId: wc.originalProducerMemberId,
    originalProducerUserId: wc.originalProducerUserId,
    baseSha: wc.baseSha,
    commitSha: wc.commitSha,
    treeSha: wc.treeSha,
    sourceDigest: wc.sourceDigest,
  };
  const jobsById = new Map(
    (metadata.coordination?.verificationJobs ?? []).map((job) => [job.jobId, job]),
  );
  const bundles = metadata.coordination?.verificationBundles ?? [];
  const retainedEvidence = metadata.coordination?.verificationEvidence ?? [];
  const passedChecks = new Set<string>();
  const acceptedCheckProofs: C3AcceptedCheckProof[] = [];

  for (const jobId of wc.verificationJobIds) {
    const job = jobsById.get(jobId);
    if (
      !job ||
      job.stage !== 'work' ||
      job.state !== 'passed' ||
      job.transferKey !== wc.transferKey ||
      job.policyDigest !== wc.policyDigest ||
      job.requiredChecksDigest !== expectedRequiredChecksDigest ||
      !sameTargetIdentity(job.target, expectedTarget)
    ) {
      throw new PostboxError(
        'CONFLICT',
        'preserved waiting candidate lacks accepted passed work verification job',
      );
    }
    const pin = policy.checks[job.checkId];
    if (
      !pin ||
      pin.profileVersion !== job.profileVersion ||
      pin.profileDigest !== job.profileDigest ||
      (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest)
    ) {
      throw new PostboxError(
        'CONFLICT',
        'verification job policy pin does not match effectiveVerificationPolicy',
      );
    }
    const approvedManifest = config.approvedProfileManifests?.find(
      (entry) =>
        entry.checkId === job.checkId &&
        entry.profileVersion === job.profileVersion &&
        entry.profileDigest === job.profileDigest &&
        entry.inputsDigest === job.inputsDigest,
    );
    if (!approvedManifest) {
      throw new PostboxError(
        'CONFLICT',
        'verification job lacks matching approved profile manifest',
      );
    }
    const bundle = bundles.find(
      (entry) =>
        entry.transferKey === job.transferKey &&
        entry.scopeId === scope.scopeId &&
        entry.runId === metadata.runId &&
        entry.stage === 'work' &&
        sameTargetIdentity(entry.target, expectedTarget),
    );
    if (!bundle) {
      throw new PostboxError(
        'CONFLICT',
        'verification job lacks matching coordinator-verified source-only bundle',
      );
    }
    if (
      job.acceptedGeneration === undefined ||
      job.latestGeneration !== job.acceptedGeneration ||
      !job.generations.every((entry) => entry.generation <= job.acceptedGeneration!) ||
      typeof job.acceptedAt !== 'string' ||
      parseStrictIsoTimestampMs(job.acceptedAt) === null ||
      !job.acceptedResult ||
      !job.acceptedAttestation ||
      !job.acceptedReportDigest ||
      !SHA256_DIGEST_RE.test(job.acceptedReportDigest) ||
      !job.acceptedEvidenceRef
    ) {
      throw new PostboxError(
        'CONFLICT',
        'verification job lacks complete current accepted result, generation, attestation, report digest, or evidenceRef',
      );
    }
    const gen = job.generations.find((entry) => entry.generation === job.acceptedGeneration);
    if (!gen || gen.state !== 'passed' || !gen.evidenceDigest) {
      throw new PostboxError(
        'CONFLICT',
        'verification job accepted generation is missing or not passed',
      );
    }
    const expectedRef = `vjob-evidence:${job.jobId}:g${gen.generation}:${job.acceptedResult.evidenceDigest}`;
    if (job.acceptedEvidenceRef !== expectedRef) {
      throw new PostboxError(
        'CONFLICT',
        'verification job acceptedEvidenceRef does not match accepted job/generation/digest',
      );
    }
    const res = job.acceptedResult;
    if (
      res.outcome !== 'pass' ||
      !isPassVerificationReason(res.reason) ||
      res.stage !== 'work' ||
      !sameTargetIdentity(res.target, expectedTarget) ||
      res.checkId !== job.checkId ||
      res.profileVersion !== job.profileVersion ||
      res.profileDigest !== job.profileDigest ||
      res.policyDigest !== job.policyDigest ||
      res.inputDigest !== job.inputDigest ||
      res.requiredChecksDigest !== expectedRequiredChecksDigest ||
      res.assignmentGeneration !== gen.generation ||
      !timingSafeEqualHex(res.evidenceDigest, gen.evidenceDigest)
    ) {
      throw new PostboxError(
        'CONFLICT',
        'verification job acceptedResult does not match passed job/generation coordinates',
      );
    }
    const att = job.acceptedAttestation;
    const validAttSig =
      typeof att.signature === 'string' &&
      att.signature.length > 0 &&
      (() => {
        const buf = Buffer.from(att.signature, 'base64');
        return buf.length === 64 && buf.toString('base64') === att.signature;
      })();
    if (
      att.algorithm !== 'ed25519' ||
      typeof att.keyId !== 'string' ||
      att.keyId.length === 0 ||
      typeof att.issuedAt !== 'string' ||
      parseStrictIsoTimestampMs(att.issuedAt) === null ||
      typeof att.reprobeReceiptDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.reprobeReceiptDigest) ||
      typeof att.attestationDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.attestationDigest) ||
      !validAttSig ||
      typeof att.nonceHash !== 'string' ||
      !SHA256_DIGEST_RE.test(att.nonceHash) ||
      !timingSafeEqualHex(att.nonceHash, gen.claimNonceHash) ||
      att.environmentId !== gen.environmentId ||
      !timingSafeEqualHex(att.inputBundleDigest, bundle.bundleDigest) ||
      !timingSafeEqualHex(att.evidenceBundleDigest, res.evidenceDigest) ||
      att.executorRef !== approvedManifest.executorRef ||
      att.sandboxBoundaryId !== approvedManifest.isolation.sandboxBoundary
    ) {
      throw new PostboxError(
        'CONFLICT',
        'verification job acceptedAttestation is incomplete or does not match generation/bundle/manifest',
      );
    }
    const verifierKey = config.verifierKeys?.find(
      (entry) =>
        entry.keyId === att.keyId &&
        entry.tenantId === metadata.tenantId &&
        entry.scopeId === scope.scopeId &&
        entry.poolId === gen.poolId &&
        entry.hostId === gen.hostId &&
        entry.revokedAt === null &&
        Date.parse(entry.expiresAt) > nowMs &&
        entry.allowedProfileDigests.includes(job.profileDigest) &&
        entry.allowedSandboxBoundaryIds.includes(approvedManifest.isolation.sandboxBoundary),
    );
    if (!verifierKey) {
      throw new PostboxError(
        'CONFLICT',
        'verification job acceptedAttestation signer key is missing, revoked, or expired',
      );
    }
    const retained = retainedEvidence.find(
      (entry) =>
        entry.evidenceRef === job.acceptedEvidenceRef &&
        entry.jobId === job.jobId &&
        entry.generation === gen.generation,
    );
    if (
      !retained ||
      !timingSafeEqualHex(retained.evidenceDigest, res.evidenceDigest) ||
      !timingSafeEqualHex(computeVerificationEvidenceDigest(retained.entries), res.evidenceDigest)
    ) {
      throw new PostboxError(
        'CONFLICT',
        'retained verification evidence missing or digest mismatch for accepted job',
      );
    }
    assertApprovedManifestEvidenceEntries(approvedManifest.expectedEvidence, retained.entries);
    passedChecks.add(job.checkId);
    acceptedCheckProofs.push({
      checkId: job.checkId,
      jobId: job.jobId,
      generation: gen.generation,
      evidenceRef: job.acceptedEvidenceRef,
      evidenceDigest: res.evidenceDigest,
    });
  }

  if (expectedRequiredChecks.some((checkId) => !passedChecks.has(checkId))) {
    throw new PostboxError(
      'CONFLICT',
      'preserved waiting candidate is missing passed mandatory work check',
    );
  }
  acceptedCheckProofs.sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0));
  return { expectedRequiredChecks, expectedRequiredChecksDigest, acceptedCheckProofs };
}

export function validateReviewStageAcceptedProofs(params: {
  config: Pick<SharedConfiguration, 'approvedProfileManifests' | 'verifierKeys'>;
  scope: SharedScopeRecord;
  metadata: Coordination.SharedRunRecord;
  target: Coordination.VerificationCandidateIdentity;
  policyDigest: string;
  snapshotRequiredChecks: readonly string[];
  nowMs: number;
  callerRequiredChecksDigest?: string;
}): {
  expectedRequiredChecks: string[];
  expectedRequiredChecksDigest: string;
} {
  const {
    config,
    scope,
    metadata,
    target,
    policyDigest,
    snapshotRequiredChecks,
    nowMs,
    callerRequiredChecksDigest,
  } = params;
  const policy = metadata.effectiveVerificationPolicy;
  if (!policy || policy.policyDigest !== policyDigest) {
    throw new PostboxError('DEPENDENCY_BLOCKED', 'verification policy drifted for review approval');
  }
  const canonicalList = (values: readonly string[]) =>
    [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedRequiredChecks = canonicalList([
    ...pinnedStageChecks(metadata, 'review', target.taskId),
    ...snapshotRequiredChecks,
  ]);
  if (expectedRequiredChecks.length === 0) {
    throw new PostboxError('DEPENDENCY_BLOCKED', 'derived mandatory review check set is empty');
  }
  const expectedEntries: Coordination.VerificationRequiredCheck[] = expectedRequiredChecks.map(
    (id) => {
      const pin = policy.checks[id];
      if (!pin) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'mandatory review check is missing profile pin in effectiveVerificationPolicy',
        );
      }
      return {
        checkId: id,
        stage: 'review',
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      };
    },
  );
  const expectedRequiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
  if (
    callerRequiredChecksDigest !== undefined &&
    callerRequiredChecksDigest !== expectedRequiredChecksDigest
  ) {
    throw new PostboxError(
      'DEPENDENCY_BLOCKED',
      'requiredChecksDigest mismatch for review approval',
    );
  }
  const matchingJobs = (metadata.coordination?.verificationJobs ?? []).filter(
    (job) =>
      job.stage === 'review' &&
      job.state !== 'superseded' &&
      job.scopeId === scope.scopeId &&
      job.runId === metadata.runId &&
      job.policyDigest === policyDigest &&
      job.requiredChecksDigest === expectedRequiredChecksDigest &&
      sameTargetIdentity(job.target, target),
  );
  const bundles = metadata.coordination?.verificationBundles ?? [];
  const retainedEvidence = metadata.coordination?.verificationEvidence ?? [];
  const passedChecks = new Set<string>();

  for (const job of matchingJobs) {
    if (job.state !== 'passed') continue;
    const pin = policy.checks[job.checkId];
    if (
      !pin ||
      pin.profileVersion !== job.profileVersion ||
      pin.profileDigest !== job.profileDigest ||
      (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job policy pin does not match effectiveVerificationPolicy',
      );
    }
    const approvedManifest = config.approvedProfileManifests?.find(
      (entry) =>
        entry.checkId === job.checkId &&
        entry.profileVersion === job.profileVersion &&
        entry.profileDigest === job.profileDigest &&
        entry.inputsDigest === job.inputsDigest,
    );
    if (!approvedManifest) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job lacks matching approved profile manifest',
      );
    }
    const bundle = bundles.find(
      (entry) =>
        entry.transferKey === job.transferKey &&
        entry.scopeId === scope.scopeId &&
        entry.runId === metadata.runId &&
        entry.stage === 'review' &&
        sameTargetIdentity(entry.target, target),
    );
    if (!bundle) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job lacks matching coordinator-verified bundle',
      );
    }
    if (
      job.acceptedGeneration === undefined ||
      job.latestGeneration !== job.acceptedGeneration ||
      !job.generations.every((entry) => entry.generation <= job.acceptedGeneration!) ||
      typeof job.acceptedAt !== 'string' ||
      parseStrictIsoTimestampMs(job.acceptedAt) === null ||
      !job.acceptedResult ||
      !job.acceptedAttestation ||
      !job.acceptedReportDigest ||
      !SHA256_DIGEST_RE.test(job.acceptedReportDigest) ||
      !job.acceptedEvidenceRef
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job lacks complete accepted result, generation, attestation, or evidenceRef',
      );
    }
    const gen = job.generations.find((entry) => entry.generation === job.acceptedGeneration);
    if (!gen || gen.state !== 'passed' || !gen.evidenceDigest) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job accepted generation is missing or not passed',
      );
    }
    const expectedRef = `vjob-evidence:${job.jobId}:g${gen.generation}:${job.acceptedResult.evidenceDigest}`;
    if (job.acceptedEvidenceRef !== expectedRef) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job acceptedEvidenceRef mismatch',
      );
    }
    const res = job.acceptedResult;
    if (
      res.outcome !== 'pass' ||
      !isPassVerificationReason(res.reason) ||
      res.stage !== 'review' ||
      !sameTargetIdentity(res.target, target) ||
      res.checkId !== job.checkId ||
      res.profileVersion !== job.profileVersion ||
      res.profileDigest !== job.profileDigest ||
      res.policyDigest !== job.policyDigest ||
      res.inputDigest !== job.inputDigest ||
      res.requiredChecksDigest !== expectedRequiredChecksDigest ||
      res.assignmentGeneration !== gen.generation ||
      !timingSafeEqualHex(res.evidenceDigest, gen.evidenceDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job acceptedResult coordinates mismatch',
      );
    }
    const att = job.acceptedAttestation;
    const validAttSig =
      typeof att.signature === 'string' &&
      att.signature.length > 0 &&
      (() => {
        const buf = Buffer.from(att.signature, 'base64');
        return buf.length === 64 && buf.toString('base64') === att.signature;
      })();
    if (
      att.algorithm !== 'ed25519' ||
      typeof att.keyId !== 'string' ||
      att.keyId.length === 0 ||
      typeof att.issuedAt !== 'string' ||
      parseStrictIsoTimestampMs(att.issuedAt) === null ||
      typeof att.reprobeReceiptDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.reprobeReceiptDigest) ||
      typeof att.attestationDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.attestationDigest) ||
      !validAttSig ||
      typeof att.nonceHash !== 'string' ||
      !SHA256_DIGEST_RE.test(att.nonceHash) ||
      !timingSafeEqualHex(att.nonceHash, gen.claimNonceHash) ||
      att.environmentId !== gen.environmentId ||
      !timingSafeEqualHex(att.inputBundleDigest, bundle.bundleDigest) ||
      !timingSafeEqualHex(att.evidenceBundleDigest, res.evidenceDigest) ||
      att.executorRef !== approvedManifest.executorRef ||
      att.sandboxBoundaryId !== approvedManifest.isolation.sandboxBoundary
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job acceptedAttestation mismatch',
      );
    }
    const verifierKey = config.verifierKeys?.find(
      (entry) =>
        entry.keyId === att.keyId &&
        entry.tenantId === metadata.tenantId &&
        entry.scopeId === scope.scopeId &&
        entry.poolId === gen.poolId &&
        entry.hostId === gen.hostId &&
        entry.revokedAt === null &&
        Date.parse(entry.expiresAt) > nowMs &&
        entry.allowedProfileDigests.includes(job.profileDigest) &&
        entry.allowedSandboxBoundaryIds.includes(approvedManifest.isolation.sandboxBoundary),
    );
    if (!verifierKey) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'review verification job attestation signer key is missing, revoked, or expired',
      );
    }
    const retained = retainedEvidence.find(
      (entry) =>
        entry.evidenceRef === job.acceptedEvidenceRef &&
        entry.jobId === job.jobId &&
        entry.generation === gen.generation,
    );
    if (
      !retained ||
      !timingSafeEqualHex(retained.evidenceDigest, res.evidenceDigest) ||
      !timingSafeEqualHex(computeVerificationEvidenceDigest(retained.entries), res.evidenceDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'retained verification evidence missing or digest mismatch for review job',
      );
    }
    assertApprovedManifestEvidenceEntries(approvedManifest.expectedEvidence, retained.entries);
    passedChecks.add(job.checkId);
  }

  if (expectedRequiredChecks.some((checkId) => !passedChecks.has(checkId))) {
    throw new PostboxError(
      'DEPENDENCY_BLOCKED',
      'cannot SHIP review until all required review-stage verification checks pass',
    );
  }
  return { expectedRequiredChecks, expectedRequiredChecksDigest };
}

export function validateQaStageAcceptedProofs(params: {
  config: Pick<SharedConfiguration, 'approvedProfileManifests' | 'verifierKeys'>;
  scope: SharedScopeRecord;
  metadata: Coordination.SharedRunRecord;
  target: Coordination.VerificationQaIdentity;
  policyDigest: string;
  snapshotRequiredChecks: readonly string[];
  nowMs: number;
  callerRequiredChecksDigest?: string;
}): {
  expectedRequiredChecks: string[];
  expectedRequiredChecksDigest: string;
} {
  const {
    config,
    scope,
    metadata,
    target,
    policyDigest,
    snapshotRequiredChecks,
    nowMs,
    callerRequiredChecksDigest,
  } = params;
  const policy = metadata.effectiveVerificationPolicy;
  if (!policy || policy.policyDigest !== policyDigest) {
    throw new PostboxError('DEPENDENCY_BLOCKED', 'verification policy drifted for QA pass');
  }
  const canonicalList = (values: readonly string[]) =>
    [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedRequiredChecks = canonicalList([
    ...pinnedStageChecks(metadata, 'qa'),
    ...snapshotRequiredChecks,
  ]);
  if (expectedRequiredChecks.length === 0) {
    throw new PostboxError('DEPENDENCY_BLOCKED', 'derived mandatory QA check set is empty');
  }
  const expectedEntries: Coordination.VerificationRequiredCheck[] = expectedRequiredChecks.map(
    (id) => {
      const pin = policy.checks[id];
      if (!pin) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'mandatory QA check is missing profile pin in effectiveVerificationPolicy',
        );
      }
      return {
        checkId: id,
        stage: 'qa',
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      };
    },
  );
  const expectedRequiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
  if (
    callerRequiredChecksDigest !== undefined &&
    callerRequiredChecksDigest !== expectedRequiredChecksDigest
  ) {
    throw new PostboxError('DEPENDENCY_BLOCKED', 'requiredChecksDigest mismatch for QA pass');
  }
  const matchingJobs = (metadata.coordination?.verificationJobs ?? []).filter(
    (job) =>
      job.stage === 'qa' &&
      job.state !== 'superseded' &&
      job.scopeId === scope.scopeId &&
      job.runId === metadata.runId &&
      job.policyDigest === policyDigest &&
      job.requiredChecksDigest === expectedRequiredChecksDigest &&
      sameTargetIdentity(job.target, target),
  );
  const bundles = metadata.coordination?.verificationBundles ?? [];
  const retainedEvidence = metadata.coordination?.verificationEvidence ?? [];
  const passedChecks = new Set<string>();

  for (const job of matchingJobs) {
    if (job.state !== 'passed') continue;
    const pin = policy.checks[job.checkId];
    if (
      !pin ||
      pin.profileVersion !== job.profileVersion ||
      pin.profileDigest !== job.profileDigest ||
      (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job policy pin does not match effectiveVerificationPolicy',
      );
    }
    const approvedManifest = config.approvedProfileManifests?.find(
      (entry) =>
        entry.checkId === job.checkId &&
        entry.profileVersion === job.profileVersion &&
        entry.profileDigest === job.profileDigest &&
        entry.inputsDigest === job.inputsDigest,
    );
    if (!approvedManifest) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job lacks matching approved profile manifest',
      );
    }
    const bundle = bundles.find(
      (entry) =>
        entry.transferKey === job.transferKey &&
        entry.scopeId === scope.scopeId &&
        entry.runId === metadata.runId &&
        entry.stage === 'qa' &&
        sameTargetIdentity(entry.target, target),
    );
    if (!bundle) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job lacks matching coordinator-verified bundle',
      );
    }
    if (
      job.acceptedGeneration === undefined ||
      job.latestGeneration !== job.acceptedGeneration ||
      !job.generations.every((entry) => entry.generation <= job.acceptedGeneration!) ||
      typeof job.acceptedAt !== 'string' ||
      parseStrictIsoTimestampMs(job.acceptedAt) === null ||
      !job.acceptedResult ||
      !job.acceptedAttestation ||
      !job.acceptedReportDigest ||
      !SHA256_DIGEST_RE.test(job.acceptedReportDigest) ||
      !job.acceptedEvidenceRef
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job lacks complete accepted result, generation, attestation, or evidenceRef',
      );
    }
    const gen = job.generations.find((entry) => entry.generation === job.acceptedGeneration);
    if (!gen || gen.state !== 'passed' || !gen.evidenceDigest) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job accepted generation is missing or not passed',
      );
    }
    const expectedRef = `vjob-evidence:${job.jobId}:g${gen.generation}:${job.acceptedResult.evidenceDigest}`;
    if (job.acceptedEvidenceRef !== expectedRef) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job acceptedEvidenceRef mismatch',
      );
    }
    const res = job.acceptedResult;
    if (
      res.outcome !== 'pass' ||
      !isPassVerificationReason(res.reason) ||
      res.stage !== 'qa' ||
      !sameTargetIdentity(res.target, target) ||
      res.checkId !== job.checkId ||
      res.profileVersion !== job.profileVersion ||
      res.profileDigest !== job.profileDigest ||
      res.policyDigest !== job.policyDigest ||
      res.inputDigest !== job.inputDigest ||
      res.requiredChecksDigest !== expectedRequiredChecksDigest ||
      res.assignmentGeneration !== gen.generation ||
      !timingSafeEqualHex(res.evidenceDigest, gen.evidenceDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job acceptedResult coordinates mismatch',
      );
    }
    const att = job.acceptedAttestation;
    const validAttSig =
      typeof att.signature === 'string' &&
      att.signature.length > 0 &&
      (() => {
        const buf = Buffer.from(att.signature, 'base64');
        return buf.length === 64 && buf.toString('base64') === att.signature;
      })();
    if (
      att.algorithm !== 'ed25519' ||
      typeof att.keyId !== 'string' ||
      att.keyId.length === 0 ||
      typeof att.issuedAt !== 'string' ||
      parseStrictIsoTimestampMs(att.issuedAt) === null ||
      typeof att.reprobeReceiptDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.reprobeReceiptDigest) ||
      typeof att.attestationDigest !== 'string' ||
      !SHA256_DIGEST_RE.test(att.attestationDigest) ||
      !validAttSig ||
      typeof att.nonceHash !== 'string' ||
      !SHA256_DIGEST_RE.test(att.nonceHash) ||
      !timingSafeEqualHex(att.nonceHash, gen.claimNonceHash) ||
      att.environmentId !== gen.environmentId ||
      !timingSafeEqualHex(att.inputBundleDigest, bundle.bundleDigest) ||
      !timingSafeEqualHex(att.evidenceBundleDigest, res.evidenceDigest) ||
      att.executorRef !== approvedManifest.executorRef ||
      att.sandboxBoundaryId !== approvedManifest.isolation.sandboxBoundary
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job acceptedAttestation mismatch',
      );
    }
    const verifierKey = config.verifierKeys?.find(
      (entry) =>
        entry.keyId === att.keyId &&
        entry.tenantId === metadata.tenantId &&
        entry.scopeId === scope.scopeId &&
        entry.poolId === gen.poolId &&
        entry.hostId === gen.hostId &&
        entry.revokedAt === null &&
        Date.parse(entry.expiresAt) > nowMs &&
        entry.allowedProfileDigests.includes(job.profileDigest) &&
        entry.allowedSandboxBoundaryIds.includes(approvedManifest.isolation.sandboxBoundary),
    );
    if (!verifierKey) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'QA verification job attestation signer key is missing, revoked, or expired',
      );
    }
    const retained = retainedEvidence.find(
      (entry) =>
        entry.evidenceRef === job.acceptedEvidenceRef &&
        entry.jobId === job.jobId &&
        entry.generation === gen.generation,
    );
    if (
      !retained ||
      !timingSafeEqualHex(retained.evidenceDigest, res.evidenceDigest) ||
      !timingSafeEqualHex(computeVerificationEvidenceDigest(retained.entries), res.evidenceDigest)
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'retained verification evidence missing or digest mismatch for QA job',
      );
    }
    assertApprovedManifestEvidenceEntries(approvedManifest.expectedEvidence, retained.entries);
    passedChecks.add(job.checkId);
  }

  if (expectedRequiredChecks.some((checkId) => !passedChecks.has(checkId))) {
    throw new PostboxError(
      'DEPENDENCY_BLOCKED',
      'cannot pass QA until all required QA-stage verification checks pass',
    );
  }
  return { expectedRequiredChecks, expectedRequiredChecksDigest };
}
