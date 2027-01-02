import { selectReworkBase } from './rework-base-authority';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { link, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolveTrustedDiffPaths } from '../adapters/candidate-preservation';
import { isAbsolute, join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import type Database from 'better-sqlite3';
import { initializePoolInviteSchema } from '../store/sqlite/schema';
import {
  SOURCE_BUNDLE_MAX_RAW_BYTES,
  assertAllowedSourceOnlyContent,
  computeCoordinatorSourceAttestationDigest,
  decodeStrictGitPath,
  computeSourceBundleDigest,
  computeSourceTreeManifestDigest,
  validateSourceOnlyBundleEntries,
  validateSourceOnlyBundlePath,
  type VerificationSourceBundleEntry,
} from '../adapters/candidate-preservation';
import { gitIsAncestor, resolveGitCommit, runGit, validSha } from '../adapters/git-guards';
import type { FactoryInvite } from '../contracts/factory-operator';
import {
  VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES,
  maxRunCharterBytes,
  parsePoolInviteInput,
  poolInviteContract,
  type PoolAssignmentFailureResult,
  type PoolGitStateInput,
  type PoolGitStateResult,
  type PoolPeerPreparationRequirement,
  type PoolInviteCreated,
  type PoolJoinConfig,
  type PoolJoinResult,
  type PoolPlanningAuthorityResult,
  type PoolPublicationInput,
  type PoolPublicationResult,
  type PoolQuotaReleaseInput,
  type PoolQuotaReleaseResult,
  type PoolRunCharterResult,
  type VerificationBundleReadOutput,
  type VerificationBundleUploadOutput,
} from '../contracts/runner-pool';
import { parseSharedInput } from '../contracts/shared';
import { systemClock, type Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { resolveFactoryOperator } from './factory-operator-context';
import { hasSharedScopeAuthority } from './shared-authorization';
import {
  activeOrClearedRecheckForTask,
  boundActiveRecheckForCandidate,
  boundRecheckForTaskReview,
} from '../domain/factory-legacy-recovery';
import { newCorrelationId, newId } from '../domain/ids';
import {
  normalizeSharedRole,
  type CanonicalSharedRole,
  type SharedAssignmentKind,
  type SharedAssignmentRecord,
  type SharedConfiguration,
  type SharedCoordinationState,
  type SharedCredential,
  type SharedDesignAuthorization,
  type SharedGrantRecord,
  type SharedLegacyVerificationRecheckRecord,
  type SharedRepositoryIdentity,
  type SharedRole,
  type SharedRunRecord,
  type SharedScopeRecord,
  type SharedVerificationBundleRecord,
  type SharedWaitingCandidateRecord,
  type VerificationTargetIdentity,
} from '../domain/shared';
import type { Task } from '../domain/types';
import type { CrossCrewDependency } from '../domain/cross-crew';
import type {
  ContributorPoolNodeView,
  PoolInvite,
  ProviderDriverId,
  PeerGitPreparation,
  QuotaWindowState,
} from '../domain/wave1-types';
import { hashToken } from '../http/auth';
import { logger } from '../obs/logger';
import {
  computeVerifiedDiffDigest,
  parseDiffTreeRawZ,
  sameTargetIdentity,
  type VerifiedDiffEntry,
} from '../domain/verification-diff';
import { canonicalCrewPayload, type Store } from '../store/store';
import type { BusService } from './bus';
import { sharedServiceAccess } from './shared-access';
import { resolveSharedDesignAuthorization } from './shared-design-authorization';
import {
  pendingBulletinBatch,
  restoreBulletins,
  sameBulletinBatch,
} from './shared/shared-coordination-queue';
import {
  computeWaitingCandidateProofDigest,
  deriveStageChecksWithActualPaths,
  evaluateWaitingCandidateBaseAuthoritySync,
  hasConflictingWaitingCandidateTaskAttemptGit,
  isDeliveryEnabled,
  pinnedStageChecks,
  validateWaitingCandidateAcceptedProofs,
  verifyWaitingCandidateBaseAuthority,
  type WaitingCandidateBaseAuthorityParams,
} from './shared';
import type { WakeupRegistry } from './wakeup';
import { affectedCrossCrewDependencies } from './shared/shared-cross-crew-dependencies';
import { automaticRetryProducer } from './shared/shared-worker-attention';

type VerifiedIdentity = { githubUserId: string; githubLogin: string };

export interface PoolInvitesOptions {
  coordinatorUrl: string;
  binaryBaseUrl: string;
  clock?: Clock;
  store: Store;
  /** The same registry object used by SharedService for authentication. */
  shared: SharedConfiguration;
  /** Pass the same database connection used by SqliteStore for atomic redemption. */
  database?: Database.Database;
  bus?: BusService;
  wakeup?: WakeupRegistry;
  reworkAffinitySeconds?: number;
  /** Trusted Git remote resolver. Defaults to the repository's canonical GitHub HTTPS URL. */
  publicationRemote?(scope: SharedRepositoryIdentity): string;
  /** Owner-private Git config for read-only authentication to private repositories. */
  publicationGitConfig?: string;
  /** Coordinator-selected base branch. Defaults to the scoped repository's HEAD. */
  publicationBaseBranch?: string;
  githubClientId?: string;
  /** Private directory for lease-authorized source and evidence snapshots. */
  artifactDirectory?: string;
  /** Private directory for coordinator-verified source-only verification bundles. */
  verificationBundleDirectory?: string;
  /** Coordinator-authorized local/bare Git repository path for source-only tree verification. */
  verificationBundleRepoPath?(scope: SharedRepositoryIdentity): string;
  /** Verify the authenticated GitHub user and their access to the scoped repository. */
  verifyGitHubIdentity(
    token: string,
    repository: SharedRepositoryIdentity,
  ): Promise<VerifiedIdentity | null>;
}

/** Assignment recovery needs shared authority and storage, without pool onboarding. */
type PoolServiceOptions = Omit<
  PoolInvitesOptions,
  'coordinatorUrl' | 'binaryBaseUrl' | 'verifyGitHubIdentity'
> &
  Partial<Pick<PoolInvitesOptions, 'coordinatorUrl' | 'binaryBaseUrl' | 'verifyGitHubIdentity'>>;

type StoredInvite = PoolInvite &
  Pick<SharedScopeRecord, 'scopeId' | 'installationId' | 'repositoryId'>;

/**
 * Redemption and operator management share one store: every read below observes a
 * `revoke` immediately, so a revoked invite can no longer be consumed.
 */
interface InviteStorage {
  insert(invite: StoredInvite): void;
  find(tenantId: string, hash: string): StoredInvite | undefined;
  consume(invite: StoredInvite, at: string): void;
  list(tenantId: string, filter?: { scopeId?: string; includeRevoked?: boolean }): StoredInvite[];
  findById(tenantId: string, inviteId: string): StoredInvite | undefined;
  /** Idempotent: an existing `revokedAt` is preserved; undefined when the invite is unknown. */
  revoke(tenantId: string, inviteId: string, revokedAt: string): StoredInvite | undefined;
  saveCredential(tenantId: string, credential: SharedCredential): void;
  /** Live, unrevoked credentials only. */
  loadCredentials(tenantId: string, at: string): SharedCredential[];
  /** Persist the revocation; true when a stored credential with that id exists (now revoked). */
  revokeCredential(tenantId: string, credentialId: string, revokedAt: string): boolean;
}

const exhausted = () => new PostboxError('CONFLICT', 'pool invite has no uses remaining');
const staleAssignment = () =>
  new PostboxError('STALE_ASSIGNMENT', 'current matching assignment required');
/** Operator-facing identifiers are opaque strings bounded like the 057 `id` schema. */
function requireIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128)
    throw new PostboxError('BAD_REQUEST', `${label} must be a 1..128 character identifier`);
  return value;
}

function validArtifactPath(path: string) {
  return (
    !/[\\\x00-\x1f\x7f]/.test(path) &&
    path
      .split('/')
      .every(
        (part) =>
          part && !['.', '..', '.git', '.aws', '.ssh'].includes(part) && !part.startsWith('.env'),
      )
  );
}

type PublicationTarget = Pick<PublicationRecord, 'runId' | 'taskId' | 'attempt'>;
type AttemptSource = {
  assignmentId: string;
  sourceDigest: string;
  reviewedSha: string;
};
type PublicationConfirmation = Extract<PoolPublicationInput, { action: 'confirm' }>;
interface PublicationRecord {
  scopeId: string;
  runId: string;
  taskId: string;
  attempt: number;
  assignmentId: string;
  sourceDigest: string;
  baseSha: string;
  reviewedSha: string;
  integratedSha: string | null;
  state: 'intent' | 'published' | 'conflict' | 'retired';
  updatedAt: string;
}
type AssignmentAuthority = Omit<PoolQuotaReleaseInput, 'provider' | 'resetsAt'> & {
  provider?: ProviderDriverId;
};

function githubPublicationRemote({ owner, repository }: SharedRepositoryIdentity): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}.git`;
}

const TERMINAL_RUN_STATES = new Set(['done', 'failed', 'stopped']);
const COMPLETED_PLANNING_CONFLICT_NOTE =
  ' Completed planning cannot authorize conflict repair; the run is paused for operator recovery.';
const VBUNDLE_GIT_TIMEOUT_MS = 15_000;
const VBUNDLE_GIT_MAX_STDERR_BYTES = 64 * 1024;
const VBUNDLE_MAX_FILE_BYTES = 8 * 1024 * 1024;
const VBUNDLE_MAX_FILES = 10_000;
const VBUNDLE_LS_TREE_META = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})$/;
const VBUNDLE_DIFF_META = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/;

function privateGitConfig(path: string): string {
  const stat = lstatSync(path);
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== path ||
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error('pool publication Git config must be a canonical owner-private file');
  return path;
}

function assertPrivateRegularFileDescriptor(
  stat: { isFile(): boolean; mode: number; uid: number; size: number },
  maxBytes: number,
  label: string,
): void {
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new PostboxError('FORBIDDEN', `${label} must be an owner-private regular file`);
  }
  if (stat.size > maxBytes) {
    throw new PostboxError('CONFLICT', `${label} exceeds size limit`);
  }
}

function readPrivateFileBoundedSync(
  path: string,
  maxBytes: number,
  label = 'stored verification bundle',
): string {
  if (!isAbsolute(path)) {
    throw new PostboxError('FORBIDDEN', `${label} path must be absolute`);
  }
  const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
  const fd = openSync(path, fsConstants.O_RDONLY | oNoFollow);
  try {
    const stat = fstatSync(fd);
    assertPrivateRegularFileDescriptor(stat, maxBytes, label);
    if (realpathSync(path) !== path) {
      throw new PostboxError('FORBIDDEN', `${label} path must be canonical`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const toRead = Math.min(scratch.length, remaining);
      const n = readSync(fd, scratch, 0, toRead, total);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new PostboxError('CONFLICT', `${label} exceeds size limit`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

async function readPrivateFileBounded(
  path: string,
  maxBytes: number,
  label = 'stored verification bundle',
): Promise<string> {
  if (!isAbsolute(path)) {
    throw new PostboxError('FORBIDDEN', `${label} path must be absolute`);
  }
  const oNoFollow = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await open(path, fsConstants.O_RDONLY | oNoFollow);
  try {
    const stat = await handle.stat();
    assertPrivateRegularFileDescriptor(stat, maxBytes, label);
    if (realpathSync(path) !== path) {
      throw new PostboxError('FORBIDDEN', `${label} path must be canonical`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await handle.read(scratch, 0, toRead, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new PostboxError('CONFLICT', `${label} exceeds size limit`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function verifyRemoteRunBase(
  remote: string,
  pin: Extract<PoolGitStateInput, { action: 'pin_run' }>,
  configuredBranch?: string,
  config?: string,
): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'postbox-run-base-'));
  let heads: string;
  try {
    await runGit(scratch, ['init', '--bare', '--object-format=sha1']);
    const result = await runGit(
      scratch,
      [
        ...(config ? ['-c', `include.path=${privateGitConfig(config)}`] : []),
        '-c',
        'http.followRedirects=false',
        'ls-remote',
        '--symref',
        '--',
        remote,
        'HEAD',
        'refs/heads/*',
      ],
      { timeoutMs: 8_000 },
    );
    heads = result.stdout;
  } catch {
    throw new PostboxError('EXTERNAL_UNAVAILABLE', 'could not verify the remote run base');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const prefix = 'refs/heads/';
  const remoteHeads = new Map<string, string>();
  let defaultBranch: string | undefined;
  for (const line of heads.split('\n')) {
    const [value, ref] = line.split('\t');
    if (!value || !ref) continue;
    if (ref === 'HEAD' && value.startsWith(`ref: ${prefix}`))
      defaultBranch = value.slice(`ref: ${prefix}`.length);
    if (ref.startsWith(prefix)) remoteHeads.set(ref, value);
  }
  const expectedBranch = configuredBranch?.replace(/^refs\/heads\//, '') ?? defaultBranch;
  if (
    !expectedBranch ||
    pin.baseBranch !== expectedBranch ||
    remoteHeads.get(`${prefix}${expectedBranch}`) !== pin.baseSha
  ) {
    throw new PostboxError('CONFLICT', 'run base does not match the authorized remote branch tip');
  }
}

async function verifyPublicationTip(
  remote: string,
  input: PublicationConfirmation,
  intent: PublicationRecord,
  previousTips: string[],
  config?: string,
): Promise<string> {
  const ancestry: Array<[string, string]> = [
    [intent.baseSha, intent.reviewedSha],
    [intent.reviewedSha, input.integratedSha],
  ];
  if (intent.integratedSha) ancestry.push([intent.integratedSha, input.integratedSha]);
  return verifyRemoteRunTip(
    remote,
    intent.runId,
    ancestry,
    [input.integratedSha, ...previousTips],
    config,
  );
}

/** Verify receipts against the fetched remote, never a contributor's local repository. */
async function verifyRemoteRunTip(
  remote: string,
  runId: string,
  ancestry: Array<[string, string]>,
  requiredTips: string[],
  config?: string,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]+$/.test(runId))
    throw new PostboxError('BAD_REQUEST', 'invalid Git run branch identifier');
  const ref = `refs/heads/postbox/run-${runId}`;
  const scratch = await mkdtemp(join(tmpdir(), 'postbox-confirm-'));
  try {
    let observed: string;
    try {
      await runGit(scratch, ['init', '--bare', '--object-format=sha1']);
      await runGit(
        scratch,
        [
          ...(config ? ['-c', `include.path=${privateGitConfig(config)}`] : []),
          '-c',
          'http.followRedirects=false',
          'fetch',
          '--no-tags',
          '--no-recurse-submodules',
          '--filter=tree:0',
          '--',
          remote,
          ref,
        ],
        { timeoutMs: 8_000 },
      );
      observed = await resolveGitCommit(scratch, 'FETCH_HEAD');
    } catch {
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'could not verify the remote run branch');
    }
    for (const [ancestor, descendant] of [
      ...ancestry,
      ...requiredTips.map((sha): [string, string] => [sha, observed]),
    ]) {
      if (!(await gitIsAncestor(scratch, ancestor, descendant).catch(() => false)))
        throw new PostboxError('CONFLICT', 'Git ancestry does not verify the publication receipt');
    }
    return observed;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function matchesSession(
  assignment: Pick<SharedAssignmentRecord, 'sessionId' | 'generation'>,
  session: { sessionId: string; generation: number },
): boolean {
  return assignment.sessionId === session.sessionId && assignment.generation === session.generation;
}

function leaseCurrent(assignment: SharedAssignmentRecord, now: number): boolean {
  return (
    assignment.state === 'active' &&
    [
      assignment.leaseExpiresAt,
      assignment.noProgressDeadlineAt,
      assignment.continuousDeadlineAt,
    ].every((deadline) => Date.parse(deadline) > now)
  );
}

function currentOutcome(
  coordination: SharedCoordinationState,
  task: Task,
  attempt: number = task.attempt,
) {
  return coordination.outcomes.find(
    (outcome) =>
      outcome.taskId === task.id && outcome.attempt === attempt && outcome.outcome === 'completed',
  );
}

function acceptedTaskOutcome(
  store: Store,
  coordination: SharedCoordinationState,
  task: Task,
  requiredChecks: string[],
  assignmentId?: string,
  reviewIndependence: SharedScopeRecord['reviewIndependence'] = 'distinct_user',
  metadata?: SharedRunRecord,
) {
  if (task.state !== 'completed') return undefined;
  const anyRecheck = metadata ? activeOrClearedRecheckForTask(metadata, task) : undefined;
  const clearedRecheck =
    metadata && anyRecheck
      ? boundRecheckForTaskReview({ metadata, task, mode: 'cleared' })
      : undefined;
  if (anyRecheck && !clearedRecheck) return undefined;
  const sourceAttempt = clearedRecheck?.sourceAttempt;
  if (clearedRecheck) {
    const attemptGit = store.getTaskAttemptGit(
      task.tenantId,
      task.crewRunId,
      task.id,
      clearedRecheck.sourceAttempt,
    );
    if (
      !attemptGit ||
      attemptGit.baseSha !== clearedRecheck.baseSha ||
      attemptGit.reviewedSha !== clearedRecheck.commitSha
    ) {
      return undefined;
    }
  }
  const outcome = currentOutcome(coordination, task, sourceAttempt);
  if (
    !outcome?.sourceDigest ||
    (clearedRecheck &&
      (outcome.assignmentId !== clearedRecheck.priorProducerAssignmentId ||
        outcome.sourceDigest !== clearedRecheck.sourceDigest ||
        outcome.checksDigest !== clearedRecheck.checksDigest)) ||
    !requiredChecks.every((name) =>
      outcome.checks.some((check) => check.name === name && check.status === 'pass'),
    )
  )
    return undefined;
  const producer = coordination.assignments.find(
    (assignment) => assignment.assignmentId === outcome.assignmentId,
  );
  const producerAccepted =
    producer?.kind === 'work' &&
    (clearedRecheck
      ? producer.state === 'fenced' &&
        producer.assignmentId === clearedRecheck.priorProducerAssignmentId
      : producer.state === 'completed');
  if (!producer || !producerAccepted) return undefined;
  const artifacts = outcome.artifacts.filter((artifact) =>
    artifact.shareWithTaskIds.includes(task.id),
  );
  if (
    !artifacts.some(
      (artifact) => artifact.kind === 'source' && artifact.digest === outcome.sourceDigest,
    ) ||
    ![outcome.evidenceDigest, ...outcome.checks.map((check) => check.evidenceDigest)].every(
      (digest) =>
        artifacts.some((artifact) => artifact.kind === 'evidence' && artifact.digest === digest),
    )
  )
    return undefined;
  const accepted = store
    .listReviewsForTask(task.id)
    .some(
      (review) =>
        review.attempt === task.attempt &&
        review.decision === 'SHIP' &&
        (!clearedRecheck || review.id === clearedRecheck.clearedByReviewId) &&
        coordination.reviewBindings.some(
          (binding) =>
            binding.reviewId === review.id &&
            binding.taskId === task.id &&
            binding.attempt === task.attempt &&
            binding.sourceDigest === outcome.sourceDigest &&
            binding.checksDigest === outcome.checksDigest &&
            (assignmentId === undefined || binding.assignmentId === assignmentId) &&
            (reviewIndependence === 'distinct_member' ||
              binding.reviewerUserId !== producer.userId) &&
            binding.reviewerMemberId !== producer.memberId &&
            coordination.assignments.some(
              (assignment) =>
                assignment.assignmentId === binding.assignmentId &&
                assignment.kind === 'review' &&
                assignment.state === 'reviewed' &&
                assignment.userId === binding.reviewerUserId &&
                assignment.memberId === binding.reviewerMemberId &&
                assignment.sourceDigest === outcome.sourceDigest,
            ),
        ),
    );
  return accepted
    ? {
        outcome,
        ...(sourceAttempt !== undefined ? { sourceAttempt } : {}),
        ...(clearedRecheck ? { clearedRecheck } : {}),
      }
    : undefined;
}

function dependencyAccepted(
  store: Store,
  coordination: SharedCoordinationState,
  task: Task,
  requiredChecks: string[],
  assignmentId?: string,
  reviewIndependence: SharedScopeRecord['reviewIndependence'] = 'distinct_user',
  metadata?: SharedRunRecord,
): boolean {
  return Boolean(
    acceptedTaskOutcome(
      store,
      coordination,
      task,
      requiredChecks,
      assignmentId,
      reviewIndependence,
      metadata,
    ),
  );
}

function memoryInviteStorage(): InviteStorage {
  const invites = new Map<string, StoredInvite>();
  const entry = (tenantId: string, inviteId: string) =>
    [...invites.values()].find(
      (invite) => invite.tenantId === tenantId && invite.inviteId === inviteId,
    );
  return {
    insert: (invite) => void invites.set(invite.codeHash, structuredClone(invite)),
    find(tenantId, hash) {
      const invite = invites.get(hash);
      return invite?.tenantId === tenantId ? structuredClone(invite) : undefined;
    },
    consume(invite, at) {
      // Same guard as the SQLite statement: the stored record, not the caller's
      // snapshot, decides whether a use remains.
      const current = invites.get(invite.codeHash);
      if (
        !current ||
        current.revokedAt !== null ||
        !(current.expiresAt > at) ||
        current.usedCount >= current.maxUses
      )
        throw exhausted();
      invites.set(invite.codeHash, { ...current, usedCount: current.usedCount + 1 });
    },
    list(tenantId, filter) {
      return [...invites.values()]
        .filter(
          (invite) =>
            invite.tenantId === tenantId &&
            (filter?.scopeId === undefined || invite.scopeId === filter.scopeId) &&
            (filter?.includeRevoked === true || invite.revokedAt === null),
        )
        .sort(
          (a, b) => b.createdAt.localeCompare(a.createdAt) || a.inviteId.localeCompare(b.inviteId),
        )
        .map((invite) => structuredClone(invite));
    },
    findById(tenantId, inviteId) {
      const invite = entry(tenantId, inviteId);
      return invite && structuredClone(invite);
    },
    revoke(tenantId, inviteId, revokedAt) {
      const current = entry(tenantId, inviteId);
      if (!current) return undefined;
      const revoked = current.revokedAt === null ? { ...current, revokedAt } : current;
      invites.set(revoked.codeHash, revoked);
      return structuredClone(revoked);
    },
    // Memory storage never persists credentials; the registry is the only copy.
    saveCredential() {},
    loadCredentials: () => [],
    revokeCredential: () => false,
  };
}

type InviteRow = Omit<StoredInvite, 'allowedRoles' | 'allowedCapabilities'> & {
  allowedRoles: string;
  allowedCapabilities?: string | null;
};

function sqliteInviteStorage(database: Database.Database): InviteStorage {
  // Onboarded credentials persist by hash alongside the existing shared grants.
  // SharedService still resolves all shared bearers using its existing registry.
  initializePoolInviteSchema(database);
  const pin = database.prepare(`INSERT INTO pool_invite_scope
    (invite_id, scope_id, installation_id, repository_id, allowed_capabilities) VALUES (?, ?, ?, ?, ?)`);
  const insert = database.prepare(`INSERT INTO pool_invite (
    invite_id, tenant_id, code_hash, repo_scope, allowed_roles, max_slots_ceiling,
    expires_at, max_uses, used_count, created_by_actor_id, created_at, revoked_at
  ) VALUES (
    @inviteId, @tenantId, @codeHash, @repoScope, @allowedRoles, @maxSlotsCeiling,
    @expiresAt, @maxUses, @usedCount, @createdByActorId, @createdAt, @revokedAt
  )`);
  const inviteColumns = `invite.invite_id AS inviteId, tenant_id AS tenantId, code_hash AS codeHash,
    repo_scope AS repoScope, allowed_roles AS allowedRoles, max_slots_ceiling AS maxSlotsCeiling,
    expires_at AS expiresAt, max_uses AS maxUses, used_count AS usedCount,
    created_by_actor_id AS createdByActorId, created_at AS createdAt, revoked_at AS revokedAt,
    scope_id AS scopeId, installation_id AS installationId, repository_id AS repositoryId,
    allowed_capabilities AS allowedCapabilities
    FROM pool_invite AS invite JOIN pool_invite_scope AS pinned USING (invite_id)`;
  const query = database.prepare<[string, string], InviteRow>(
    `SELECT ${inviteColumns} WHERE tenant_id = ? AND code_hash = ?`,
  );
  const byId = database.prepare<[string, string], InviteRow>(
    `SELECT ${inviteColumns} WHERE tenant_id = ? AND invite.invite_id = ?`,
  );
  // `revoked_at IS NULL OR ? = 1` includes revoked rows only on request; `? IS NULL
  // OR scope_id = ?` makes the scope filter optional.
  const listQuery = database.prepare<[string, number, string | null, string | null], InviteRow>(
    `SELECT ${inviteColumns}
    WHERE tenant_id = ? AND (revoked_at IS NULL OR ? = 1) AND (? IS NULL OR scope_id = ?)
    ORDER BY created_at DESC, invite.invite_id`,
  );
  const consume = database.prepare(`UPDATE pool_invite SET used_count = used_count + 1
    WHERE tenant_id = ? AND invite_id = ? AND revoked_at IS NULL AND expires_at > ?
      AND used_count < max_uses`);
  // Idempotent at the statement level: a second revocation leaves the first timestamp.
  const revoke = database.prepare(`UPDATE pool_invite SET revoked_at = ?
    WHERE tenant_id = ? AND invite_id = ? AND revoked_at IS NULL`);
  const saveCredential = database.prepare(`INSERT INTO pool_runner_credential
    (tenant_id, credential_id, expires_at, payload) VALUES (?, ?, ?, ?)`);
  const loadCredentials = database.prepare<[string, string], { payload: string }>(
    'SELECT payload FROM pool_runner_credential WHERE tenant_id = ? AND expires_at > ?',
  );
  const readCredential = database.prepare<[string, string], { payload: string }>(
    'SELECT payload FROM pool_runner_credential WHERE tenant_id = ? AND credential_id = ?',
  );
  const writeCredential = database.prepare(
    'UPDATE pool_runner_credential SET payload = ? WHERE tenant_id = ? AND credential_id = ?',
  );
  const toInvite = (row: InviteRow): StoredInvite => {
    const { allowedCapabilities, ...rest } = row;
    return {
      ...rest,
      allowedRoles: JSON.parse(row.allowedRoles) as PoolInvite['allowedRoles'],
      ...(allowedCapabilities !== null && allowedCapabilities !== undefined
        ? { allowedCapabilities: JSON.parse(allowedCapabilities) as string[] }
        : {}),
    };
  };
  return {
    insert(invite) {
      insert.run({ ...invite, allowedRoles: JSON.stringify(invite.allowedRoles) });
      pin.run(
        invite.inviteId,
        invite.scopeId,
        invite.installationId,
        invite.repositoryId,
        invite.allowedCapabilities !== undefined
          ? JSON.stringify(invite.allowedCapabilities)
          : null,
      );
    },
    find(tenantId, hash) {
      const row = query.get(tenantId, hash);
      return row && toInvite(row);
    },
    list: (tenantId, filter) =>
      listQuery
        .all(
          tenantId,
          filter?.includeRevoked === true ? 1 : 0,
          filter?.scopeId ?? null,
          filter?.scopeId ?? null,
        )
        .map(toInvite),
    findById(tenantId, inviteId) {
      const row = byId.get(tenantId, inviteId);
      return row && toInvite(row);
    },
    revoke(tenantId, inviteId, revokedAt) {
      revoke.run(revokedAt, tenantId, inviteId);
      const row = byId.get(tenantId, inviteId);
      return row && toInvite(row);
    },
    consume(invite, at) {
      if (consume.run(invite.tenantId, invite.inviteId, at).changes !== 1) throw exhausted();
    },
    saveCredential: (tenantId, credential) =>
      void saveCredential.run(
        tenantId,
        credential.id,
        credential.expiresAt,
        JSON.stringify(credential),
      ),
    // A durably revoked credential never reloads after a restart.
    loadCredentials: (tenantId, at) =>
      loadCredentials
        .all(tenantId, at)
        .map(({ payload }) => JSON.parse(payload) as SharedCredential)
        .filter((credential) => credential.revokedAt === null),
    revokeCredential(tenantId, credentialId, revokedAt) {
      const row = readCredential.get(tenantId, credentialId);
      if (!row) return false;
      const credential = JSON.parse(row.payload) as SharedCredential;
      if (credential.revokedAt === null) {
        credential.revokedAt = revokedAt;
        writeCredential.run(JSON.stringify(credential), tenantId, credentialId);
      }
      return true;
    },
  };
}

function safeOrigin(value: string): URL {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'pool URLs require HTTPS or loopback HTTP and cannot include credentials, queries or fragments',
    );
  }
  return url;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const sharedRoles: Record<
  PoolInvite['allowedRoles'][number],
  { roles: SharedRole[]; capabilities?: string[] }
> = {
  pm: { roles: ['planner'] },
  dev: { roles: ['worker'] },
  reviewer: { roles: ['reviewer'] },
  // The v1 pool contract carries QA through the capability list.
  qa: { roles: [], capabilities: ['qa'] },
};
const assignmentRoles: Record<SharedAssignmentKind, CanonicalSharedRole> = {
  planning: 'planner',
  coordination: 'planner',
  work: 'worker',
  review: 'reviewer',
  qa: 'qa',
};

function hasRole(
  authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
  role: CanonicalSharedRole,
) {
  return (
    authority.roles.some((granted) => normalizeSharedRole(granted) === role) ||
    (role === 'qa' && authority.capabilities.includes('qa'))
  );
}

const publicationColumns = `scope_id AS scopeId, crew_run_id AS runId, task_id AS taskId, attempt,
  assignment_id AS assignmentId, source_digest AS sourceDigest, base_sha AS baseSha,
  reviewed_sha AS reviewedSha, integrated_sha AS integratedSha, state, updated_at AS updatedAt`;

export class PoolInvitesService {
  private readonly tenantId: string;

  /** Read-only lookup for coordinator-authorized source-only verification bundle repository path. */
  getVerificationBundleRepoPath(scope: SharedRepositoryIdentity): string | undefined {
    return this.options.verificationBundleRepoPath?.(scope);
  }
  private readonly storage: InviteStorage;
  private readonly onboarding?: {
    coordinatorUrl: string;
    binaryBaseUrl: string;
    binaryProtocol: string;
    verifyGitHubIdentity: PoolInvitesOptions['verifyGitHubIdentity'];
  };
  private readonly clock: Clock;
  private readonly reworkAffinityMs: number;
  private readonly quotaStates = new Map<string, QuotaWindowState>();

  constructor(private readonly options: PoolServiceOptions) {
    this.tenantId = `shared:${options.shared.collaborationId}`;
    this.clock = options.clock ?? systemClock;
    const affinity = options.reworkAffinitySeconds ?? 45;
    this.reworkAffinityMs =
      (Number.isFinite(affinity) ? Math.min(600, Math.max(0, affinity)) : 45) * 1000;
    if (
      options.coordinatorUrl !== undefined ||
      options.binaryBaseUrl !== undefined ||
      options.verifyGitHubIdentity !== undefined
    ) {
      if (
        options.coordinatorUrl === undefined ||
        options.binaryBaseUrl === undefined ||
        options.verifyGitHubIdentity === undefined
      )
        throw new Error(
          'pool onboarding requires coordinator URL, binary URL, and identity verifier',
        );
      const coordinator = safeOrigin(options.coordinatorUrl);
      if (coordinator.pathname !== '/') throw new Error('coordinator URL must be an origin');
      const binaries = safeOrigin(options.binaryBaseUrl);
      this.onboarding = {
        coordinatorUrl: coordinator.origin,
        binaryBaseUrl: binaries.href.replace(/\/+$/, ''),
        binaryProtocol: binaries.protocol.slice(0, -1),
        verifyGitHubIdentity: options.verifyGitHubIdentity,
      };
    }
    if (options.database) {
      const sharesTransaction = options.store.transaction(
        () => options.database?.inTransaction === true,
      );
      if (!sharesTransaction)
        throw new Error('pool invite storage must share the coordinator store database connection');
    }
    this.storage = options.database ? sqliteInviteStorage(options.database) : memoryInviteStorage();
    for (const credential of this.storage.loadCredentials(
      this.tenantId,
      this.clock.now().toISOString(),
    )) {
      if (!options.shared.credentials.some(({ id }) => id === credential.id))
        options.shared.credentials.push(credential);
    }
  }

  private requireOnboarding() {
    if (!this.onboarding)
      throw new PostboxError('UNSUPPORTED_CAPABILITY', 'pool onboarding is not configured');
    return this.onboarding;
  }

  create(bearer: string | undefined, raw: unknown): PoolInviteCreated {
    return this.createWithOperator(() => this.operator(bearer), raw);
  }

  /** Server-owned portal context; never accepted from an HTTP or MCP request body. */
  createAuthenticatedOperator(
    authenticate: () => SharedCredential,
    raw: unknown,
  ): PoolInviteCreated {
    return this.createWithOperator(
      () => resolveFactoryOperator(authenticate, this.options.shared, this.clock.now()),
      raw,
    );
  }

  private createWithOperator(
    authenticate: () => SharedCredential,
    raw: unknown,
  ): PoolInviteCreated {
    const asserted = authenticate();
    const subject = { id: asserted.id, userId: asserted.userId, poolId: asserted.poolId };
    const input = parsePoolInviteInput(poolInviteContract.create.inputSchema, raw);
    const onboarding = this.requireOnboarding();
    if (input.allowedCapabilities?.includes('qa')) {
      throw new PostboxError(
        'INVALID_BODY',
        'qa capability is controlled by allowedRoles, not allowedCapabilities',
      );
    }
    return this.options.store.transaction(() => {
      const operator = authenticate();
      if (
        operator.id !== subject.id ||
        operator.userId !== subject.userId ||
        operator.poolId !== subject.poolId
      )
        throw new PostboxError('FORBIDDEN', 'operator identity changed during invite creation');
      const scope = this.scope(input.repoScope);
      if (!this.operatorOwns(operator, scope))
        throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository scope');
      const inviteCode = randomBytes(32).toString('base64url');
      const repoScope = `${scope.owner}/${scope.repository}`.toLowerCase();
      const now = this.clock.now();
      const invite: PoolInviteCreated['invite'] = {
        inviteId: newId(),
        tenantId: this.tenantId,
        repoScope,
        allowedRoles: input.allowedRoles,
        ...(input.allowedCapabilities !== undefined
          ? { allowedCapabilities: input.allowedCapabilities }
          : {}),
        maxSlotsCeiling: Math.min(input.maxSlotsCeiling ?? 1, scope.maxConcurrent),
        maxUses: input.maxUses ?? 1,
        usedCount: 0,
        expiresAt: new Date(
          now.getTime() + (input.expiresInSeconds ?? 3_600) * 1_000,
        ).toISOString(),
        createdAt: now.toISOString(),
        createdByActorId: operator.userId,
        revokedAt: null,
      };
      this.storage.insert({
        ...invite,
        codeHash: hashToken(inviteCode),
        scopeId: scope.scopeId,
        installationId: scope.installationId,
        repositoryId: scope.repositoryId,
      });
      const inviteUrl = `${onboarding.coordinatorUrl}/join/${inviteCode}`;
      this.options.store.afterCommit(() =>
        logger.info(
          {
            correlationId: input.correlationId,
            inviteId: invite.inviteId,
            scopeId: scope.scopeId,
            actorId: operator.userId,
          },
          'pool invite created',
        ),
      );
      return {
        inviteCode,
        inviteUrl,
        invite,
        installCommand: `curl -fsSL ${shellQuote(inviteUrl)} | sh`,
      };
    });
  }

  /**
   * Operator view of invites over the same store that redeems them. Revoked
   * invites are hidden unless requested; no code or code hash is ever returned.
   */
  list(
    bearer: string | undefined,
    filter?: { scopeId?: string; includeRevoked?: boolean },
  ): FactoryInvite[] {
    const operator = this.operator(bearer);
    const covers = this.scopeAuthority(operator);
    const wanted =
      filter?.scopeId === undefined ? undefined : requireIdentifier(filter.scopeId, 'scopeId');
    if (wanted !== undefined) {
      if (!this.options.store.getSharedScope(this.tenantId, wanted))
        throw new PostboxError('NOT_FOUND', 'scope not found');
      if (!covers(wanted))
        throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository scope');
    }
    const now = this.clock.now().getTime();
    return this.storage
      .list(this.tenantId, { scopeId: wanted, includeRevoked: filter?.includeRevoked === true })
      .filter((invite) => covers(invite.scopeId))
      .map((invite) => this.projectInvite(invite, now));
  }

  /** Idempotent revocation; the invite's scope authority is verified before any mutation. */
  revoke(bearer: string | undefined, inviteId: string): FactoryInvite {
    const operator = this.operator(bearer);
    const id = requireIdentifier(inviteId, 'inviteId');
    return this.options.store.transaction(() => {
      const existing = this.storage.findById(this.tenantId, id);
      if (!existing) throw new PostboxError('NOT_FOUND', 'invite not found');
      this.requireOperatorScope(operator, existing.scopeId);
      const now = this.clock.now();
      const revoked = this.storage.revoke(this.tenantId, id, now.toISOString());
      if (!revoked) throw new PostboxError('NOT_FOUND', 'invite not found');
      this.options.store.afterCommit(() =>
        logger.info(
          {
            inviteId: revoked.inviteId,
            scopeId: revoked.scopeId,
            repoScope: revoked.repoScope,
            actorId: operator.userId,
            alreadyRevoked: existing.revokedAt !== null,
          },
          'pool invite revoked',
        ),
      );
      return this.projectInvite(revoked, now.getTime());
    });
  }

  /**
   * Durable revocation of an onboarded runner's credential. The registry entry
   * SharedService authenticates against is marked in place, and the persisted copy
   * is updated so a coordinator restart cannot resurrect it.
   */
  revokeRunnerCredential(
    bearer: string | undefined,
    credentialId: string,
    revokedAt?: string,
  ): void {
    const operator = this.operator(bearer);
    const id = requireIdentifier(credentialId, 'credentialId');
    if (id === operator.id)
      throw new PostboxError('FORBIDDEN', 'operator cannot revoke their own credential');
    const covers = this.scopeAuthority(operator);
    this.options.store.transaction(() => {
      const at = revokedAt ?? this.clock.now().toISOString();
      const credential = this.options.shared.credentials.find((entry) => entry.id === id);
      // Covered only when every scope the credential grants is inside the operator's authority.
      if (credential && !(credential.scopeIds.length > 0 && credential.scopeIds.every(covers)))
        throw new PostboxError('FORBIDDEN', 'operator lacks authority for this runner credential');
      // In place: SharedService reads this same registry object on every request.
      if (credential && credential.revokedAt === null) credential.revokedAt = at;
      this.storage.revokeCredential(this.tenantId, id, at);
      this.options.store.afterCommit(() =>
        logger.info(
          {
            credentialId: id,
            poolId: credential?.poolId ?? null,
            scopeIds: credential?.scopeIds ?? [],
            actorId: operator.userId,
          },
          'pool runner credential revoked',
        ),
      );
    });
  }

  async join(raw: unknown): Promise<PoolJoinResult> {
    const input = parsePoolInviteInput(poolInviteContract.join.inputSchema, raw);
    const onboarding = this.requireOnboarding();
    const candidate = this.redeemableInvite(input.inviteCode);
    const knownScope = this.inviteScope(candidate);
    const { installationId, repositoryId, owner, repository } = knownScope;
    let identity: VerifiedIdentity | null;
    try {
      identity = await onboarding.verifyGitHubIdentity(input.githubToken, {
        installationId,
        repositoryId,
        owner,
        repository,
      });
    } catch {
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'GitHub identity verification unavailable');
    }
    if (
      !identity ||
      typeof identity.githubUserId !== 'string' ||
      typeof identity.githubLogin !== 'string' ||
      !/^[1-9][0-9]{0,29}$/.test(identity.githubUserId) ||
      !/^[A-Za-z0-9-]{1,39}$/.test(identity.githubLogin)
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'GitHub identity could not be verified for this repository',
      );
    }
    const { githubUserId, githubLogin } = identity;

    return this.options.store.transaction(() => {
      const invite = this.redeemableInvite(input.inviteCode);
      const scope = this.inviteScope(invite);
      const roles = invite.allowedRoles.flatMap((role) => sharedRoles[role].roles);
      if (
        scope.allowedPoolIds.length >= 32 ||
        (roles.includes('planner') && scope.plannerPoolIds.length >= 32)
      ) {
        throw new PostboxError(
          'CAPACITY_EXCEEDED',
          'repository pool has reached its configured capacity',
        );
      }
      const now = this.clock.now();
      const at = now.toISOString();
      const poolId = newId();
      const userId = `github:${githubUserId}`;
      const maxSlots = Math.min(input.maxSlots, invite.maxSlotsCeiling, scope.maxConcurrent);
      const workspaces = Array.from({ length: maxSlots }, () => ({
        id: newId(),
        repositoryId,
        isolation: 'isolated' as const,
      }));
      const roleCapabilities = invite.allowedRoles.flatMap(
        (role) => sharedRoles[role].capabilities ?? [],
      );
      if (input.capabilities?.includes('qa') && !invite.allowedRoles.includes('qa')) {
        throw new PostboxError('FORBIDDEN', 'qa capability is not permitted by invite');
      }
      if (input.capabilities !== undefined && invite.allowedCapabilities !== undefined) {
        for (const tag of input.capabilities) {
          if (tag === 'qa') continue;
          if (!invite.allowedCapabilities.includes(tag)) {
            throw new PostboxError(
              'FORBIDDEN',
              `requested capability "${tag}" is not permitted by invite`,
            );
          }
        }
      }
      const extraCapabilities =
        input.capabilities !== undefined ? input.capabilities : (invite.allowedCapabilities ?? []);
      const capabilities = [...new Set([...roleCapabilities, ...extraCapabilities])];
      const grant: SharedGrantRecord = {
        tenantId: this.tenantId,
        scopeId: scope.scopeId,
        poolId,
        ownerUserId: userId,
        roles,
        capabilities,
        workspaces,
        maxConcurrent: maxSlots,
        enabled: true,
        revision: 1,
        createdAt: at,
        updatedAt: at,
      };
      const runnerToken = randomBytes(32).toString('base64url');
      const credential: SharedCredential = {
        id: newId(),
        audience: 'shared-v1',
        tokenHash: hashToken(runnerToken),
        userId,
        poolId,
        scopeIds: [scope.scopeId],
        permissions: roles.includes('planner') ? ['contribute', 'plan'] : ['contribute'],
        repositories: [{ installationId, repositoryId }],
        roles,
        capabilities,
        workspaces,
        maxConcurrent: maxSlots,
        expiresAt: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
        revokedAt: null,
      };
      this.options.store.putSharedScope({
        ...scope,
        revision: scope.revision + 1,
        updatedAt: at,
        allowedPoolIds: [...scope.allowedPoolIds, poolId],
        plannerPoolIds: roles.includes('planner')
          ? [...scope.plannerPoolIds, poolId]
          : scope.plannerPoolIds,
      });
      this.options.store.putSharedGrant(grant);
      this.storage.saveCredential(this.tenantId, credential);
      this.storage.consume(invite, at);
      this.options.store.afterCommit(() => {
        this.options.shared.credentials.push(structuredClone(credential));
        logger.info(
          {
            correlationId: input.correlationId,
            inviteId: invite.inviteId,
            poolId,
            userId,
            scopeId: scope.scopeId,
          },
          'pool invite redeemed',
        );
      });
      const config: PoolJoinConfig = {
        coordinatorUrl: onboarding.coordinatorUrl,
        scopeId: scope.scopeId,
        repoScope: invite.repoScope,
        hostId: input.hostId,
        hostLabel: input.hostLabel,
        providers: input.providers,
        ramAvailableMb: input.ramAvailableMb,
        maxSlots,
        roles,
        allowedRoles: invite.allowedRoles,
        capabilities,
        workspaces,
        artifactOrigins: this.options.shared.artifactOrigins,
        baseBranch: this.options.publicationBaseBranch,
      };
      const quotaStates: QuotaWindowState[] = [];
      const customCapabilities = capabilities.filter((c) => c !== 'qa');
      const contributor: ContributorPoolNodeView = {
        nodeId: poolId,
        userId,
        githubLogin,
        hostLabel: input.hostLabel,
        providers: input.providers,
        roles: invite.allowedRoles,
        ...(customCapabilities.length > 0 ? { capabilities } : {}),
        maxSlots,
        busySlots: 0,
        ramAvailableMb: input.ramAvailableMb,
        state: 'offline',
        lastHeartbeatAt: at,
        quotaStates,
        activeAssignments: [],
      };
      return {
        githubUserId,
        githubLogin,
        grant,
        runnerToken,
        scopeId: scope.scopeId,
        workspaces,
        config,
        contributor,
      };
    });
  }

  enforceClaimEligibility(bearer: string | undefined, raw: unknown): void {
    const credential = this.credential(bearer);
    const input = parseSharedInput('claim', raw);
    const { store } = this.options;
    store.transaction(() => {
      const metadata = store.getSharedRun(this.tenantId, input.runId);
      if (!metadata?.coordination) return;
      const now = this.clock.now().getTime();
      const { scope, session, allows } = this.contributorSession(
        credential,
        { ...input, scopeId: metadata.scopeId },
        now,
      );
      if (!allows(assignmentRoles[input.kind]))
        throw new PostboxError('FORBIDDEN', 'assignment role is no longer granted');
      if (input.kind !== 'work') return;
      const task = store.getTask(this.tenantId, input.taskId);
      if (!task || task.crewRunId !== metadata.runId || task.attempt !== input.expectedAttempt)
        return;
      const invitation = metadata.coordination.invitations.find(
        (entry) => entry.messageId === input.invitationMessageId,
      );
      if (
        invitation?.kind !== 'work' ||
        invitation.state !== 'active' ||
        invitation.taskId !== task.id ||
        invitation.attempt !== task.attempt
      )
        return;

      const dependencies = metadata.taskLabels[task.id]?.integration
        ? store
            .listTasks(metadata.runId)
            .filter((entry) => entry.id !== task.id)
            .map((entry) => entry.id)
        : task.dependsOn;
      for (const id of dependencies) {
        const dependency = store.getTask(this.tenantId, id);
        if (!dependency || dependency.crewRunId !== task.crewRunId) continue;
        const publication = this.getPublication({
          runId: metadata.runId,
          taskId: id,
          attempt: dependency.attempt,
        });
        if (publication && (publication.state === 'intent' || publication.state === 'conflict'))
          throw new PostboxError(
            'DEPENDENCY_BLOCKED',
            'upstream accepted commit is awaiting Git publication',
          );
      }
      if (task.state !== 'ready' || task.attempt === 0 || this.reworkAffinityMs === 0) return;
      const review = store
        .listReviewsForTask(task.id)
        .filter((entry) => entry.attempt === task.attempt - 1)
        .sort(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
        )[0];
      if (
        review?.decision !== 'NEEDS_WORK' ||
        !(Date.parse(review.createdAt) + this.reworkAffinityMs > now)
      )
        return;
      const outcome = currentOutcome(metadata.coordination, { ...task, attempt: task.attempt - 1 });
      const producer = metadata.coordination.assignments.find(
        (entry) => entry.assignmentId === outcome?.assignmentId && entry.kind === 'work',
      );
      if (!producer || matchesSession(producer, session)) return;

      const preferred = store.getSharedSession(this.tenantId, producer.sessionId);
      const grant = store.getSharedGrant(this.tenantId, scope.scopeId, producer.poolId);
      if (
        !preferred ||
        !matchesSession(producer, preferred) ||
        preferred.status !== 'active' ||
        preferred.scopeId !== scope.scopeId ||
        !(Date.parse(preferred.expiresAt) > now) ||
        !hasRole(preferred, 'worker') ||
        !grant?.enabled ||
        !hasRole(grant, 'worker')
      )
        return;
      const quota = this.quotaState(producer.poolId, preferred.provider as ProviderDriverId);
      if (quota?.state === 'paused_limit' && (!quota.resetsAt || Date.parse(quota.resetsAt) > now))
        return;
      const busy = store
        .listSharedRuns(this.tenantId)
        .some((run) =>
          run.coordination?.assignments.some(
            (assignment) => matchesSession(assignment, preferred) && leaseCurrent(assignment, now),
          ),
        );
      if (!busy)
        throw new PostboxError('FORBIDDEN', 'rework affinity hold active for previous worker');
    });
  }

  enforceReviewPublication(bearer: string | undefined, raw: unknown): void {
    const credential = this.credential(bearer);
    const input = parseSharedInput('review', raw);
    if (input.decision !== 'SHIP') return;
    const { store } = this.options;
    store.transaction(() => {
      const intent = this.getPublication(input);
      if (!intent || intent.state === 'retired') return;
      const { allows } = this.contributorSession(
        credential,
        { ...input, scopeId: intent.scopeId },
        this.clock.now().getTime(),
      );
      if (!allows('reviewer')) throw new PostboxError('FORBIDDEN', 'reviewer authority required');
      if (intent.assignmentId !== input.assignmentId || intent.sourceDigest !== input.sourceDigest)
        throw new PostboxError('STALE_ASSIGNMENT', 'review does not match its publication intent');
    });
  }

  retireReviewedPublication(raw: unknown): void {
    const input = parseSharedInput('review', raw);
    if (input.decision === 'SHIP') return;
    const { store } = this.options;
    store.transaction(() => {
      const intent = this.getPublication(input);
      const metadata = store.getSharedRun(this.tenantId, input.runId);
      if (!intent || intent.state !== 'intent' || !metadata?.coordination) return;
      const binding = metadata.coordination.reviewBindings.find(
        (entry) =>
          entry.assignmentId === input.assignmentId &&
          entry.taskId === input.taskId &&
          entry.attempt === input.attempt &&
          entry.sourceDigest === input.sourceDigest,
      );
      if (
        !binding ||
        !store
          .listReviewsForTask(input.taskId)
          .some((review) => review.id === binding.reviewId && review.decision === input.decision)
      )
        return;
      const policyDigest = metadata.effectiveVerificationPolicy?.policyDigest;
      const failedRecheck =
        policyDigest && Number.isSafeInteger(input.attempt) && input.attempt >= 1
          ? metadata.coordination.legacyVerificationRechecks?.find(
              (entry) =>
                entry.scopeId === metadata.scopeId &&
                entry.runId === metadata.runId &&
                entry.taskId === input.taskId &&
                entry.currentTaskAttempt === input.attempt &&
                Number.isSafeInteger(entry.sourceAttempt) &&
                entry.sourceAttempt >= 0 &&
                entry.sourceAttempt === input.attempt - 1 &&
                entry.policyDigest === policyDigest &&
                entry.sourceDigest === input.sourceDigest &&
                entry.state === 'failed' &&
                entry.failedByReviewId === binding.reviewId,
            )
          : undefined;
      this.savePublication(
        {
          ...intent,
          state: 'retired',
          updatedAt: this.clock.now().toISOString(),
        },
        failedRecheck?.sourceAttempt,
      );
    });
  }

  planningAuthority(bearer: string | undefined, raw: unknown): PoolPlanningAuthorityResult {
    const credential = this.credential(bearer);
    const input = parsePoolInviteInput(poolInviteContract.planningAuthority.inputSchema, raw);
    if (!credential.permissions.includes('plan'))
      throw new PostboxError('FORBIDDEN', 'planning permission required');
    const { store } = this.options;
    return store.transaction(() => {
      const { scope, poolId, allows } = this.contributorSession(
        credential,
        input,
        this.clock.now().getTime(),
      );
      if (!scope.plannerPoolIds.includes(poolId) || !allows('planner'))
        throw new PostboxError('FORBIDDEN', 'eligible planner session required');
      if (
        store.getSharedRun(this.tenantId, input.runId)?.scopeId !== scope.scopeId ||
        !store.getCrewRun(this.tenantId, input.runId)
      )
        throw new PostboxError('NOT_FOUND', 'run not found in the scoped pool');
      return {
        scopeId: scope.scopeId,
        runId: input.runId,
        acceptedDesignReceiptId:
          this.currentPlanningAuthorization(scope, input.runId)?.receiptId ?? null,
      };
    });
  }

  runCharter(bearer: string | undefined, raw: unknown): PoolRunCharterResult {
    const credential = this.credential(bearer);
    const input = parsePoolInviteInput(poolInviteContract.runCharter.inputSchema, raw);
    const { database, store } = this.options;
    const { runId } = input;
    return store.transaction(() => {
      this.currentAssignment(credential, input, this.clock.now().getTime());
      if (!database) return { runId, charter: null };
      const gitPin = database
        .prepare<[string, string], { charter_sha256: string | null }>(
          'SELECT charter_sha256 FROM run_git_state WHERE tenant_id = ? AND crew_run_id = ?',
        )
        .get(this.tenantId, runId)?.charter_sha256;
      const hasRunPin = database
        .prepare("SELECT 1 FROM pragma_table_info('crew_run') WHERE name = 'charter_sha256'")
        .get();
      const runPin = hasRunPin
        ? database
            .prepare<[string, string], { charter_sha256: string | null }>(
              'SELECT charter_sha256 FROM crew_run WHERE tenant_id = ? AND id = ?',
            )
            .get(this.tenantId, runId)?.charter_sha256
        : null;
      if (runPin != null && gitPin != null && runPin !== gitPin)
        throw new PostboxError('CONFLICT', 'run charter pins disagree');
      const charterSha256 = runPin ?? gitPin;
      if (charterSha256 == null) return { runId, charter: null };
      if (!/^[a-f0-9]{64}$/.test(charterSha256))
        throw new PostboxError('CONFLICT', 'invalid run charter digest');
      const hasSnapshots = database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'charter_snapshot'")
        .get();
      const snapshot = hasSnapshots
        ? database
            .prepare<[string], { content: unknown }>(
              'SELECT content FROM charter_snapshot WHERE sha256 = ?',
            )
            .get(charterSha256)
        : undefined;
      if (
        typeof snapshot?.content !== 'string' ||
        Buffer.byteLength(snapshot.content) > maxRunCharterBytes
      )
        throw new PostboxError(
          'EXTERNAL_UNAVAILABLE',
          'pinned run charter snapshot is unavailable',
        );
      return { runId, charter: { charterSha256, renderedMarkdown: snapshot.content } };
    });
  }

  async gitState(bearer: string | undefined, raw: unknown): Promise<PoolGitStateResult> {
    let credential = this.credential(bearer);
    const input = parsePoolInviteInput(poolInviteContract.gitState.inputSchema, raw);
    if (
      input.action === 'prepare_peer' ||
      input.action === 'confirm_peer' ||
      input.action === 'conflict_peer'
    )
      return this.peerPreparation(bearer, input);
    const { database, store } = this.options;
    const runScope = (now: number) => {
      const { scope, allows } = this.contributorSession(credential, input, now);
      if (
        input.action === 'pin_run' &&
        !allows('planner') &&
        !allows('worker') &&
        !allows('reviewer')
      )
        throw new PostboxError(
          'FORBIDDEN',
          'planning, work, or review authority required to pin a run',
        );
      const metadata = store.getSharedRun(this.tenantId, input.runId);
      if (metadata?.scopeId !== scope.scopeId || !store.getCrewRun(this.tenantId, input.runId))
        throw new PostboxError('NOT_FOUND', 'run not found in the scoped pool');
      return scope;
    };
    let verifiedRevision: number | undefined;
    if (input.action === 'pin_run') {
      const before = store.transaction(() => {
        const scope = runScope(this.clock.now().getTime());
        return this.getRunPin(input.runId) ? undefined : scope;
      });
      if (before) {
        await verifyRemoteRunBase(
          await this.verifiedPublicationRemote(before),
          input,
          this.options.publicationBaseBranch,
          this.options.publicationGitConfig,
        );
        verifiedRevision = before.revision;
        credential = this.credential(bearer);
      }
    }
    const canonicalList = (values: readonly string[]) =>
      [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const validateC3RecordAttempt = (
      currentCred: SharedCredential,
      nowMs: number,
      snapshotRequiredChecks?: readonly string[],
    ):
      | {
          kind: 'waiting_candidate';
          repoPath: string;
          repositoryId: string;
          runGitBaseSha: string;
          metadata: NonNullable<ReturnType<typeof store.getSharedRun>>;
          waitingCandidate: SharedWaitingCandidateRecord;
          proofDigest: string;
          issueLabels: string[];
          pinnedChecks: string[];
          policy: NonNullable<ReturnType<typeof store.getSharedRun>>['effectiveVerificationPolicy'];
          baseAuthParams: WaitingCandidateBaseAuthorityParams;
          snapshot: string;
        }
      | {
          kind: 'opted_in_early';
          repoPath: string;
          baseSha: string;
          reviewedSha: string;
        }
      | undefined => {
      if (input.action !== 'record_attempt') return undefined;
      const { scope, assignment, metadata, coordination } = this.currentAssignment(
        currentCred,
        input,
        nowMs,
      );
      if (assignment.kind !== 'work') throw staleAssignment();
      const repoPath = this.options.verificationBundleRepoPath?.({
        owner: scope.owner,
        repository: scope.repository,
        installationId: scope.installationId,
        repositoryId: scope.repositoryId,
      });
      const wc = coordination.waitingCandidates?.find(
        (entry) =>
          entry.originalAssignmentId === assignment.assignmentId ||
          (entry.taskId === input.taskId && entry.workAttempt === input.attempt),
      );
      if (!wc) {
        if (
          metadata.effectiveVerificationPolicy &&
          typeof repoPath === 'string' &&
          repoPath.trim().length > 0 &&
          isAbsolute(repoPath)
        ) {
          return {
            kind: 'opted_in_early',
            repoPath,
            baseSha: input.baseSha,
            reviewedSha: input.reviewedSha,
          };
        }
        return undefined;
      }
      if (
        wc.originalAssignmentId !== assignment.assignmentId ||
        wc.taskId !== input.taskId ||
        wc.workAttempt !== input.attempt ||
        wc.originalProducerMemberId !== (assignment.memberId ?? assignment.userId) ||
        wc.originalProducerUserId !== assignment.userId
      ) {
        throw new PostboxError(
          'CONFLICT',
          'record_attempt does not match preserved waiting candidate identity',
        );
      }
      if (wc.resumeState !== 'checks_passed') {
        throw new PostboxError(
          'CONFLICT',
          `cannot record_attempt while waiting candidate is in state ${wc.resumeState}`,
        );
      }
      if (
        input.baseSha !== wc.baseSha ||
        input.reviewedSha !== wc.commitSha ||
        input.sourceDigest !== wc.sourceDigest
      ) {
        throw new PostboxError(
          'CONFLICT',
          'record_attempt coordinates do not match preserved waiting candidate',
        );
      }
      const policy = metadata.effectiveVerificationPolicy;
      if (!policy || policy.policyDigest !== wc.policyDigest) {
        throw new PostboxError('CONFLICT', 'verification policy drifted since candidate deferral');
      }
      const runGit = this.getRunPin(input.runId);
      if (!runGit) {
        throw new PostboxError('BAD_REQUEST', 'pinned run and advancing work commit required');
      }
      if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || !isAbsolute(repoPath)) {
        throw new PostboxError(
          'FORBIDDEN',
          'coordinator repository authority required to verify resumed candidate',
        );
      }
      const pinnedChecks = canonicalList(pinnedStageChecks(metadata, 'work', wc.taskId));
      const issueLabels = canonicalList((metadata as { issueLabels?: string[] }).issueLabels ?? []);
      if (snapshotRequiredChecks) {
        validateWaitingCandidateAcceptedProofs({
          config: this.options.shared,
          scope,
          metadata,
          wc,
          snapshotRequiredChecks,
          nowMs,
        });
      }
      if (
        !wc.resumedAt ||
        !wc.resumeIncarnationId ||
        wc.resumedTokenHash !== assignment.tokenHash ||
        wc.resumedProcessInstanceId !== assignment.processInstanceId ||
        wc.resumedSessionId !== assignment.sessionId ||
        wc.resumedGeneration !== assignment.generation
      ) {
        throw new PostboxError(
          'CONFLICT',
          'waiting candidate must be resumed in current authenticated incarnation before record_attempt',
        );
      }
      const existingTaskGit = store.getTaskAttemptGit(
        this.tenantId,
        input.runId,
        input.taskId,
        input.attempt,
      );
      if (hasConflictingWaitingCandidateTaskAttemptGit(wc, existingTaskGit)) {
        throw new PostboxError(
          'CONFLICT',
          'existing task attempt Git pins conflict with preserved waiting candidate',
        );
      }
      const previousReworkBase = selectReworkBase(
        store,
        this.tenantId,
        input.runId,
        wc.taskId,
        wc.workAttempt,
      );
      const previousTaskAttemptGit = previousReworkBase?.git;
      const baseAuthParams: WaitingCandidateBaseAuthorityParams = {
        tenantId: this.tenantId,
        scope: structuredClone(scope),
        metadata: structuredClone(metadata),
        wc: structuredClone(wc),
        runGitState: structuredClone(runGit),
        taskAttemptGit: existingTaskGit ? structuredClone(existingTaskGit) : undefined,
        previousTaskAttemptGit: previousTaskAttemptGit
          ? structuredClone(previousTaskAttemptGit)
          : undefined,
        previousReworkBinding: structuredClone(previousReworkBase?.binding),
      };
      if (evaluateWaitingCandidateBaseAuthoritySync(baseAuthParams) === 'unauthorized') {
        throw new PostboxError(
          'CONFLICT',
          'preserved waiting candidate base SHA is no longer authorized',
        );
      }
      const existingAttemptGit = this.getAttemptSource(input);
      if (
        existingAttemptGit &&
        (existingAttemptGit.assignmentId !== input.assignmentId ||
          existingAttemptGit.reviewedSha !== input.reviewedSha ||
          existingAttemptGit.sourceDigest !== input.sourceDigest)
      ) {
        throw new PostboxError(
          'CONFLICT',
          'existing attempt source binding conflicts with preserved waiting candidate',
        );
      }
      const proofDigest = computeWaitingCandidateProofDigest(metadata, wc);
      return {
        kind: 'waiting_candidate',
        repoPath,
        repositoryId: scope.repositoryId,
        runGitBaseSha: runGit.baseSha,
        metadata,
        waitingCandidate: wc,
        proofDigest,
        issueLabels,
        pinnedChecks,
        policy,
        baseAuthParams,
        snapshot: JSON.stringify({
          scopeRevision: scope.revision,
          resumeIncarnationId: wc.resumeIncarnationId,
          resumedTokenHash: assignment.tokenHash,
          resumedProcessInstanceId: assignment.processInstanceId,
          resumedSessionId: assignment.sessionId,
          resumedGeneration: assignment.generation,
          runGitBaseSha: runGit.baseSha,
          runGitIntegrationSha: runGit.integrationSha ?? null,
          policyDigest: policy.policyDigest,
          pinnedChecks,
          issueLabels,
          qaStage: metadata.qaStage ?? scope.qaStage ?? null,
          deliveryEnabled: isDeliveryEnabled(metadata, scope, false),
          existingTaskGit: existingTaskGit
            ? {
                baseSha: existingTaskGit.baseSha,
                reviewedSha: existingTaskGit.reviewedSha,
                integratedSha: existingTaskGit.integratedSha,
              }
            : null,
          previousReworkBase: previousReworkBase ?? null,
          existingAttemptGit: existingAttemptGit
            ? {
                assignmentId: existingAttemptGit.assignmentId,
                reviewedSha: existingAttemptGit.reviewedSha,
                sourceDigest: existingAttemptGit.sourceDigest,
              }
            : null,
          proofDigest,
        }),
      };
    };
    let c3AttemptSnapshot: string | undefined;
    let c3DerivedChecks: string[] | undefined;
    if (input.action === 'record_attempt') {
      const pre = store.transaction(() =>
        validateC3RecordAttempt(credential, this.clock.now().getTime()),
      );
      if (pre?.kind === 'opted_in_early') {
        if (
          !validSha(pre.baseSha) ||
          !validSha(pre.reviewedSha) ||
          pre.baseSha === pre.reviewedSha ||
          !(await gitIsAncestor(pre.repoPath, pre.baseSha, pre.reviewedSha))
        ) {
          throw new PostboxError(
            'CONFLICT',
            'record_attempt commit does not exist on coordinator repository advancing base',
          );
        }
        credential = this.credential(bearer);
      } else if (pre?.kind === 'waiting_candidate') {
        const baseAuthorized = await verifyWaitingCandidateBaseAuthority({
          ...pre.baseAuthParams,
          repositoryPath: pre.repoPath,
        });
        if (!baseAuthorized) {
          throw new PostboxError(
            'CONFLICT',
            'preserved waiting candidate base SHA is no longer authorized',
          );
        }
        const verifiedBundle = await this.readVerifiedCoordinatorCommitBundle(
          pre.repoPath,
          pre.repositoryId,
          pre.waitingCandidate.baseSha,
          pre.waitingCandidate.commitSha,
          pre.waitingCandidate.treeSha,
          pre.waitingCandidate.sourceDigest,
        );
        const diffPaths = canonicalList([
          ...verifiedBundle.sortedFiles.map((f) => f.path),
          ...verifiedBundle.sortedDeletions,
        ]);
        const runPolicyPaths =
          pre.waitingCandidate.baseSha !== pre.runGitBaseSha
            ? await resolveTrustedDiffPaths(
                pre.repoPath,
                pre.runGitBaseSha,
                pre.waitingCandidate.commitSha,
                { allowEmpty: true },
              )
            : [];
        const actualPaths = canonicalList([...diffPaths, ...runPolicyPaths]);
        c3DerivedChecks = deriveStageChecksWithActualPaths(pre.policy!, {
          issueLabels: pre.issueLabels,
          actualPaths,
          currentChecks: pre.pinnedChecks,
          stage: 'work',
        });
        c3AttemptSnapshot = pre.snapshot;
        credential = this.credential(bearer);
      }
    }

    return store.transaction(() => {
      const now = this.clock.now();
      const scope = runScope(now.getTime());
      let pin = this.getRunPin(input.runId);
      if (input.action === 'pin_run' && !pin) {
        if (scope.revision !== verifiedRevision)
          throw new PostboxError(
            'CONFLICT',
            'repository scope changed during run base verification',
          );
        const { baseBranch, baseSha, runId } = input;
        if (database) {
          database
            .prepare(
              `INSERT INTO run_git_state
              (tenant_id, crew_run_id, base_branch, base_sha, integration_branch, integration_sha, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, crew_run_id) DO NOTHING`,
            )
            .run(
              this.tenantId,
              runId,
              baseBranch,
              baseSha,
              `postbox/run-${runId}`,
              baseSha,
              now.toISOString(),
            );
        } else {
          store.upsertRunGitState({
            tenantId: this.tenantId,
            crewRunId: runId,
            baseBranch,
            baseSha,
            integrationBranch: `postbox/run-${runId}`,
            integrationSha: baseSha,
            updatedAt: now.toISOString(),
          });
        }
        pin = this.getRunPin(runId);
      }

      const result: PoolGitStateResult = {
        run: pin
          ? {
              baseBranch: pin.baseBranch,
              baseSha: pin.baseSha,
              integrationBranch: pin.integrationBranch,
              integrationSha: pin.integrationSha,
            }
          : null,
        previousReviewedSha: null,
        previousEvidence: null,
        preparationRequirements: this.peerPreparationRequirements(
          scope,
          input.runId,
          'taskId' in input ? input.taskId : undefined,
        ),
      };
      if (input.action === 'record_attempt') {
        const { assignment } = this.currentAssignment(credential, input, now.getTime());
        if (assignment.kind !== 'work') throw staleAssignment();
        if (!pin || input.baseSha === input.reviewedSha)
          throw new PostboxError('BAD_REQUEST', 'pinned run and advancing work commit required');
        const currentC3 = validateC3RecordAttempt(credential, now.getTime(), c3DerivedChecks);
        if (c3AttemptSnapshot !== undefined || currentC3?.kind === 'waiting_candidate') {
          if (
            currentC3?.kind !== 'waiting_candidate' ||
            currentC3.snapshot !== c3AttemptSnapshot ||
            !c3DerivedChecks
          ) {
            throw new PostboxError(
              'CONFLICT',
              'waiting candidate state drifted during record_attempt verification',
            );
          }
        }
        this.recordAttemptSource(input, now.toISOString());
        if (currentC3?.kind === 'waiting_candidate') {
          const updatedMeta = structuredClone(currentC3.metadata);
          const targetWc = updatedMeta.coordination?.waitingCandidates?.find(
            (entry) => entry.waitingCandidateId === currentC3.waitingCandidate.waitingCandidateId,
          );
          if (targetWc) {
            targetWc.recordedResumeIncarnationId = targetWc.resumeIncarnationId;
            delete targetWc.recordedLeaseRevision;
            targetWc.recordedAt = now.toISOString();
            targetWc.recordedProofDigest = currentC3.proofDigest;
            store.putSharedRun(updatedMeta);
          }
        }
      }
      if (input.action === 'get_rework') {
        const { assignment, task, metadata } = this.currentAssignment(
          credential,
          input,
          now.getTime(),
        );
        if (assignment.kind !== 'work' || !task) throw staleAssignment();
        result.previousAttempt = null;
        const selected = selectReworkBase(
          store,
          this.tenantId,
          input.runId,
          task.id,
          input.attempt,
        );
        if (selected) {
          const { git, outcome } = selected;
          result.previousAttempt = git.attempt;
          result.previousReviewedSha = git.reviewedSha;
          result.previousEvidence = {
            sourceDigest: outcome.sourceDigest!,
            artifacts: outcome.artifacts.filter(({ shareWithTaskIds }) =>
              shareWithTaskIds.includes(task.id),
            ),
          };
        } else if (task.attempt === 1) {
          const producer = automaticRetryProducer(store, metadata, task.id);
          if (producer?.userId === assignment.userId && producer.poolId === assignment.poolId)
            result.rescueAssignmentId = producer.assignmentId;
        }
      }
      return result;
    });
  }

  private getRunPin(runId: string) {
    return this.options.store.getRunGitState(this.tenantId, runId);
  }

  private peerPreparationRequirements(
    scope: SharedScopeRecord,
    runId: string,
    taskId?: string,
  ): PoolPeerPreparationRequirement[] {
    const { store } = this.options;
    const metadata = store.getSharedRun(this.tenantId, runId)!;
    const task = taskId === undefined ? undefined : store.getTask(this.tenantId, taskId);
    if (taskId !== undefined && (!task || task.crewRunId !== runId))
      throw new PostboxError('NOT_FOUND', 'task not found in the scoped run');
    const pin = this.getRunPin(runId);
    return affectedCrossCrewDependencies(store, metadata, scope, task)
      .filter((dep) => dep.state === 'satisfied' && dep.gitMode === 'rebase_onto_peer')
      .map((dep) => {
        const receipt = pin?.peerPreparations?.find(
          (entry) =>
            entry.depId === dep.depId &&
            entry.satisfiedSha === dep.satisfiedSha &&
            (entry.state === 'confirmed' || entry.expectedIntegrationSha === pin.integrationSha),
        );
        return {
          depId: dep.depId,
          upstreamRunId: dep.upstreamRunId,
          ...(dep.dependentTaskId === undefined ? {} : { dependentTaskId: dep.dependentTaskId }),
          ...(dep.satisfiedSha === undefined ? {} : { satisfiedSha: dep.satisfiedSha }),
          ...(dep.satisfiedBranch === undefined ? {} : { satisfiedBranch: dep.satisfiedBranch }),
          ...(pin
            ? { expectedIntegrationSha: receipt?.expectedIntegrationSha ?? pin.integrationSha }
            : {}),
          state: receipt?.state ?? 'required',
          ...(receipt?.integratedSha ? { integratedSha: receipt.integratedSha } : {}),
          ...(receipt?.conflictingPaths ? { conflictingPaths: receipt.conflictingPaths } : {}),
        };
      });
  }

  private peerPreparationResult(scope: SharedScopeRecord, runId: string): PoolGitStateResult {
    const pin = this.getRunPin(runId)!;
    return {
      run: {
        baseBranch: pin.baseBranch,
        baseSha: pin.baseSha,
        integrationBranch: pin.integrationBranch,
        integrationSha: pin.integrationSha,
      },
      previousReviewedSha: null,
      previousEvidence: null,
      preparationRequirements: this.peerPreparationRequirements(scope, runId),
    };
  }

  private wakePeerPreparation(scopeId: string, metadata: SharedRunRecord): void {
    const { store, wakeup } = this.options;
    store.afterCommit(() => {
      if (metadata.coordination) wakeup?.signal(metadata.coordination.coordinatorActorId);
      for (const session of store.listSharedSessions(this.tenantId, scopeId))
        wakeup?.signal(session.actorId);
    });
  }

  private recordPeerPreparationConflict(
    scope: SharedScopeRecord,
    metadata: SharedRunRecord,
    dependency: CrossCrewDependency,
    preparation: PeerGitPreparation,
    decision?: { key: string; summary: string },
  ): void {
    const summary =
      decision?.summary ??
      `Git preparation conflict for dependency ${dependency.depId}: ${preparation.conflictingPaths!.join(', ')}`.slice(
        0,
        4096,
      );
    const decisionKey = decision?.key ?? `git-preparation:${dependency.depId}`;
    metadata.reconciliation ??= { decisions: {} };
    metadata.reconciliation.decisions[decisionKey] = summary;
    // Queue durable coordination input so waking planners leads to replanning.
    // Both the bulletin and its decision summary are bounded.
    const bulletin = {
      bulletinId: newId(),
      scopeId: scope.scopeId,
      sourceRunId: dependency.upstreamRunId,
      targetRunId: metadata.runId,
      kind: 'merge_conflict_detected' as const,
      summary: summary.slice(0, 1024),
      paths: preparation.conflictingPaths!.filter((path) => path.length <= 128).slice(0, 8),
      createdAt: preparation.updatedAt,
    };
    metadata.pendingBulletins = [
      ...(metadata.pendingBulletins ?? metadata.bulletins?.entries ?? []),
      bulletin,
    ];
    const run = this.options.store.getCrewRun(this.tenantId, metadata.runId);
    if (
      run &&
      (run.state === 'done' || metadata.planningState === 'complete') &&
      metadata.deliveryPr &&
      !metadata.deliveryPr.mergedAt &&
      !metadata.deliveryPr.closedAt
    ) {
      // Completed planning cannot authorize a repair from a bulletin-only turn.
      // The scheduler may already have reopened this run to trigger preparation;
      // pause both paths for explicit operator recovery without reviving old leases.
      this.options.store.updateCrewRun({
        ...run,
        state: 'paused',
        updatedAt: preparation.updatedAt,
      });
      metadata.stage = 'in_dev';
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_operator_triage';
      metadata.reconciliation.decisions[decisionKey] = summary + COMPLETED_PLANNING_CONFLICT_NOTE;
    }
    this.options.store.putSharedRun(metadata);
    this.wakePeerPreparation(scope.scopeId, metadata);
  }

  private async peerPreparation(
    bearer: string | undefined,
    input: Extract<
      PoolGitStateInput,
      { action: 'prepare_peer' | 'confirm_peer' | 'conflict_peer' }
    >,
  ): Promise<PoolGitStateResult> {
    const { store } = this.options;
    const read = () => {
      const { scope, allows } = this.contributorSession(
        this.credential(bearer),
        input,
        this.clock.now().getTime(),
      );
      if (!allows('planner') && !allows('worker') && !allows('reviewer'))
        throw new PostboxError('FORBIDDEN', 'planning, work, or review authority required');
      const metadata = store.getSharedRun(this.tenantId, input.runId);
      const run = store.getCrewRun(this.tenantId, input.runId);
      if (metadata?.scopeId !== scope.scopeId || !run)
        throw new PostboxError('NOT_FOUND', 'run not found in the scoped pool');
      // Completed runs may acquire a late peer dependency while their delivery PR is open.
      if (metadata.reconciliation?.blocked || ['failed', 'stopped'].includes(run.state))
        throw new PostboxError('CONFLICT', 'run is unavailable for Git preparation');
      if (
        input.action === 'conflict_peer' &&
        run.state === 'done' &&
        (!metadata.deliveryPr || metadata.deliveryPr.mergedAt || metadata.deliveryPr.closedAt)
      )
        throw new PostboxError('CONFLICT', 'completed run has no open delivery to recover');
      const dependency = store.getCrossCrewDependency(this.tenantId, scope.scopeId, input.depId);
      if (
        !dependency ||
        dependency.dependentRunId !== input.runId ||
        dependency.gitMode !== 'rebase_onto_peer' ||
        dependency.state !== 'satisfied' ||
        dependency.satisfiedSha !== input.satisfiedSha
      )
        throw new PostboxError('CONFLICT', 'matching satisfied peer dependency required');
      const pin = this.getRunPin(input.runId);
      if (!pin) throw new PostboxError('CONFLICT', 'pinned run required for Git preparation');
      const existing = pin.peerPreparations?.find((entry) => entry.depId === input.depId);
      if (
        existing?.state === 'confirmed' &&
        existing.satisfiedSha === input.satisfiedSha &&
        existing.expectedIntegrationSha !== input.expectedIntegrationSha
      )
        throw new PostboxError('CONFLICT', 'peer preparation is already confirmed for another tip');
      const receipt =
        existing?.satisfiedSha === input.satisfiedSha &&
        existing.expectedIntegrationSha === input.expectedIntegrationSha
          ? existing
          : undefined;
      if (input.action !== 'prepare_peer' && !receipt)
        throw new PostboxError('CONFLICT', 'matching peer preparation required');
      if (receipt?.state !== 'confirmed' && pin.integrationSha !== input.expectedIntegrationSha)
        throw new PostboxError('CONFLICT', 'downstream integration tip changed before preparation');
      return {
        scope,
        metadata,
        dependency,
        pin,
        receipt,
        tips: this.publicationHistory(input.runId),
      };
    };
    if (input.action !== 'confirm_peer')
      return store.transaction(() => {
        const { scope, metadata, dependency, pin, receipt } = read();
        if (input.action === 'conflict_peer' && input.rework) {
          const rework = input.rework;
          const { assignment, task } = this.currentAssignment(
            this.credential(bearer),
            { ...input, ...rework },
            this.clock.now().getTime(),
          );
          if (assignment.kind !== 'work' || !task) throw staleAssignment();
          const selected = selectReworkBase(
            store,
            this.tenantId,
            input.runId,
            task.id,
            rework.attempt,
          );
          if (
            receipt?.state !== 'confirmed' ||
            pin.integrationSha !== rework.integrationSha ||
            selected?.git.attempt !== rework.previousAttempt ||
            selected.git.reviewedSha !== rework.previousReviewedSha ||
            !affectedCrossCrewDependencies(store, metadata, scope, task).some(
              (entry) => entry.depId === dependency.depId,
            )
          )
            throw new PostboxError('CONFLICT', 'current reviewed rework and peer history required');
          const paths = [...input.conflictingPaths].sort();
          const binding = {
            depId: dependency.depId,
            upstreamRunId: dependency.upstreamRunId,
            satisfiedSha: input.satisfiedSha,
            expectedIntegrationSha: input.expectedIntegrationSha,
            taskId: task.id,
            attempt: rework.attempt,
            previousAttempt: rework.previousAttempt,
            previousReviewedSha: rework.previousReviewedSha,
            integrationSha: rework.integrationSha,
          };
          const key = `git-preparation-rework:${dependency.depId}:${task.id}:${rework.attempt}:${hashToken(canonicalCrewPayload(binding))}`;
          const summary =
            `Git preparation conflict for rework ${task.id} attempt ${rework.attempt} against dependency ${dependency.depId} (${hashToken(canonicalCrewPayload(paths))}): ${paths.join(', ')}`.slice(
              0,
              4096,
            );
          const prior = metadata.reconciliation?.decisions[key];
          if (
            prior !== undefined &&
            prior !== summary &&
            prior !== summary + COMPLETED_PLANNING_CONFLICT_NOTE
          )
            throw new PostboxError(
              'CONFLICT',
              'rework conflict evidence changed for the same history',
            );
          if (prior === undefined)
            this.recordPeerPreparationConflict(
              scope,
              metadata,
              dependency,
              { ...receipt, conflictingPaths: paths, updatedAt: this.clock.now().toISOString() },
              { key, summary },
            );
          // The run-level peer merge succeeded. Only the new work attempt needs
          // replanning; retain its confirmed history and all prior work outcomes.
          return this.peerPreparationResult(scope, input.runId);
        }
        if (input.action === 'prepare_peer' && receipt)
          return this.peerPreparationResult(scope, input.runId);
        if (receipt?.state === 'confirmed')
          throw new PostboxError('CONFLICT', 'peer preparation already confirmed');
        const conflictingPaths =
          input.action === 'conflict_peer' ? [...input.conflictingPaths].sort() : undefined;
        if (
          receipt?.state === 'conflict' &&
          canonicalCrewPayload(receipt.conflictingPaths) === canonicalCrewPayload(conflictingPaths)
        )
          return this.peerPreparationResult(scope, input.runId);
        const preparation: PeerGitPreparation = {
          depId: input.depId,
          satisfiedSha: input.satisfiedSha,
          expectedIntegrationSha: input.expectedIntegrationSha,
          state: input.action === 'prepare_peer' ? 'prepared' : 'conflict',
          ...(conflictingPaths ? { conflictingPaths } : {}),
          updatedAt: this.clock.now().toISOString(),
        };
        store.upsertRunGitState({
          ...pin,
          peerPreparations: [
            ...(pin.peerPreparations ?? []).filter((entry) => entry.depId !== input.depId),
            preparation,
          ],
          updatedAt: preparation.updatedAt,
        });
        if (preparation.state === 'conflict')
          this.recordPeerPreparationConflict(scope, metadata, dependency, preparation);
        return this.peerPreparationResult(scope, input.runId);
      });

    const before = store.transaction(read);
    if (
      before.receipt?.state === 'confirmed' &&
      before.receipt.integratedSha !== input.integratedSha
    )
      throw new PostboxError('CONFLICT', 'peer confirmation does not match the recorded revision');
    const observed = await verifyRemoteRunTip(
      await this.verifiedPublicationRemote(before.scope),
      input.runId,
      [
        [input.satisfiedSha, input.integratedSha],
        [input.expectedIntegrationSha, input.integratedSha],
      ],
      [input.integratedSha, ...before.tips],
      this.options.publicationGitConfig,
    );
    return store.transaction(() => {
      const current = read();
      // Recheck authority and history after asynchronous remote verification.
      if (
        current.scope.revision !== before.scope.revision ||
        canonicalCrewPayload(current.dependency) !== canonicalCrewPayload(before.dependency) ||
        canonicalCrewPayload(current.pin) !== canonicalCrewPayload(before.pin) ||
        canonicalCrewPayload(current.tips) !== canonicalCrewPayload(before.tips)
      )
        throw new PostboxError('CONFLICT', 'Git preparation authority changed during verification');
      const { scope, metadata, pin, receipt } = current;
      const pr = metadata.deliveryPr;
      const revalidateDelivery =
        pr &&
        !pr.mergedAt &&
        !pr.closedAt &&
        pr.headBranch === pin.integrationBranch &&
        pr.headSha !== observed;
      if (receipt!.state === 'confirmed' && pin.integrationSha === observed && !revalidateDelivery)
        return this.peerPreparationResult(scope, input.runId);
      const at = this.clock.now().toISOString();
      const preparation: PeerGitPreparation =
        receipt!.state === 'confirmed'
          ? receipt!
          : { ...receipt!, state: 'confirmed', integratedSha: input.integratedSha, updatedAt: at };
      delete preparation.conflictingPaths;
      store.upsertRunGitState({
        ...pin,
        integrationSha: observed,
        peerPreparations: [
          ...(pin.peerPreparations ?? []).filter((entry) => entry.depId !== input.depId),
          preparation,
        ],
        updatedAt: at,
      });
      if (metadata.reconciliation?.decisions[`git-preparation:${input.depId}`]) {
        delete metadata.reconciliation.decisions[`git-preparation:${input.depId}`];
      }
      if (revalidateDelivery) {
        metadata.deliveryPr = { ...pr, headSha: observed, updatedAt: at };
        delete metadata.deliveryPr.ciRerunHeadSha;
        // Keep the existing PR, but never merge a revision using its predecessor's QA.
        metadata.deliveryRevalidationSha = observed;
      }
      store.putSharedRun(metadata);
      this.wakePeerPreparation(scope.scopeId, metadata);
      return this.peerPreparationResult(scope, input.runId);
    });
  }

  private getAttemptSource(target: PublicationTarget): AttemptSource | undefined {
    return this.options.store.getAttemptSource(
      this.tenantId,
      target.runId,
      target.taskId,
      target.attempt,
    );
  }

  private recordAttemptSource(
    target: PublicationTarget & AttemptSource & { baseSha: string },
    at: string,
  ) {
    const { database, store } = this.options;
    const { runId, taskId, attempt, baseSha, reviewedSha, assignmentId, sourceDigest } = target;
    if (!database) {
      const existing = store.getTaskAttemptGit(this.tenantId, runId, taskId, attempt);
      if ((existing?.integratedSha ?? null) !== null)
        throw new PostboxError('CONFLICT', 'task attempt is already integrated');
      store.upsertTaskAttemptGit({
        tenantId: this.tenantId,
        crewRunId: runId,
        taskId,
        attempt,
        baseSha,
        reviewedSha,
        integratedSha: null,
        rescueRef: existing?.rescueRef ?? null,
        updatedAt: at,
      });
      store.putAttemptSource(this.tenantId, runId, taskId, attempt, {
        assignmentId,
        sourceDigest,
      });
      return;
    }
    const row = {
      tenantId: this.tenantId,
      runId,
      taskId,
      attempt,
      baseSha,
      reviewedSha,
      assignmentId,
      sourceDigest,
      at,
    };
    const changed = database
      .prepare(
        `INSERT INTO task_attempt_git
        (tenant_id, crew_run_id, task_id, attempt, base_sha, reviewed_sha, updated_at)
      VALUES (@tenantId, @runId, @taskId, @attempt, @baseSha, @reviewedSha, @at)
      ON CONFLICT(tenant_id, crew_run_id, task_id, attempt) DO UPDATE SET
        base_sha = excluded.base_sha, reviewed_sha = excluded.reviewed_sha, updated_at = excluded.updated_at
      WHERE task_attempt_git.integrated_sha IS NULL`,
      )
      .run(row);
    if (!changed.changes) throw new PostboxError('CONFLICT', 'task attempt is already integrated');
    database
      .prepare(
        `INSERT INTO pool_attempt_source (tenant_id, crew_run_id, task_id, attempt, assignment_id, source_digest)
      VALUES (@tenantId, @runId, @taskId, @attempt, @assignmentId, @sourceDigest)
      ON CONFLICT(tenant_id, crew_run_id, task_id, attempt) DO UPDATE SET
        assignment_id = excluded.assignment_id, source_digest = excluded.source_digest`,
      )
      .run(row);
  }

  async publication(bearer: string | undefined, raw: unknown): Promise<PoolPublicationResult> {
    const credential = this.credential(bearer);
    const input = parsePoolInviteInput(poolInviteContract.publication.inputSchema, raw);
    if (input.action === 'confirm') return this.confirmPublication(bearer, input);
    const { store } = this.options;
    return store.transaction(() => {
      const now = this.clock.now();
      const scope = this.publicationScope(credential, input, now.getTime());
      if (input.action === 'pending') {
        return {
          publications: this.pendingPublications(scope.scopeId).flatMap((entry) => {
            const acceptance = this.acceptedPublication(entry, scope);
            if (!acceptance) return [];
            const { runId, taskId, attempt, sourceDigest, baseSha, reviewedSha } = entry;
            return [
              {
                runId,
                taskId,
                attempt,
                ...(acceptance.sourceAttempt !== undefined
                  ? { sourceAttempt: acceptance.sourceAttempt }
                  : {}),
                sourceDigest,
                baseSha,
                reviewedSha,
                artifacts: acceptance.outcome.artifacts.filter((artifact) =>
                  artifact.shareWithTaskIds.includes(taskId),
                ),
              },
            ];
          }),
        };
      }
      if (input.action === 'intent') return this.recordIntent(credential, input, now);

      const { intent, sourceAttempt } = this.requireAcceptedPublication(input, scope);
      if (intent.state === 'published')
        throw new PostboxError('CONFLICT', 'publication already confirmed');
      const metadata = store.getSharedRun(this.tenantId, intent.runId)!;
      metadata.reconciliation ??= { decisions: {} };
      metadata.reconciliation.decisions[`git-publication:${intent.taskId}:${intent.attempt}`] =
        `Git publication conflict: ${input.conflictingPaths.join(', ')}`.slice(0, 4096);
      store.putSharedRun(metadata);
      const conflict = { ...intent, state: 'conflict' as const, updatedAt: now.toISOString() };
      this.savePublication(conflict, sourceAttempt);
      return this.publicationView(conflict);
    });
  }

  private publicationScope(credential: SharedCredential, input: PoolPublicationInput, now: number) {
    const { scope, allows } = this.contributorSession(credential, input, now);
    if (!allows('worker') && !allows('reviewer'))
      throw new PostboxError('FORBIDDEN', 'worker or reviewer authority required for publication');
    return scope;
  }

  private requireAcceptedPublication(
    input: Extract<PoolPublicationInput, { action: 'confirm' | 'conflict' }>,
    scope: SharedScopeRecord,
  ) {
    const intent = this.getPublication(input);
    if (
      !intent ||
      intent.state === 'retired' ||
      intent.scopeId !== scope.scopeId ||
      intent.reviewedSha !== input.reviewedSha ||
      intent.sourceDigest !== input.sourceDigest
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'matching publication intent required');
    const acceptance = this.acceptedPublication(intent, scope);
    if (!acceptance)
      throw new PostboxError('STALE_ASSIGNMENT', 'durable SHIP for that publication is required');
    return { intent, sourceAttempt: acceptance.sourceAttempt };
  }

  private publicationHistory(runId: string) {
    const { database } = this.options;
    const tracked = this.getRunPin(runId)?.integrationSha;
    const receipts = database
      ? database
          .prepare<[string, string], { sha: string }>(
            `SELECT DISTINCT integrated_sha AS sha
          FROM pool_publication_intent WHERE tenant_id = ? AND crew_run_id = ? AND state = 'published'`,
          )
          .all(this.tenantId, runId)
          .map(({ sha }) => sha)
      : this.options.store
          .listPublications(this.tenantId)
          .flatMap((entry) =>
            entry.runId === runId && entry.integratedSha ? [entry.integratedSha] : [],
          );
    return [...new Set(tracked ? [tracked, ...receipts] : receipts)].sort();
  }

  private async verifiedPublicationRemote(scope: SharedScopeRecord): Promise<string> {
    const verified = await this.options.shared.verifyRepository(scope).catch((error: unknown) => {
      if (error instanceof PostboxError) throw error;
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        'could not verify publication repository identity',
      );
    });
    if (
      verified.repositoryId !== scope.repositoryId ||
      verified.installationId !== scope.installationId ||
      verified.repository !== scope.repository ||
      verified.owner !== scope.owner
    )
      throw new PostboxError('FORBIDDEN', 'publication repository identity changed');
    return (this.options.publicationRemote ?? githubPublicationRemote)(verified);
  }

  private async confirmPublication(bearer: string | undefined, input: PublicationConfirmation) {
    const { store, database } = this.options;
    const read = () => {
      const now = this.clock.now();
      const scope = this.publicationScope(this.credential(bearer), input, now.getTime());
      const { intent, sourceAttempt } = this.requireAcceptedPublication(input, scope);
      return { scope, intent, sourceAttempt, now, tips: this.publicationHistory(intent.runId) };
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = store.transaction(read);
      const remote = await this.verifiedPublicationRemote(before.scope);
      const observed = await verifyPublicationTip(
        remote,
        input,
        before.intent,
        before.tips,
        this.options.publicationGitConfig,
      );
      const result = store.transaction(() => {
        const { scope, intent, sourceAttempt, now, tips } = read();
        // A concurrent confirmation may have observed a more recent branch tip.
        // Recheck the evidence against current authority before persisting it.
        if (
          scope.revision !== before.scope.revision ||
          intent.assignmentId !== before.intent.assignmentId ||
          intent.integratedSha !== before.intent.integratedSha ||
          sourceAttempt !== before.sourceAttempt ||
          canonicalCrewPayload(tips) !== canonicalCrewPayload(before.tips)
        )
          return;
        const at = now.toISOString();
        database
          ?.prepare(
            `UPDATE run_git_state SET integration_sha = ?, updated_at = ?
          WHERE tenant_id = ? AND crew_run_id = ? AND integration_sha <> ?`,
          )
          .run(observed, at, this.tenantId, intent.runId, observed);
        if (!database) {
          const pin = this.getRunPin(intent.runId);
          if (pin && pin.integrationSha !== observed)
            store.upsertRunGitState({
              tenantId: this.tenantId,
              crewRunId: intent.runId,
              baseBranch: pin.baseBranch,
              baseSha: pin.baseSha,
              integrationBranch: `postbox/run-${intent.runId}`,
              integrationSha: observed,
              updatedAt: at,
            });
        }
        if (intent.state === 'published') return this.publicationView(intent);
        const published = {
          ...intent,
          state: 'published' as const,
          integratedSha: input.integratedSha,
          updatedAt: at,
        };
        this.savePublication(published, sourceAttempt);
        if (intent.state === 'conflict') {
          const metadata = store.getSharedRun(this.tenantId, intent.runId)!;
          if (metadata.reconciliation) {
            delete metadata.reconciliation.decisions[
              `git-publication:${intent.taskId}:${intent.attempt}`
            ];
            store.putSharedRun(metadata);
          }
        }
        store.afterCommit(() => {
          for (const current of store.listSharedSessions(this.tenantId, scope.scopeId))
            this.options.wakeup?.signal(current.actorId);
        });
        return this.publicationView(published);
      });
      if (result) return result;
    }
    throw new PostboxError('CONFLICT', 'Git publication authority changed during verification');
  }

  private recordIntent(
    credential: SharedCredential,
    input: Extract<PoolPublicationInput, { action: 'intent' }>,
    now: Date,
  ) {
    const { assignment, task, coordination, scope, sourceAttempt } = this.currentAssignment(
      credential,
      input,
      now.getTime(),
    );
    if (
      assignment.kind !== 'review' ||
      !task ||
      currentOutcome(coordination, task, sourceAttempt)?.sourceDigest !== input.sourceDigest
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'current review and matching source required');
    if (input.baseSha === input.reviewedSha)
      throw new PostboxError('BAD_REQUEST', 'reviewed commit must differ from its base');
    if (sourceAttempt !== undefined) {
      const attemptGit = this.options.store.getTaskAttemptGit(
        this.tenantId,
        input.runId,
        task.id,
        sourceAttempt,
      );
      if (
        !attemptGit ||
        attemptGit.baseSha !== input.baseSha ||
        attemptGit.reviewedSha !== input.reviewedSha
      )
        throw new PostboxError(
          'STALE_ASSIGNMENT',
          'publication intent does not match pinned recheck git evidence',
        );
    }
    const { scopeId, runId, taskId, attempt, assignmentId, sourceDigest, baseSha, reviewedSha } =
      input;
    const prior = this.getPublication(input);
    if (prior) {
      if (
        prior.sourceDigest !== sourceDigest ||
        prior.baseSha !== baseSha ||
        prior.reviewedSha !== reviewedSha ||
        prior.state === 'retired'
      )
        throw new PostboxError(
          'CONFLICT',
          'different publication intent already recorded for this attempt',
        );
      if (prior.assignmentId === assignmentId) return this.publicationView(prior);
      const previousAssignment = coordination.assignments.find(
        (entry) => entry.assignmentId === prior.assignmentId,
      );
      if (
        prior.state !== 'intent' ||
        (previousAssignment && leaseCurrent(previousAssignment, now.getTime())) ||
        this.acceptedPublication(prior, scope)
      )
        throw new PostboxError(
          'CONFLICT',
          'publication intent belongs to a current or accepted review',
        );
    }
    const record = {
      scopeId,
      runId,
      taskId,
      attempt,
      assignmentId,
      sourceDigest,
      baseSha,
      reviewedSha,
      state: 'intent' as const,
      integratedSha: null,
      updatedAt: now.toISOString(),
    };
    this.savePublication(record, sourceAttempt);
    return this.publicationView(record);
  }

  private acceptedPublication(intent: PublicationRecord, scope: SharedScopeRecord) {
    const { store } = this.options;
    const metadata = store.getSharedRun(this.tenantId, intent.runId);
    const task = store.getTask(this.tenantId, intent.taskId);
    if (
      scope.scopeId !== intent.scopeId ||
      metadata?.scopeId !== scope.scopeId ||
      !metadata.coordination ||
      !task ||
      task.crewRunId !== intent.runId ||
      task.attempt !== intent.attempt
    )
      return undefined;
    const accepted = acceptedTaskOutcome(
      store,
      metadata.coordination,
      task,
      metadata.requiredChecks ?? scope.requiredChecks,
      intent.assignmentId,
      scope.reviewIndependence,
      metadata,
    );
    if (!accepted || accepted.outcome.sourceDigest !== intent.sourceDigest) return undefined;
    if (accepted.sourceAttempt !== undefined) {
      const attemptGit = store.getTaskAttemptGit(
        this.tenantId,
        intent.runId,
        intent.taskId,
        accepted.sourceAttempt,
      );
      if (
        !attemptGit ||
        attemptGit.baseSha !== intent.baseSha ||
        attemptGit.reviewedSha !== intent.reviewedSha ||
        (accepted.clearedRecheck &&
          (intent.baseSha !== accepted.clearedRecheck.baseSha ||
            intent.reviewedSha !== accepted.clearedRecheck.commitSha))
      )
        return undefined;
    }
    return accepted;
  }

  private publicationView(
    record: PublicationRecord,
  ): Exclude<PoolPublicationResult, { publications: unknown }> {
    const { state, runId, taskId, attempt, sourceDigest, baseSha, reviewedSha, integratedSha } =
      record;
    if (state === 'retired')
      throw new PostboxError('STALE_ASSIGNMENT', 'publication intent is retired');
    return { state, runId, taskId, attempt, sourceDigest, baseSha, reviewedSha, integratedSha };
  }

  private getPublication(target: PublicationTarget): PublicationRecord | undefined {
    return this.options.store.getPublication(
      this.tenantId,
      target.runId,
      target.taskId,
      target.attempt,
    );
  }

  private pendingPublications(scopeId: string): PublicationRecord[] {
    const { database } = this.options;
    return database
      ? database
          .prepare<[string, string], PublicationRecord>(
            `SELECT ${publicationColumns} FROM pool_publication_intent
            WHERE tenant_id = ? AND scope_id = ? AND state = 'intent' ORDER BY crew_run_id, task_id, attempt`,
          )
          .all(this.tenantId, scopeId)
      : this.options.store
          .listPublications(this.tenantId)
          .filter((entry) => entry.scopeId === scopeId && entry.state === 'intent');
  }

  private savePublication(record: PublicationRecord, sourceAttempt?: number): void {
    const { database, store } = this.options;
    const isRecheck = sourceAttempt !== undefined;
    if (
      isRecheck &&
      (!Number.isSafeInteger(sourceAttempt) ||
        sourceAttempt < 0 ||
        !Number.isSafeInteger(record.attempt) ||
        record.attempt < 1 ||
        sourceAttempt !== record.attempt - 1)
    )
      throw new PostboxError('CONFLICT', 'invalid recheck sourceAttempt for publication');
    const gitAttempt = isRecheck ? sourceAttempt : record.attempt;
    if (!database) {
      const { runId, taskId, baseSha, reviewedSha, integratedSha, updatedAt } = record;
      const existing = store.getTaskAttemptGit(this.tenantId, runId, taskId, gitAttempt);
      if (
        (isRecheck && !existing) ||
        (existing &&
          (existing.baseSha !== baseSha ||
            (existing.reviewedSha !== null && existing.reviewedSha !== reviewedSha) ||
            (existing.integratedSha !== null && existing.integratedSha !== integratedSha)))
      )
        throw new PostboxError('CONFLICT', 'publication does not match existing Git evidence');
      store.upsertTaskAttemptGit({
        tenantId: this.tenantId,
        crewRunId: runId,
        taskId,
        attempt: gitAttempt,
        baseSha,
        reviewedSha,
        integratedSha,
        rescueRef: existing?.rescueRef ?? null,
        updatedAt,
      });
      store.putPublication(this.tenantId, record);
      return;
    }
    const row = { ...record, tenantId: this.tenantId, gitAttempt };
    const updated = isRecheck
      ? database
          .prepare(
            `UPDATE task_attempt_git
            SET reviewed_sha = @reviewedSha, integrated_sha = @integratedSha, updated_at = @updatedAt
            WHERE tenant_id = @tenantId AND crew_run_id = @runId AND task_id = @taskId AND attempt = @gitAttempt
              AND base_sha = @baseSha
              AND (reviewed_sha IS NULL OR reviewed_sha = @reviewedSha)
              AND (integrated_sha IS NULL OR integrated_sha = @integratedSha)`,
          )
          .run(row)
      : database
          .prepare(
            `INSERT INTO task_attempt_git
            (tenant_id, crew_run_id, task_id, attempt, base_sha, reviewed_sha, integrated_sha, updated_at)
            VALUES (@tenantId, @runId, @taskId, @attempt, @baseSha, @reviewedSha, @integratedSha, @updatedAt)
            ON CONFLICT(tenant_id, crew_run_id, task_id, attempt) DO UPDATE
              SET reviewed_sha = excluded.reviewed_sha, integrated_sha = excluded.integrated_sha, updated_at = excluded.updated_at
            WHERE task_attempt_git.base_sha = excluded.base_sha
              AND (task_attempt_git.reviewed_sha IS NULL OR task_attempt_git.reviewed_sha = excluded.reviewed_sha)
              AND (task_attempt_git.integrated_sha IS NULL OR task_attempt_git.integrated_sha = excluded.integrated_sha)`,
          )
          .run(row);
    if (!updated.changes)
      throw new PostboxError('CONFLICT', 'publication does not match existing Git evidence');
    database
      .prepare(
        `INSERT INTO pool_publication_intent
        (tenant_id, scope_id, crew_run_id, task_id, attempt, assignment_id, source_digest, base_sha, reviewed_sha, integrated_sha, state, updated_at)
        VALUES (@tenantId, @scopeId, @runId, @taskId, @attempt, @assignmentId, @sourceDigest, @baseSha, @reviewedSha, @integratedSha, @state, @updatedAt)
        ON CONFLICT(tenant_id, crew_run_id, task_id, attempt) DO UPDATE
          SET assignment_id = excluded.assignment_id, integrated_sha = excluded.integrated_sha,
            state = excluded.state, updated_at = excluded.updated_at`,
      )
      .run(row);
  }

  reportAssignmentFailure(bearer: string | undefined, raw: unknown): PoolAssignmentFailureResult {
    const { store, wakeup } = this.options;
    return store.transaction(() => {
      const credential = this.credential(bearer);
      const input = parsePoolInviteInput(poolInviteContract.assignmentFailure.inputSchema, raw);
      const now = this.clock.now();
      const at = now.toISOString();
      const authority = this.contributorSession(credential, input, now.getTime());
      const fingerprint = createHash('sha256')
        .update(
          canonicalCrewPayload({
            userId: credential.userId,
            poolId: credential.poolId,
            input: { ...input, contractVersion: '1.0', correlationId: undefined },
          }),
        )
        .digest('hex');
      const previous = store.getSharedRequest(
        this.tenantId,
        credential.id,
        'assignment_failure',
        input.requestId,
      );
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new PostboxError('CONFLICT', 'request ID reused with changed payload');
        // A receipt survives subsequent target progress, but never revoked session,
        // role, or workspace authority. The fingerprint binds the old lease token.
        const assignment = store
          .getSharedRun(this.tenantId, input.runId)
          ?.coordination?.assignments.find((entry) => entry.assignmentId === input.assignmentId);
        if (
          !assignment ||
          assignment.kind !== input.kind ||
          assignment.sessionId !== authority.session.sessionId ||
          assignment.generation !== authority.session.generation ||
          assignment.hostId !== authority.session.hostId ||
          assignment.agentId !== authority.session.agentId
        )
          throw staleAssignment();
        if (
          !authority.allows(assignmentRoles[input.kind]) ||
          !authority.session.workspaceIds.includes(assignment.workspaceId) ||
          ![credential.workspaces, authority.grant.workspaces].every((workspaces) =>
            workspaces.some(
              (workspace) =>
                workspace.id === assignment.workspaceId &&
                workspace.repositoryId === authority.scope.repositoryId,
            ),
          )
        )
          throw new PostboxError('FORBIDDEN', 'assignment role or workspace is no longer granted');
        return structuredClone(previous.response) as PoolAssignmentFailureResult;
      }
      const context = this.currentAssignment(
        credential,
        input.kind === 'qa' ? { ...input, taskId: input.runId, attempt: input.qaAttempt } : input,
        now.getTime(),
      );
      const { assignment, coordination, metadata, scope, task } = context;
      const attemptSourceRecorded =
        input.kind === 'work' &&
        Boolean(
          this.options.database
            ?.prepare(
              'SELECT 1 FROM pool_attempt_source WHERE tenant_id = ? AND crew_run_id = ? AND task_id = ? AND attempt = ? LIMIT 1',
            )
            .get(this.tenantId, metadata.runId, input.taskId, input.attempt),
        );
      if (
        assignment.kind !== input.kind ||
        (input.kind === 'review'
          ? assignment.sourceDigest !== input.sourceDigest ||
            assignment.checksDigest !== input.checksDigest
          : input.kind === 'qa'
            ? assignment.reviewedIntegrationSha !== input.reviewedIntegrationSha
            : input.kind === 'work'
              ? input.failureClass !== 'workspace_unavailable' ||
                !task ||
                !this.workCanResume(
                  task,
                  metadata.taskLabels[task.id]!.integration,
                  coordination,
                  metadata.requiredChecks ?? scope.requiredChecks,
                  scope.reviewIndependence,
                ) ||
                Boolean(
                  store.getTaskAttemptGit(
                    this.tenantId,
                    metadata.runId,
                    input.taskId,
                    input.attempt,
                  ),
                ) ||
                attemptSourceRecorded ||
                coordination.outcomes.some(
                  (entry) =>
                    entry.assignmentId === assignment.assignmentId ||
                    (entry.taskId === input.taskId && entry.attempt === input.attempt),
                ) ||
                Boolean(
                  coordination.waitingCandidates?.some(
                    (entry) => entry.taskId === input.taskId && entry.workAttempt === input.attempt,
                  ),
                ) ||
                Boolean(
                  coordination.verificationJobs?.some(
                    (entry) =>
                      entry.target.kind === 'candidate' &&
                      entry.target.taskId === input.taskId &&
                      entry.target.workAttempt === input.attempt,
                  ),
                )
              : input.failureClass !== 'workspace_unavailable' ||
                metadata.planningState !== 'claimed' ||
                store.listTasks(metadata.runId).length > 0) ||
        coordination.quarantines.some((entry) => entry.assignmentId === assignment.assignmentId)
      )
        throw staleAssignment();
      const correlationId = input.correlationId ?? newCorrelationId();
      const { replacementInvitationMessageId } = this.releaseAssignment(
        credential,
        context,
        correlationId,
        at,
        'local assignment failure',
      );
      if (!replacementInvitationMessageId)
        throw new PostboxError('INTERNAL', 'assignment failure replacement missing');
      assignment.failure = {
        requestId: input.requestId,
        failureClass: input.failureClass,
        localCessationConfirmed: input.localCessationConfirmed,
        at,
      };
      const response: PoolAssignmentFailureResult = {
        assignmentId: assignment.assignmentId,
        requestId: input.requestId,
        failureClass: input.failureClass,
        retryCost: 0,
        replacementInvitationMessageId,
        ...(input.kind === 'review'
          ? {
              kind: input.kind,
              taskId: input.taskId,
              attempt: input.attempt,
              sourceDigest: input.sourceDigest,
              checksDigest: input.checksDigest,
            }
          : input.kind === 'qa'
            ? {
                kind: input.kind,
                qaAttempt: input.qaAttempt,
                reviewedIntegrationSha: input.reviewedIntegrationSha,
              }
            : input.kind === 'work'
              ? {
                  kind: input.kind,
                  taskId: input.taskId,
                  attempt: input.attempt,
                }
              : {
                  kind: input.kind,
                  planningAttempt: input.planningAttempt,
                }),
      };
      store.putSharedRun(metadata);
      store.putSharedRequest({
        tenantId: this.tenantId,
        credentialId: credential.id,
        operation: 'assignment_failure',
        requestId: input.requestId,
        scopeId: scope.scopeId,
        correlationId,
        userId: credential.userId,
        poolId: credential.poolId,
        createdAt: at,
        fingerprint,
        response,
      });
      store.afterCommit(() => {
        for (const candidate of store.listSharedSessions(this.tenantId, scope.scopeId))
          wakeup?.signal(candidate.actorId);
      });
      return response;
    });
  }

  releaseQuota(bearer: string | undefined, raw: unknown): PoolQuotaReleaseResult {
    const { store, wakeup } = this.options;
    return store.transaction(() => {
      const credential = this.credential(bearer);
      const input = parsePoolInviteInput(poolInviteContract.quotaRelease.inputSchema, raw);
      const resetTime = Date.parse(input.resetsAt);
      if (!Number.isFinite(resetTime))
        throw new PostboxError('BAD_REQUEST', 'invalid quota reset time');
      const now = this.clock.now();
      const at = now.toISOString();
      const context = this.currentAssignment(credential, input, now.getTime());
      const { scope, session, metadata, assignment } = context;
      const correlationId = input.correlationId ?? newCorrelationId();
      const { taskState, planningState } = this.releaseAssignment(
        credential,
        context,
        correlationId,
        at,
        'provider quota release',
      );
      const coordinationAssignment = assignment.kind === 'coordination';
      const bulletinCoordination =
        coordinationAssignment && assignment.coordinationKind === 'bulletin';
      const prior = this.quotaState(session.poolId, input.provider);
      const quota = {
        provider: input.provider,
        state: 'paused_limit' as const,
        utilizationPct: null,
        resetsAt:
          prior?.state === 'paused_limit' &&
          prior.resetsAt &&
          Date.parse(prior.resetsAt) > resetTime
            ? prior.resetsAt
            : new Date(resetTime).toISOString(),
        reason: 'Provider usage limit reached',
        updatedAt: at,
      };
      this.saveQuotaState(session.poolId, quota);
      store.putSharedRun(metadata);
      store.afterCommit(() => {
        logger.info(
          {
            correlationId,
            scopeId: scope.scopeId,
            runId: metadata.runId,
            assignmentId: assignment.assignmentId,
            provider: quota.provider,
            resetsAt: quota.resetsAt,
          },
          'shared assignment released for provider quota',
        );
        for (const candidate of store.listSharedSessions(this.tenantId, scope.scopeId))
          wakeup?.signal(candidate.actorId);
      });
      return {
        assignmentId: assignment.assignmentId,
        retryCost: 0,
        quota,
        ...(coordinationAssignment
          ? bulletinCoordination
            ? {
                coordinationKind: 'bulletin' as const,
                bulletinBatch: assignment.bulletinBatch!,
              }
            : { pactId: assignment.pactId!, pactRound: assignment.pactRound! }
          : input.taskId !== undefined && input.attempt !== undefined
            ? { taskId: input.taskId, attempt: input.attempt, taskState }
            : { planningAttempt: metadata.planningAttempt, planningState }),
      };
    });
  }

  private releaseAssignment(
    credential: SharedCredential,
    context: ReturnType<PoolInvitesService['currentAssignment']>,
    correlationId: string,
    at: string,
    reason: string,
  ) {
    const { store, bus } = this.options;
    const { scope, metadata, coordination, assignment, task, member, invitation } = context;
    if (!bus)
      throw new PostboxError(
        'UNSUPPORTED_CAPABILITY',
        'coordinator assignment release is unavailable',
      );
    const work = assignment.kind === 'work' && task;
    const qa = assignment.kind === 'qa';
    const coordinationAssignment = assignment.kind === 'coordination';
    const bulletinCoordination =
      coordinationAssignment && assignment.coordinationKind === 'bulletin';
    const taskState: 'ready' | 'blocked' | 'completed' = work
      ? this.workCanResume(
          task,
          metadata.taskLabels[task.id]!.integration,
          coordination,
          metadata.requiredChecks ?? scope.requiredChecks,
          scope.reviewIndependence,
        )
        ? 'ready'
        : 'blocked'
      : ('completed' as const);
    const planningState: 'planned' | 'queued' =
      metadata.planningState === 'planned' ? 'planned' : 'queued';
    const role = assignmentRoles[assignment.kind];
    const mailbox = role === 'planner' ? coordination.coordinatorActorId : scope.mailboxes?.[role];
    if (!mailbox || mailbox !== invitation.mailboxActorId) throw staleAssignment();

    assignment.state = 'fenced';
    assignment.updatedAt = at;
    const retired = coordination.invitations.filter(
      (entry) =>
        entry.messageId === assignment.invitationMessageId ||
        entry.assignmentId === assignment.assignmentId,
    );
    for (const entry of retired) {
      entry.state = 'retired';
      entry.retirementReason = reason;
    }
    for (const [messageId, actorId] of [
      ...retired.map((entry) => [entry.messageId, entry.mailboxActorId] as const),
      [assignment.confirmationMessageId, member.id],
    ] as const) {
      if (!messageId) continue;
      const delivery = store.getDeliveryForMessageAndRecipient(this.tenantId, messageId, actorId);
      if (delivery?.state === 'pending') store.setDeliveryState(delivery.id, 'aged_out', null);
    }
    if (
      !coordination.assignments.some(
        (other) =>
          other.memberId === member.id && (other.state === 'active' || other.state === 'suspect'),
      )
    ) {
      store.releaseHeldReservationsByHolder(member.id, at);
      store.updateCrewMember({
        ...member,
        state: 'finished',
        currentActivity: reason,
      });
    }
    if (work) store.updateTask({ ...work, state: taskState, claimedBy: null, updatedAt: at });
    if (assignment.kind === 'planning') metadata.planningState = planningState;
    if (coordinationAssignment) restoreBulletins(metadata, assignment);

    let replacementInvitationMessageId: string | undefined;
    if (taskState !== 'blocked') {
      const target = coordinationAssignment
        ? bulletinCoordination
          ? {
              coordinationKind: 'bulletin' as const,
              bulletinBatch: pendingBulletinBatch(metadata)!,
            }
          : { pactId: assignment.pactId, pactRound: assignment.pactRound }
        : qa
          ? {
              attempt: assignment.attempt,
              reviewedIntegrationSha: assignment.reviewedIntegrationSha,
            }
          : task
            ? {
                taskId: task.id,
                attempt: task.attempt,
                ...(work
                  ? {}
                  : {
                      sourceDigest: invitation.sourceDigest,
                      checksDigest: invitation.checksDigest,
                    }),
              }
            : { planningAttempt: metadata.planningAttempt };
      const label = task && metadata.taskLabels[task.id]!;
      const kind = coordinationAssignment
        ? 'coordination_request'
        : qa
          ? 'qa_available'
          : !task
            ? 'planning_request'
            : work
              ? 'work_available'
              : 'review_available';
      const sent = sharedServiceAccess(
        {
          credentialId: credential.id,
          userId: credential.userId,
          poolId: credential.poolId,
          tenantId: this.tenantId,
        },
        scope.scopeId,
        'claim',
      )(() =>
        bus.send(
          { tenantId: this.tenantId, actorId: coordination.coordinatorActorId },
          {
            destKind: 'actor',
            dest: mailbox,
            type: 'event',
            correlationId,
            body: {
              scopeId: scope.scopeId,
              runId: metadata.runId,
              kind,
              summary: label
                ? label.title
                : coordinationAssignment
                  ? bulletinCoordination
                    ? 'Review peer bulletins'
                    : 'Respond to peer pact'
                  : qa
                    ? 'Verify integrated run'
                    : 'Scoped planning',
              createdAt: at,
              ...(qa
                ? { capabilities: [] }
                : label
                  ? { capabilities: work ? label.capabilities : label.reviewCapabilities }
                  : {}),
              ...target,
            },
          },
        ),
      );
      replacementInvitationMessageId = sent.messageId;
      // Recovered reviews and QA retain producer, tree, and verification-job bindings.
      const replacement = {
        ...(assignment.kind === 'review' || assignment.kind === 'qa' ? invitation : {}),
      };
      delete replacement.assignmentId;
      delete replacement.sessionId;
      delete replacement.retirementReason;
      coordination.invitations.push({
        ...replacement,
        messageId: sent.messageId,
        mailboxActorId: mailbox,
        kind: assignment.kind,
        state: 'active',
        eligibilityGeneration: ++coordination.invitationGeneration,
        ...target,
      });
    }
    return { taskState, planningState, replacementInvitationMessageId };
  }

  quotaState(nodeId: string, provider: ProviderDriverId): QuotaWindowState | undefined {
    const { database } = this.options;
    if (database) {
      return database
        .prepare<[string, string, string], QuotaWindowState>(
          `SELECT
        provider, state, utilization_pct AS utilizationPct, resets_at AS resetsAt, reason, updated_at AS updatedAt
        FROM slot_quota_state WHERE tenant_id = ? AND node_id = ? AND provider = ?`,
        )
        .get(this.tenantId, nodeId, provider);
    }
    const state = this.quotaStates.get(JSON.stringify([nodeId, provider]));
    return state && { ...state };
  }

  private saveQuotaState(nodeId: string, quota: QuotaWindowState): void {
    const { database, store } = this.options;
    if (database) {
      database
        .prepare(
          `INSERT INTO slot_quota_state
        (tenant_id, node_id, provider, state, utilization_pct, resets_at, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, node_id, provider) DO UPDATE SET state = excluded.state, utilization_pct = excluded.utilization_pct,
          resets_at = excluded.resets_at, reason = excluded.reason, updated_at = excluded.updated_at`,
        )
        .run(
          this.tenantId,
          nodeId,
          quota.provider,
          quota.state,
          quota.utilizationPct,
          quota.resetsAt,
          quota.reason,
          quota.updatedAt,
        );
    } else {
      store.afterCommit(() =>
        this.quotaStates.set(JSON.stringify([nodeId, quota.provider]), { ...quota }),
      );
    }
  }

  private contributorSession(
    credential: SharedCredential,
    input: { scopeId: string; sessionId: string; generation: number },
    now: number,
  ) {
    const { store } = this.options;
    const scope = store.getSharedScope(this.tenantId, input.scopeId);
    const poolId = credential.poolId;
    const grant = poolId && store.getSharedGrant(this.tenantId, input.scopeId, poolId);
    if (
      !poolId ||
      !credential.permissions.includes('contribute') ||
      !credential.scopeIds.includes(input.scopeId) ||
      !scope?.enabled ||
      !scope.allowedPoolIds.includes(poolId) ||
      !grant ||
      !grant.enabled ||
      grant.ownerUserId !== credential.userId ||
      !credential.repositories.some(
        (repo) =>
          repo.installationId === scope.installationId && repo.repositoryId === scope.repositoryId,
      )
    ) {
      throw new PostboxError('FORBIDDEN', 'current scoped contributor grant required');
    }

    const session = store.getSharedSession(this.tenantId, input.sessionId);
    if (
      !session ||
      session.scopeId !== scope.scopeId ||
      session.status !== 'active' ||
      !(Date.parse(session.expiresAt) > now) ||
      session.generation !== input.generation ||
      session.credentialId !== credential.id ||
      session.poolId !== poolId ||
      session.userId !== credential.userId
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'current matching contributor session required');
    const allows = (role: CanonicalSharedRole) =>
      [session, credential, grant].every((authority) => hasRole(authority, role));
    return { scope, session, grant, poolId, allows };
  }

  private currentAssignment(credential: SharedCredential, input: AssignmentAuthority, now: number) {
    const planning = input.planningAttempt !== undefined;
    const pactCoordination = input.pactId !== undefined || input.pactRound !== undefined;
    const bulletinCoordination = input.coordinationKind === 'bulletin';
    const coordinationTarget = pactCoordination || bulletinCoordination;
    if (
      bulletinCoordination
        ? !input.bulletinBatch ||
          pactCoordination ||
          planning ||
          input.taskId !== undefined ||
          input.attempt !== undefined
        : pactCoordination
          ? !input.pactId ||
            input.pactRound === undefined ||
            planning ||
            input.taskId !== undefined ||
            input.attempt !== undefined
          : planning
            ? input.taskId !== undefined || input.attempt !== undefined
            : input.taskId === undefined || input.attempt === undefined
    )
      throw new PostboxError('BAD_REQUEST', 'exactly one assignment target is required');
    const { store } = this.options;
    const { scope, session, grant, poolId, allows } = this.contributorSession(
      credential,
      input,
      now,
    );
    if (input.provider !== undefined && session.provider !== input.provider)
      throw staleAssignment();
    const run = store.getCrewRun(this.tenantId, input.runId);
    const metadata = store.getSharedRun(this.tenantId, input.runId);
    const coordination = metadata?.coordination;
    const assignment = coordination?.assignments.find(
      (entry) => entry.assignmentId === input.assignmentId,
    );
    if (
      !run ||
      ['done', 'stopped', 'failed'].includes(run.state) ||
      !metadata ||
      metadata.scopeId !== scope.scopeId ||
      !coordination ||
      !assignment ||
      (assignment.kind === 'planning') !== planning ||
      (assignment.kind === 'coordination') !== coordinationTarget ||
      !leaseCurrent(assignment, now) ||
      assignment.runId !== input.runId ||
      assignment.scopeId !== scope.scopeId ||
      assignment.credentialId !== credential.id ||
      assignment.userId !== credential.userId ||
      assignment.poolId !== poolId ||
      assignment.sessionId !== session.sessionId ||
      assignment.generation !== session.generation ||
      assignment.hostId !== session.hostId ||
      assignment.agentId !== session.agentId ||
      assignment.processInstanceId !== input.processInstanceId ||
      !/^[a-f0-9]{64}$/.test(assignment.tokenHash) ||
      !timingSafeEqual(
        Buffer.from(assignment.tokenHash, 'hex'),
        Buffer.from(hashToken(input.token), 'hex'),
      )
    ) {
      throw staleAssignment();
    }
    const role = assignmentRoles[assignment.kind];
    if (
      !allows(role) ||
      !session.workspaceIds.includes(assignment.workspaceId) ||
      ![credential.workspaces, grant.workspaces].every((workspaces) =>
        workspaces.some(
          (workspace) =>
            workspace.id === assignment.workspaceId &&
            workspace.repositoryId === scope.repositoryId,
        ),
      )
    ) {
      throw new PostboxError('FORBIDDEN', 'assignment role or workspace is no longer granted');
    }
    const member = store.getCrewMember(this.tenantId, assignment.memberId);
    const invitation = coordination.invitations.find(
      (entry) => entry.messageId === assignment.invitationMessageId,
    );
    if (
      !member ||
      member.crewRunId !== run.id ||
      member.role !== role ||
      !invitation ||
      invitation.state !== 'claimed' ||
      invitation.kind !== assignment.kind ||
      invitation.assignmentId !== assignment.assignmentId ||
      invitation.sessionId !== session.sessionId
    ) {
      throw staleAssignment();
    }
    if (assignment.kind === 'coordination') {
      if (!scope.plannerPoolIds.includes(poolId) || !credential.permissions.includes('plan'))
        throw staleAssignment();
      if (bulletinCoordination) {
        // The winning claim captures arrivals since invitation publication. Its
        // snapshot is authoritative; the invitation retains its retry identity.
        if (
          assignment.coordinationKind !== 'bulletin' ||
          invitation.coordinationKind !== 'bulletin' ||
          !sameBulletinBatch(input.bulletinBatch, assignment.bulletinBatch)
        )
          throw staleAssignment();
        return { scope, session, metadata, coordination, assignment, member, invitation };
      }
      const pact = store.getCrossCrewPact(this.tenantId, scope.scopeId, input.pactId!);
      if (
        assignment.coordinationKind === 'bulletin' ||
        invitation.coordinationKind === 'bulletin' ||
        input.pactId !== assignment.pactId ||
        input.pactId !== invitation.pactId ||
        input.pactRound !== assignment.pactRound ||
        input.pactRound !== invitation.pactRound ||
        !pact ||
        pact.round !== input.pactRound ||
        !(
          (pact.state === 'proposed' && pact.round === 1) ||
          (pact.state === 'countered' && pact.round === 2)
        ) ||
        (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) !== run.id
      )
        throw staleAssignment();
      return { scope, session, metadata, coordination, assignment, member, invitation };
    }
    if (assignment.kind === 'qa') {
      // The v1 charter and quota contracts address QA using the run ID in taskId.
      if (
        input.taskId !== run.id ||
        metadata.qaState !== 'in_qa' ||
        input.attempt !== metadata.qaAttempt ||
        input.attempt !== assignment.attempt ||
        input.attempt !== invitation.attempt ||
        !metadata.reviewedIntegrationSha ||
        assignment.reviewedIntegrationSha !== metadata.reviewedIntegrationSha ||
        invitation.reviewedIntegrationSha !== metadata.reviewedIntegrationSha
      )
        throw staleAssignment();
      return { scope, session, metadata, coordination, assignment, member, invitation };
    }
    if (assignment.kind === 'planning') {
      if (
        !scope.plannerPoolIds.includes(poolId) ||
        !credential.permissions.includes('plan') ||
        !['claimed', 'planned'].includes(metadata.planningState) ||
        input.planningAttempt !== metadata.planningAttempt ||
        input.planningAttempt !== assignment.planningAttempt ||
        input.planningAttempt !== invitation.planningAttempt
      )
        throw staleAssignment();
      this.assertPlanningAuthority(scope, run.id, assignment.designAuthorization);
      return { scope, session, metadata, coordination, assignment, member, invitation };
    }
    const task = input.taskId && store.getTask(this.tenantId, input.taskId);
    if (
      !task ||
      task.crewRunId !== run.id ||
      task.attempt !== input.attempt ||
      !metadata.taskLabels[task.id] ||
      assignment.taskId !== task.id ||
      assignment.attempt !== task.attempt ||
      invitation.taskId !== task.id ||
      invitation.attempt !== task.attempt
    )
      throw staleAssignment();
    let sourceAttempt: number | undefined;
    if (assignment.kind === 'work') {
      if (task.state !== 'claimed' || task.claimedBy !== member.id) throw staleAssignment();
    } else {
      const anyRecheck = activeOrClearedRecheckForTask(metadata, task);
      if (anyRecheck) {
        const boundRecheck = boundRecheckForTaskReview({ metadata, task, mode: 'review_ready' });
        if (!boundRecheck) throw staleAssignment();
        const outcome = currentOutcome(coordination, task, boundRecheck.sourceAttempt);
        const attemptGit = store.getTaskAttemptGit(
          this.tenantId,
          run.id,
          task.id,
          boundRecheck.sourceAttempt,
        );
        if (
          !outcome?.sourceDigest ||
          outcome.sourceDigest !== boundRecheck.sourceDigest ||
          outcome.checksDigest !== boundRecheck.checksDigest ||
          outcome.sourceDigest !== assignment.sourceDigest ||
          outcome.checksDigest !== assignment.checksDigest ||
          invitation.sourceDigest !== outcome.sourceDigest ||
          invitation.checksDigest !== outcome.checksDigest ||
          !attemptGit ||
          attemptGit.baseSha !== boundRecheck.baseSha ||
          attemptGit.reviewedSha !== boundRecheck.commitSha
        )
          throw staleAssignment();
        sourceAttempt = boundRecheck.sourceAttempt;
      } else {
        const outcome = currentOutcome(coordination, task);
        if (
          task.state !== 'completed' ||
          !outcome?.sourceDigest ||
          outcome.sourceDigest !== assignment.sourceDigest ||
          outcome.checksDigest !== assignment.checksDigest ||
          invitation.sourceDigest !== outcome.sourceDigest ||
          invitation.checksDigest !== outcome.checksDigest
        )
          throw staleAssignment();
      }
    }
    return {
      scope,
      session,
      metadata,
      coordination,
      assignment,
      task,
      member,
      invitation,
      sourceAttempt,
    };
  }

  private currentPlanningAuthorization(
    scope: SharedScopeRecord,
    runId: string,
  ): SharedDesignAuthorization | undefined {
    return resolveSharedDesignAuthorization(
      this.options.store,
      this.tenantId,
      this.options.shared,
      scope,
      runId,
    );
  }

  private assertPlanningAuthority(
    scope: SharedScopeRecord,
    runId: string,
    actual: SharedDesignAuthorization | undefined,
  ): void {
    const expected = this.currentPlanningAuthorization(scope, runId);
    if (!actual || !expected)
      throw new PostboxError(
        'DESIGN_NOT_ACCEPTED',
        'current independent design authorization required',
      );
    if (canonicalCrewPayload(actual) !== canonicalCrewPayload(expected))
      throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design authorization changed');
  }

  private workCanResume(
    task: Task,
    integration: boolean,
    coordination: SharedCoordinationState,
    requiredChecks: string[],
    reviewIndependence?: SharedScopeRecord['reviewIndependence'],
  ): boolean {
    const { store } = this.options;
    const revisions = store.listCrewRecords(this.tenantId, task.crewRunId);
    if (
      revisions.some((record) => {
        if (
          record.kind !== 'request' ||
          record.payload.shared !== true ||
          !record.payload.blocker ||
          typeof record.payload.blocker !== 'object' ||
          !('affectedTaskIds' in record.payload.blocker) ||
          !Array.isArray(record.payload.blocker.affectedTaskIds) ||
          !record.payload.blocker.affectedTaskIds.includes(task.id)
        )
          return false;
        const related = revisions.filter((entry) => entry.payload.changeRequestId === record.key);
        const decision = related.filter((entry) => entry.kind === 'decision').at(-1);
        return (
          !related.some((entry) => entry.kind === 'amendment') &&
          (!decision || decision.payload.decision === 'approved')
        );
      })
    )
      return false;
    const metadata = store.getSharedRun(this.tenantId, task.crewRunId);
    const tasks = store.listTasks(task.crewRunId);
    const dependencies = integration
      ? tasks.filter((entry) => entry.id !== task.id).map((entry) => entry.id)
      : task.dependsOn;
    return dependencies.every((id) => {
      const dependency = tasks.find((entry) => entry.id === id);
      return (
        dependency !== undefined &&
        dependencyAccepted(
          store,
          coordination,
          dependency,
          requiredChecks,
          undefined,
          reviewIndependence,
          metadata,
        )
      );
    });
  }

  private async artifactDirectory(): Promise<string> {
    const directory = this.options.artifactDirectory;
    if (!directory) throw new PostboxError('NOT_FOUND', 'pool artifact storage is unavailable');
    if (!isAbsolute(directory)) throw new Error('artifact directory must be absolute');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      realpathSync(directory) !== directory ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('artifact directory must be canonical and owner-private');
    return directory;
  }

  async uploadArtifacts(bearer: string | undefined, raw: unknown) {
    const input = parsePoolInviteInput(poolInviteContract.artifactUpload.inputSchema, raw);
    const onboarding = this.requireOnboarding();
    const authorize = () =>
      this.options.store.transaction(() => {
        const { assignment } = this.currentAssignment(
          this.credential(bearer),
          input,
          this.clock.now().getTime(),
        );
        if (assignment.kind !== 'work') throw staleAssignment();
      });
    authorize();
    const key = createHmac('sha256', this.options.shared.replayKey)
      .update(`postbox/pool-artifacts/v1\0${input.scopeId}\0${input.assignmentId}`)
      .digest('base64url');
    const source = `source-${key}.json`;
    const evidence = `evidence-${key}.json`;
    const entries = [
      { path: source, bytes: Buffer.from(input.manifest).toString('base64') },
      { path: evidence, bytes: Buffer.from(input.evidence).toString('base64') },
      ...input.files,
    ];
    const paths = new Set<string>();
    for (const { path, bytes } of entries) {
      const content = Buffer.from(bytes, 'base64');
      if (
        !validArtifactPath(path) ||
        paths.has(path) ||
        content.length > 1_048_576 ||
        content.toString('base64') !== bytes
      )
        throw new PostboxError('BAD_REQUEST', 'invalid artifact content or path');
      paths.add(path);
    }
    const snapshot = JSON.stringify(
      Object.fromEntries(entries.map(({ path, bytes }) => [path, bytes])),
    );
    if (Buffer.byteLength(snapshot) > poolInviteContract.artifactUpload.bodyLimit)
      throw new PostboxError('BAD_REQUEST', 'artifact snapshot exceeds the upload limit');
    const directory = await this.artifactDirectory();
    const path = join(directory, `${key}.json`);
    const staging = join(directory, `.upload-${randomBytes(16).toString('hex')}`);
    try {
      await writeFile(staging, snapshot, { flag: 'wx', mode: 0o600 });
      authorize();
      try {
        await link(staging, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if ((await readFile(privateGitConfig(path), 'utf8')) !== snapshot)
          throw new PostboxError('CONFLICT', 'the assignment already published another snapshot');
      }
      authorize();
    } finally {
      await rm(staging, { force: true });
    }
    const url = `${onboarding.coordinatorUrl}${poolInviteContract.artifactUpload.path}/${key}`;
    return { sourceUri: `${url}/${source}`, evidenceUri: `${url}/${evidence}` };
  }

  async readArtifact(raw: unknown): Promise<Buffer> {
    const { key, '*': name } = parsePoolInviteInput(
      poolInviteContract.artifactRead.inputSchema,
      raw,
    );
    const missing = () => new PostboxError('NOT_FOUND', 'artifact not found');
    if (!validArtifactPath(name)) throw missing();
    const path = join(await this.artifactDirectory(), `${key}.json`);
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(await readFile(privateGitConfig(path), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing();
      throw error;
    }
    if (!snapshot || typeof snapshot !== 'object' || !Object.hasOwn(snapshot, name))
      throw missing();
    const bytes = (snapshot as Record<string, unknown>)[name];
    if (typeof bytes !== 'string') throw missing();
    return Buffer.from(bytes, 'base64');
  }

  private async verificationBundleDir(): Promise<string> {
    const directory =
      this.options.verificationBundleDirectory ??
      (this.options.artifactDirectory
        ? join(this.options.artifactDirectory, 'verification-bundles')
        : undefined);
    if (!directory)
      throw new PostboxError('NOT_FOUND', 'verification bundle storage is unavailable');
    if (!isAbsolute(directory)) throw new Error('verification bundle directory must be absolute');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      realpathSync(directory) !== directory ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('verification bundle directory must be canonical and owner-private');
    return directory;
  }

  private async runEphemeralGit(
    cwd: string,
    args: string[],
    env: Record<string, string>,
    stdin?: Buffer,
    limits?: {
      maxStdoutBytes?: number;
      timeoutMs?: number;
      onStdoutLimitExceeded?: (partialStdout: Buffer) => Error | undefined;
    },
  ): Promise<Buffer> {
    const maxStdoutBytes = limits?.maxStdoutBytes ?? VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES;
    const timeoutMs = limits?.timeoutMs ?? VBUNDLE_GIT_TIMEOUT_MS;
    const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        'git',
        [
          '-c',
          `core.hooksPath=${nullFile}`,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'commit.gpgSign=false',
          '-c',
          'protocol.ext.allow=never',
          ...args,
        ],
        {
          cwd,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: nullFile,
            ...env,
          },
        },
      );
      const out: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(new PostboxError('EXTERNAL_UNAVAILABLE', 'source-only tree verification timed out'));
      }, timeoutMs);
      child.stdout.on('data', (c: Buffer) => {
        if (settled) return;
        const prevBytes = outBytes;
        outBytes += c.length;
        if (outBytes > maxStdoutBytes) {
          let limitErr: Error | undefined;
          if (limits?.onStdoutLimitExceeded) {
            const keep = Math.max(0, maxStdoutBytes + 1 - prevBytes);
            if (keep > 0) out.push(c.subarray(0, keep));
            limitErr = limits.onStdoutLimitExceeded(Buffer.concat(out, prevBytes + keep));
          }
          fail(limitErr ?? new PostboxError('BAD_REQUEST', 'source-only git output exceeds limit'));
          return;
        }
        out.push(c);
      });
      child.stderr.on('data', (c: Buffer) => {
        if (errBytes >= VBUNDLE_GIT_MAX_STDERR_BYTES) return;
        errBytes += c.length;
      });
      child.on('error', (err) => fail(err));
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out, outBytes));
        else
          reject(
            new PostboxError(
              'CONFLICT',
              `source-only tree verification failed (${code ?? 'signal'})`,
            ),
          );
      });
      child.stdin.on('error', () => undefined);
      if (stdin !== undefined) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }

  private async isCommitOnAncestryRange(
    repoPath: string,
    rangeStart: string,
    candidate: string,
    rangeEnd: string,
  ): Promise<boolean> {
    if (!validSha(rangeStart) || !validSha(candidate) || !validSha(rangeEnd)) return false;
    try {
      const shallow = (
        await this.runEphemeralGit(
          repoPath,
          ['rev-parse', '--is-shallow-repository'],
          {},
          undefined,
          {
            maxStdoutBytes: 1024,
          },
        )
      )
        .toString('utf8')
        .trim();
      if (shallow !== 'false') return false;
      const startOk =
        rangeStart === candidate || (await gitIsAncestor(repoPath, rangeStart, candidate));
      if (!startOk) return false;
      return candidate === rangeEnd || (await gitIsAncestor(repoPath, candidate, rangeEnd));
    } catch {
      return false;
    }
  }

  private async isAuthorizedVerificationBase(
    repoPath: string,
    pin: { baseSha: string; integrationSha?: string | null },
    baseSha: string,
    taskAttemptBaseSha?: string,
    previousReviewedSha?: string,
  ): Promise<boolean> {
    if (baseSha === pin.baseSha) return true;
    if (
      pin.integrationSha &&
      pin.integrationSha !== pin.baseSha &&
      baseSha === pin.integrationSha
    ) {
      return true;
    }
    if (previousReviewedSha && baseSha === previousReviewedSha) return true;
    if (
      taskAttemptBaseSha &&
      taskAttemptBaseSha === baseSha &&
      pin.integrationSha &&
      pin.integrationSha !== pin.baseSha
    ) {
      return this.isCommitOnAncestryRange(repoPath, pin.baseSha, baseSha, pin.integrationSha);
    }
    return false;
  }

  /**
   * Resolve and validate current C1a-equivalent stage authority and return a
   * canonical snapshot string used to detect drift between pre-I/O check,
   * commit, and post-I/O release.
   */
  private resolveVerificationStageSnapshot(params: {
    scopeId: string;
    runId: string;
    stage: 'work' | 'review' | 'qa';
    target: VerificationTargetIdentity;
    workAssignmentId?: string;
    requireActiveWorkAssignment?: boolean;
    allowWaitingVerificationWorkAssignment?: boolean;
    waitingJobId?: string;
    waitingTransferKey?: string;
    allowLegacyVerificationRecheck?: {
      expectedTaskAttempt: number;
      priorProducerAssignmentId: string;
      policyDigest: string;
      recheckId?: string;
      recheckState?: SharedLegacyVerificationRecheckRecord['state'];
      sourceAttempt?: number;
      requiredChecksDigest?: string;
      transferKey?: string;
      jobId?: string;
    };
    job?: {
      checkId: string;
      profileVersion: string;
      profileDigest: string;
      policyDigest: string;
      inputsDigest: string;
      requiredChecksDigest: string;
    };
  }): {
    scope: ReturnType<PoolInvitesService['options']['store']['getSharedScope']> & object;
    metadata: ReturnType<PoolInvitesService['options']['store']['getSharedRun']> & object;
    pin: NonNullable<ReturnType<PoolInvitesService['getRunPin']>>;
    repoPath: string;
    policy: NonNullable<
      NonNullable<
        ReturnType<PoolInvitesService['options']['store']['getSharedRun']>
      >['effectiveVerificationPolicy']
    >;
    pinnedChecks: string[];
    issueLabels: string[];
    qaStage: string | null;
    deliveryEnabled: boolean;
    taskAttemptGit?: ReturnType<PoolInvitesService['options']['store']['getTaskAttemptGit']>;
    previousAttemptGit?: ReturnType<PoolInvitesService['options']['store']['getTaskAttemptGit']>;
    waitingCandidate?: SharedWaitingCandidateRecord;
    snapshot: string;
  } {
    const scope = this.options.store.getSharedScope(this.tenantId, params.scopeId);
    if (!scope?.enabled) {
      throw new PostboxError('FORBIDDEN', 'repository scope is unavailable');
    }
    const metadata = this.options.store.getSharedRun(this.tenantId, params.runId);
    if (!metadata?.coordination || metadata.scopeId !== scope.scopeId) {
      throw new PostboxError('NOT_FOUND', 'shared run not found for verification bundle');
    }
    if (metadata.reconciliation?.blocked) {
      throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
    }
    const run = this.options.store.getCrewRun(this.tenantId, params.runId);
    if (!run || TERMINAL_RUN_STATES.has(run.state)) {
      throw staleAssignment();
    }
    if (
      params.target.kind === 'candidate' &&
      metadata.taskLabels[params.target.taskId]?.deliveryMode === 'evidence_only'
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'evidence_only tasks remain disabled for verification bundles',
      );
    }
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) {
      throw new PostboxError(
        'FORBIDDEN',
        'verification bundles require an admission-pinned effectiveVerificationPolicy',
      );
    }
    const pin = this.getRunPin(params.runId);
    if (!pin) {
      throw new PostboxError(
        'CONFLICT',
        'coordinator run Git pin required for verification bundle',
      );
    }
    const resolvedRepoPath = this.options.verificationBundleRepoPath?.({
      owner: scope.owner,
      repository: scope.repository,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
    });
    if (
      typeof resolvedRepoPath !== 'string' ||
      resolvedRepoPath.trim().length === 0 ||
      !isAbsolute(resolvedRepoPath)
    ) {
      throw new PostboxError(
        'FORBIDDEN',
        'coordinator repository authority required for verification bundle',
      );
    }
    const canonicalList = (values: readonly string[]) =>
      [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pinnedChecks = canonicalList(
      pinnedStageChecks(
        metadata,
        params.stage,
        params.target.kind === 'candidate' ? params.target.taskId : undefined,
      ),
    );
    const issueLabels = canonicalList(
      (metadata as { issueLabels?: readonly string[] }).issueLabels ?? [],
    );
    const qaStage = metadata.qaStage ?? scope.qaStage ?? null;
    const deliveryEnabled = isDeliveryEnabled(metadata, scope, false);
    if (params.stage === 'qa' && qaStage === 'off') {
      throw new PostboxError('FORBIDDEN', 'qaStage is off; QA verification bundle is unavailable');
    }
    if (params.stage === 'qa' && !deliveryEnabled && pinnedChecks.length > 0) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'delivery is disabled for required QA verification checks',
      );
    }
    if (params.job) {
      if (policy.policyDigest !== params.job.policyDigest) {
        throw new PostboxError(
          'CONFLICT',
          'verification job policyDigest does not match pinned effectiveVerificationPolicy',
        );
      }
      const checkPin = policy.checks[params.job.checkId];
      if (!checkPin) {
        throw new PostboxError(
          'FORBIDDEN',
          'verification job checkId has no pinned profile in effectiveVerificationPolicy',
        );
      }
      if (checkPin.profileVersion !== params.job.profileVersion) {
        throw new PostboxError(
          'CONFLICT',
          'verification job profileVersion does not match pinned check profile',
        );
      }
      if (checkPin.profileDigest !== params.job.profileDigest) {
        throw new PostboxError(
          'CONFLICT',
          'verification job profileDigest does not match pinned check profile',
        );
      }
      if (
        checkPin.inputsDigest !== undefined &&
        checkPin.inputsDigest !== params.job.inputsDigest
      ) {
        throw new PostboxError(
          'CONFLICT',
          'verification job inputsDigest does not match pinned check inputs',
        );
      }
    }
    const policyDigest = policy.policyDigest;
    const assignments = metadata.coordination.assignments ?? [];
    const outcomes = metadata.coordination.outcomes ?? [];

    if (params.stage === 'work') {
      if (
        params.target.kind !== 'candidate' ||
        params.target.scopeId !== scope.scopeId ||
        params.target.runId !== params.runId
      ) {
        throw new PostboxError('CONFLICT', 'work bundle target identity mismatch');
      }
      const target = params.target;
      const task = this.options.store.getTask(this.tenantId, target.taskId);
      if (!task || task.crewRunId !== params.runId || task.attempt !== target.workAttempt) {
        throw new PostboxError(
          'CONFLICT',
          'work bundle target does not match current task attempt',
        );
      }
      const taskAttemptGit = this.options.store.getTaskAttemptGit(
        this.tenantId,
        params.runId,
        target.taskId,
        target.workAttempt,
      );
      const previousReworkBase = selectReworkBase(
        this.options.store,
        this.tenantId,
        params.runId,
        target.taskId,
        target.workAttempt,
      );
      const previousAttemptGit = previousReworkBase?.git;
      if (taskAttemptGit) {
        if (taskAttemptGit.baseSha !== target.baseSha) {
          throw new PostboxError('CONFLICT', 'work target baseSha disagrees with taskAttemptGit');
        }
        if (taskAttemptGit.reviewedSha && taskAttemptGit.reviewedSha !== target.commitSha) {
          throw new PostboxError('CONFLICT', 'work target commitSha disagrees with taskAttemptGit');
        }
      }
      const waitingCandidate = params.allowWaitingVerificationWorkAssignment
        ? metadata.coordination.waitingCandidates?.find(
            (entry) =>
              entry.taskId === target.taskId &&
              entry.workAttempt === target.workAttempt &&
              entry.baseSha === target.baseSha &&
              entry.commitSha === target.commitSha &&
              entry.treeSha === target.treeSha &&
              entry.sourceDigest === target.sourceDigest &&
              entry.originalProducerMemberId === target.originalProducerMemberId &&
              entry.originalProducerUserId === target.originalProducerUserId &&
              entry.policyDigest === policyDigest &&
              (params.waitingTransferKey === undefined ||
                entry.transferKey === params.waitingTransferKey) &&
              (params.waitingJobId === undefined ||
                entry.verificationJobIds.includes(params.waitingJobId)),
          )
        : undefined;
      const workAssignment = assignments.find(
        (entry) =>
          entry.kind === 'work' &&
          entry.scopeId === scope.scopeId &&
          entry.runId === params.runId &&
          entry.taskId === target.taskId &&
          entry.attempt === target.workAttempt &&
          (entry.state === 'active' ||
            (entry.state === 'waiting_verification' &&
              waitingCandidate?.originalAssignmentId === entry.assignmentId)) &&
          (params.workAssignmentId === undefined || entry.assignmentId === params.workAssignmentId),
      );
      if (params.requireActiveWorkAssignment !== false && !workAssignment) {
        throw new PostboxError('DEPENDENCY_BLOCKED', 'active work assignment pin is required');
      }
      if (workAssignment) {
        if (
          target.originalProducerMemberId !== workAssignment.memberId ||
          target.originalProducerUserId !== workAssignment.userId
        ) {
          throw new PostboxError(
            'CONFLICT',
            'work target producer does not match active assignment',
          );
        }
        if (
          workAssignment.sourceDigest !== undefined &&
          target.sourceDigest !== workAssignment.sourceDigest
        ) {
          throw new PostboxError(
            'CONFLICT',
            'work target sourceDigest disagrees with active assignment',
          );
        }
      }
      const snapshot = canonicalCrewPayload({
        stage: 'work',
        target,
        repoPath: resolvedRepoPath,
        policyDigest,
        pinnedChecks,
        issueLabels,
        qaStage,
        deliveryEnabled,
        pinBaseSha: pin.baseSha,
        pinIntegrationSha: pin.integrationSha ?? null,
        taskAttempt: task.attempt,
        workAssignmentId: workAssignment?.assignmentId ?? null,
        workAssignmentState: workAssignment?.state ?? null,
        workAssignmentSourceDigest: workAssignment?.sourceDigest ?? null,
        waitingCandidateId: waitingCandidate?.waitingCandidateId ?? null,
        waitingCandidateResumeState: waitingCandidate?.resumeState ?? null,
        taskAttemptBaseSha: taskAttemptGit?.baseSha ?? null,
        taskAttemptReviewedSha: taskAttemptGit?.reviewedSha ?? null,
        previousReworkBase: previousReworkBase ?? null,
      });
      return {
        scope,
        metadata,
        pin,
        repoPath: resolvedRepoPath,
        policy,
        pinnedChecks,
        issueLabels,
        qaStage,
        deliveryEnabled,
        taskAttemptGit,
        previousAttemptGit,
        waitingCandidate,
        snapshot,
      };
    }

    if (params.stage === 'review') {
      if (
        params.target.kind !== 'candidate' ||
        params.target.scopeId !== scope.scopeId ||
        params.target.runId !== params.runId
      ) {
        throw new PostboxError('BAD_REQUEST', 'review bundle requires matching candidate target');
      }
      const target = params.target;
      const task = this.options.store.getTask(this.tenantId, target.taskId);
      const legacyRecheck = params.allowLegacyVerificationRecheck;
      const persistedRecheck =
        legacyRecheck?.recheckId !== undefined && task
          ? boundActiveRecheckForCandidate({
              metadata,
              task,
              target,
              policyDigest,
              job: {
                ...(legacyRecheck.jobId !== undefined ? { jobId: legacyRecheck.jobId } : {}),
                policyDigest: params.job?.policyDigest ?? legacyRecheck.policyDigest,
                requiredChecksDigest:
                  params.job?.requiredChecksDigest ?? legacyRecheck.requiredChecksDigest ?? '',
                ...(legacyRecheck.transferKey !== undefined
                  ? { transferKey: legacyRecheck.transferKey }
                  : {}),
              },
            })
          : undefined;
      const taskAssignmentIds =
        legacyRecheck && task
          ? new Set(
              assignments
                .filter((entry) => entry.taskId === task.id)
                .map((entry) => entry.assignmentId),
            )
          : new Set<string>();
      const hasLegacyRecheckConflict = Boolean(
        legacyRecheck &&
        task &&
        (outcomes.some((entry) => entry.taskId === task.id && entry.attempt === task.attempt) ||
          metadata.coordination.quarantines.some(
            (entry) =>
              entry.assignmentId === legacyRecheck.priorProducerAssignmentId ||
              taskAssignmentIds.has(entry.assignmentId),
          )),
      );
      const recheckMatched = Boolean(
        legacyRecheck &&
        task &&
        task.crewRunId === params.runId &&
        (task.state === 'blocked' || task.state === 'needs_human') &&
        Number.isSafeInteger(task.attempt) &&
        task.attempt >= 1 &&
        Number.isSafeInteger(legacyRecheck.expectedTaskAttempt) &&
        task.attempt === legacyRecheck.expectedTaskAttempt &&
        Number.isSafeInteger(target.workAttempt) &&
        target.workAttempt >= 0 &&
        target.workAttempt === task.attempt - 1 &&
        policyDigest === legacyRecheck.policyDigest &&
        !hasLegacyRecheckConflict &&
        (legacyRecheck.recheckId === undefined ||
          (persistedRecheck !== undefined &&
            persistedRecheck.recheckId === legacyRecheck.recheckId &&
            persistedRecheck.state === legacyRecheck.recheckState &&
            persistedRecheck.priorProducerAssignmentId ===
              legacyRecheck.priorProducerAssignmentId &&
            persistedRecheck.sourceAttempt === target.workAttempt &&
            persistedRecheck.requiredChecksDigest === legacyRecheck.requiredChecksDigest &&
            persistedRecheck.transferKey === legacyRecheck.transferKey)),
      );
      if (
        !task ||
        task.crewRunId !== params.runId ||
        (!recheckMatched && task.attempt !== target.workAttempt)
      ) {
        throw new PostboxError(
          'CONFLICT',
          'review bundle target does not match current task attempt',
        );
      }
      const outcome = outcomes.find(
        (entry) =>
          entry.taskId === target.taskId &&
          entry.attempt === target.workAttempt &&
          entry.outcome === 'completed',
      );
      if (!outcome || !outcome.sourceDigest) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'current completed work outcome with sourceDigest pin is required for review bundle',
        );
      }
      if (outcome.sourceDigest !== target.sourceDigest) {
        throw new PostboxError(
          'CONFLICT',
          'review target sourceDigest disagrees with completed outcome',
        );
      }
      const workAssignment = assignments.find(
        (entry) =>
          entry.assignmentId === outcome.assignmentId &&
          entry.kind === 'work' &&
          entry.scopeId === scope.scopeId &&
          entry.runId === params.runId &&
          entry.taskId === target.taskId &&
          entry.attempt === target.workAttempt &&
          (entry.state === 'completed' ||
            (recheckMatched &&
              legacyRecheck &&
              entry.assignmentId === legacyRecheck.priorProducerAssignmentId &&
              entry.state === 'fenced')),
      );
      if (!workAssignment) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'completed work assignment referenced by outcome is required for review bundle',
        );
      }
      if (
        target.originalProducerMemberId !== workAssignment.memberId ||
        target.originalProducerUserId !== workAssignment.userId
      ) {
        throw new PostboxError(
          'CONFLICT',
          'review target producer disagrees with completed work assignment',
        );
      }
      const taskAttemptGit = this.options.store.getTaskAttemptGit(
        this.tenantId,
        params.runId,
        target.taskId,
        target.workAttempt,
      );
      if (!taskAttemptGit || !taskAttemptGit.reviewedSha || !validSha(taskAttemptGit.reviewedSha)) {
        throw new PostboxError(
          'DEPENDENCY_BLOCKED',
          'pinned taskAttemptGit with reviewedSha is required for review bundle',
        );
      }
      if (taskAttemptGit.baseSha !== target.baseSha) {
        throw new PostboxError('CONFLICT', 'review target baseSha disagrees with taskAttemptGit');
      }
      if (taskAttemptGit.reviewedSha !== target.commitSha) {
        throw new PostboxError(
          'CONFLICT',
          'review target commitSha disagrees with pinned reviewedSha',
        );
      }
      const previousReworkBase = selectReworkBase(
        this.options.store,
        this.tenantId,
        params.runId,
        target.taskId,
        target.workAttempt,
      );
      const previousAttemptGit = previousReworkBase?.git;
      const snapshot = canonicalCrewPayload({
        stage: 'review',
        target,
        repoPath: resolvedRepoPath,
        policyDigest,
        pinnedChecks,
        issueLabels,
        qaStage,
        deliveryEnabled,
        pinBaseSha: pin.baseSha,
        pinIntegrationSha: pin.integrationSha ?? null,
        taskAttempt: task.attempt,
        outcomeAssignmentId: outcome.assignmentId,
        outcomeSourceDigest: outcome.sourceDigest,
        workAssignmentMemberId: workAssignment.memberId,
        workAssignmentUserId: workAssignment.userId,
        taskAttemptBaseSha: taskAttemptGit.baseSha,
        taskAttemptReviewedSha: taskAttemptGit.reviewedSha,
        previousReworkBase: previousReworkBase ?? null,
        legacyRecheckMatched: recheckMatched,
        legacyRecheckId: recheckMatched ? (persistedRecheck?.recheckId ?? null) : null,
        legacyRecheckState: recheckMatched ? (persistedRecheck?.state ?? null) : null,
        legacyRecheckProducerAssignmentId: recheckMatched
          ? (legacyRecheck?.priorProducerAssignmentId ?? null)
          : null,
        legacyRecheckRequiredChecksDigest: recheckMatched
          ? (persistedRecheck?.requiredChecksDigest ?? null)
          : null,
        legacyRecheckTransferKey: recheckMatched ? (persistedRecheck?.transferKey ?? null) : null,
      });
      return {
        scope,
        metadata,
        pin,
        repoPath: resolvedRepoPath,
        policy,
        pinnedChecks,
        issueLabels,
        qaStage,
        deliveryEnabled,
        taskAttemptGit,
        previousAttemptGit,
        snapshot,
      };
    }

    // stage === 'qa'
    if (
      params.target.kind !== 'integrated_qa' ||
      params.target.scopeId !== scope.scopeId ||
      params.target.runId !== params.runId
    ) {
      throw new PostboxError('BAD_REQUEST', 'qa bundle requires matching integrated_qa target');
    }
    if (metadata.qaState !== 'in_qa') {
      throw new PostboxError('CONFLICT', 'run qaState is not in_qa for QA verification bundle');
    }
    if (
      !metadata.reviewedIntegrationSha ||
      !validSha(metadata.reviewedIntegrationSha) ||
      !metadata.reviewedIntegrationTreeSha ||
      !validSha(metadata.reviewedIntegrationTreeSha) ||
      typeof metadata.qaAttempt !== 'number' ||
      !Number.isSafeInteger(metadata.qaAttempt) ||
      metadata.qaAttempt < 0
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'complete current QA integration pins are required for qa bundle',
      );
    }
    if (
      !pin.integrationSha ||
      !validSha(pin.integrationSha) ||
      pin.integrationSha === pin.baseSha ||
      pin.integrationSha !== metadata.reviewedIntegrationSha
    ) {
      throw new PostboxError(
        'CONFLICT',
        'reviewed integration commit does not match pinned run Git integration SHA',
      );
    }
    if (
      params.target.qaAttempt !== metadata.qaAttempt ||
      params.target.integratedCommitSha !== metadata.reviewedIntegrationSha ||
      params.target.integratedTreeSha !== metadata.reviewedIntegrationTreeSha
    ) {
      throw new PostboxError('CONFLICT', 'qa target coordinates do not match current QA pins');
    }
    const snapshot = canonicalCrewPayload({
      stage: 'qa',
      target: params.target,
      repoPath: resolvedRepoPath,
      policyDigest,
      pinnedChecks,
      issueLabels,
      qaStage,
      deliveryEnabled,
      pinBaseSha: pin.baseSha,
      pinIntegrationSha: pin.integrationSha,
      qaState: metadata.qaState,
      qaAttempt: metadata.qaAttempt,
      reviewedIntegrationSha: metadata.reviewedIntegrationSha,
      reviewedIntegrationTreeSha: metadata.reviewedIntegrationTreeSha,
    });
    return {
      scope,
      metadata,
      pin,
      repoPath: resolvedRepoPath,
      policy,
      pinnedChecks,
      issueLabels,
      qaStage,
      deliveryEnabled,
      snapshot,
    };
  }

  private assertJobRequiredChecksMatch(params: {
    stage: 'work' | 'review' | 'qa';
    policy: NonNullable<
      NonNullable<
        ReturnType<PoolInvitesService['options']['store']['getSharedRun']>
      >['effectiveVerificationPolicy']
    >;
    pinnedChecks: readonly string[];
    issueLabels: readonly string[];
    qaStage: string | null;
    deliveryEnabled: boolean;
    actualPaths: readonly string[];
    job: {
      checkId: string;
      profileVersion: string;
      profileDigest: string;
      policyDigest: string;
      inputsDigest: string;
      requiredChecksDigest: string;
    };
  }): void {
    const requiredChecks = deriveStageChecksWithActualPaths(params.policy, {
      issueLabels: params.issueLabels,
      actualPaths: params.actualPaths,
      currentChecks: params.pinnedChecks,
      stage: params.stage,
    });
    if (!params.pinnedChecks.every((checkId) => requiredChecks.includes(checkId))) {
      throw new PostboxError('CONFLICT', 'stage verification policy violated monotonicity');
    }
    if (
      params.stage === 'qa' &&
      (params.qaStage === 'off' || !params.deliveryEnabled) &&
      requiredChecks.length > 0
    ) {
      throw new PostboxError(
        'DEPENDENCY_BLOCKED',
        'delivery is disabled or qaStage is off for required QA verification checks',
      );
    }
    if (requiredChecks.length === 0 || !requiredChecks.includes(params.job.checkId)) {
      throw new PostboxError(
        'FORBIDDEN',
        'verification check is not in the coordinator-resolved stage check set',
      );
    }
    const uniqueSortedChecks = [...new Set(requiredChecks)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const expectedEntries = uniqueSortedChecks.map((id) => {
      const checkPin = params.policy.checks[id];
      if (!checkPin) {
        throw new PostboxError(
          'CONFLICT',
          'resolved stage check is missing profile pin in effectiveVerificationPolicy',
        );
      }
      return {
        checkId: id,
        stage: params.stage,
        profileVersion: checkPin.profileVersion,
        profileDigest: checkPin.profileDigest,
      };
    });
    const expectedDigest = createHash('sha256')
      .update(canonicalCrewPayload(expectedEntries))
      .digest('hex');
    if (params.job.requiredChecksDigest !== expectedDigest) {
      throw new PostboxError(
        'CONFLICT',
        'verification job requiredChecksDigest does not match complete resolved stage checks',
      );
    }
  }

  private async resolveActualDiffPathsFromRepo(
    repoPath: string,
    baseSha: string,
    commitSha: string,
  ): Promise<string[]> {
    const rawDiff = await this.runEphemeralGit(
      repoPath,
      [
        'diff-tree',
        '-r',
        '--no-commit-id',
        '--no-renames',
        '-z',
        '--raw',
        '--no-ext-diff',
        baseSha,
        commitSha,
        '--',
      ],
      {},
    );
    const paths: string[] = [];
    let offset = 0;
    while (offset < rawDiff.length) {
      const metaEnd = rawDiff.indexOf(0, offset);
      if (metaEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree record');
      const pathEnd = rawDiff.indexOf(0, metaEnd + 1);
      if (pathEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree path');
      paths.push(decodeStrictGitPath(rawDiff.subarray(metaEnd + 1, pathEnd), 'diff-tree path'));
      offset = pathEnd + 1;
    }
    return [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  private async resolveActualDiffPathsFromTreeBundle(
    repoPath: string,
    baseSha: string,
    files: readonly VerificationSourceBundleEntry[],
    deletions: readonly string[],
  ): Promise<string[]> {
    const rawTree = await this.runEphemeralGit(
      repoPath,
      ['ls-tree', '-r', '-z', '--full-tree', `${baseSha}^{tree}`],
      {},
      undefined,
      { maxStdoutBytes: SOURCE_BUNDLE_MAX_RAW_BYTES },
    );
    const baseEntries = new Map<string, { gitMode: string; oid: string }>();
    let offset = 0;
    while (offset < rawTree.length) {
      const recordEnd = rawTree.indexOf(0, offset);
      if (recordEnd === -1) throw new PostboxError('CONFLICT', 'malformed ls-tree record');
      const record = rawTree.subarray(offset, recordEnd);
      offset = recordEnd + 1;
      const tabIdx = record.indexOf(0x09);
      if (tabIdx === -1) throw new PostboxError('CONFLICT', 'malformed ls-tree path separator');
      const meta = record.subarray(0, tabIdx).toString('utf8');
      const filePath = decodeStrictGitPath(record.subarray(tabIdx + 1), 'ls-tree path');
      const match = VBUNDLE_LS_TREE_META.exec(meta);
      if (!match) throw new PostboxError('CONFLICT', 'unexpected ls-tree format');
      const [, gitMode, objectType, oid] = match;
      if (objectType === 'blob' && gitMode && oid) {
        baseEntries.set(filePath, { gitMode, oid });
      }
    }
    const changed = new Set<string>(deletions);
    const sampleOid = baseEntries.values().next().value?.oid;
    const hashAlgo = sampleOid && sampleOid.length === 64 ? 'sha256' : 'sha1';
    const seen = new Set<string>();
    for (const entry of files) {
      seen.add(entry.path);
      const prev = baseEntries.get(entry.path);
      const gitMode = entry.mode === 'executable' ? '100755' : '100644';
      if (!prev || prev.gitMode !== gitMode) {
        changed.add(entry.path);
        continue;
      }
      const bytes = Buffer.from(entry.bytes, 'base64');
      const blobOid = createHash(hashAlgo)
        .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
        .update(bytes)
        .digest('hex');
      if (blobOid !== prev.oid) {
        changed.add(entry.path);
      }
    }
    for (const basePath of baseEntries.keys()) {
      if (!seen.has(basePath)) changed.add(basePath);
    }
    return [...changed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  private async materializeFullTreeFromGitTree(
    cwd: string,
    treeSha: string,
    env: Record<string, string>,
    deletions: readonly string[],
  ): Promise<{
    sortedFiles: VerificationSourceBundleEntry[];
    sortedDeletions: string[];
  }> {
    const rawTree = await this.runEphemeralGit(
      cwd,
      ['ls-tree', '-r', '-z', '--full-tree', treeSha],
      env,
      undefined,
      { maxStdoutBytes: SOURCE_BUNDLE_MAX_RAW_BYTES },
    );
    const parsedEntries: Array<{
      filePath: string;
      gitMode: '100644' | '100755';
      oid: string;
    }> = [];
    let offset = 0;
    while (offset < rawTree.length) {
      const recordEnd = rawTree.indexOf(0, offset);
      if (recordEnd === -1) throw new PostboxError('CONFLICT', 'malformed ls-tree record');
      const record = rawTree.subarray(offset, recordEnd);
      offset = recordEnd + 1;
      const tabIdx = record.indexOf(0x09);
      if (tabIdx === -1) throw new PostboxError('CONFLICT', 'malformed ls-tree path separator');
      const meta = record.subarray(0, tabIdx).toString('utf8');
      let filePath: string;
      try {
        filePath = decodeStrictGitPath(record.subarray(tabIdx + 1), 'ls-tree path');
      } catch (error) {
        throw new PostboxError(
          'BAD_REQUEST',
          error instanceof Error ? error.message : 'invalid UTF-8 path in Git tree',
        );
      }
      const match = VBUNDLE_LS_TREE_META.exec(meta);
      if (!match) throw new PostboxError('CONFLICT', 'unexpected ls-tree format');
      const [, gitMode, objectType, oid] = match;
      if (objectType !== 'blob' || (gitMode !== '100644' && gitMode !== '100755')) {
        throw new PostboxError(
          'BAD_REQUEST',
          'source-only bundle forbids symlinks, submodules, and special Git modes',
        );
      }
      if (!oid || !validSha(oid)) {
        throw new PostboxError('CONFLICT', 'invalid committed tree blob SHA');
      }
      try {
        validateSourceOnlyBundlePath(filePath);
      } catch (error) {
        throw new PostboxError(
          'BAD_REQUEST',
          error instanceof Error ? error.message : 'forbidden source-only path',
        );
      }
      if (parsedEntries.length + deletions.length >= VBUNDLE_MAX_FILES) {
        throw new PostboxError('BAD_REQUEST', 'source-only bundle file count exceeds limit');
      }
      parsedEntries.push({
        filePath,
        gitMode,
        oid,
      });
    }

    let files: VerificationSourceBundleEntry[] = [];
    if (parsedEntries.length > 0) {
      const parseBatchOutput = (rawBatch: Buffer): VerificationSourceBundleEntry[] => {
        const parsedFiles: VerificationSourceBundleEntry[] = [];
        let totalRawBytes = 0;
        let batchOffset = 0;
        for (const entry of parsedEntries) {
          const headerWindow = rawBatch.subarray(
            batchOffset,
            Math.min(rawBatch.length, batchOffset + 257),
          );
          const headerRelEnd = headerWindow.indexOf(0x0a);
          if (headerRelEnd === -1) {
            throw new PostboxError('CONFLICT', 'malformed cat-file --batch header');
          }
          const header = headerWindow.subarray(0, headerRelEnd).toString('utf8');
          batchOffset += headerRelEnd + 1;
          const firstSpace = header.indexOf(' ');
          const secondSpace = firstSpace === -1 ? -1 : header.indexOf(' ', firstSpace + 1);
          if (
            firstSpace === -1 ||
            secondSpace === -1 ||
            header.indexOf(' ', secondSpace + 1) !== -1
          ) {
            throw new PostboxError('CONFLICT', 'unexpected cat-file --batch header');
          }
          const batchOid = header.slice(0, firstSpace);
          const batchType = header.slice(firstSpace + 1, secondSpace);
          const sizeText = header.slice(secondSpace + 1);
          if (
            batchOid !== entry.oid ||
            batchType !== 'blob' ||
            !/^(?:0|[1-9][0-9]*)$/.test(sizeText)
          ) {
            throw new PostboxError('CONFLICT', 'unexpected cat-file --batch object metadata');
          }
          const blobSize = Number(sizeText);
          if (!Number.isSafeInteger(blobSize) || blobSize < 0) {
            throw new PostboxError('CONFLICT', 'invalid cat-file --batch blob size');
          }
          if (blobSize > VBUNDLE_MAX_FILE_BYTES) {
            throw new PostboxError(
              'BAD_REQUEST',
              'source-only bundle file exceeds per-file size limit',
            );
          }
          totalRawBytes += blobSize;
          if (totalRawBytes > SOURCE_BUNDLE_MAX_RAW_BYTES) {
            throw new PostboxError(
              'BAD_REQUEST',
              'source-only bundle exceeds maximum raw byte limit',
            );
          }
          if (batchOffset + blobSize >= rawBatch.length) {
            throw new PostboxError('CONFLICT', 'truncated cat-file --batch blob payload');
          }
          const blob = rawBatch.subarray(batchOffset, batchOffset + blobSize);
          if (rawBatch[batchOffset + blobSize] !== 0x0a) {
            throw new PostboxError('CONFLICT', 'missing cat-file --batch record terminator');
          }
          batchOffset += blobSize + 1;
          try {
            assertAllowedSourceOnlyContent(blob, entry.filePath);
          } catch (error) {
            throw new PostboxError(
              'BAD_REQUEST',
              error instanceof Error ? error.message : 'forbidden content in source-only bundle',
            );
          }
          parsedFiles.push({
            path: entry.filePath,
            bytes: blob.toString('base64'),
            mode: entry.gitMode === '100755' ? 'executable' : 'file',
          });
        }
        if (batchOffset !== rawBatch.length) {
          throw new PostboxError('CONFLICT', 'unexpected trailing cat-file --batch output');
        }
        return parsedFiles;
      };

      const stdinBuf = Buffer.from(parsedEntries.map((entry) => `${entry.oid}\n`).join(''), 'utf8');
      const rawBatch = await this.runEphemeralGit(cwd, ['cat-file', '--batch'], env, stdinBuf, {
        maxStdoutBytes: SOURCE_BUNDLE_MAX_RAW_BYTES + parsedEntries.length * 128 + 1024,
        onStdoutLimitExceeded: (partialStdout) => {
          try {
            parseBatchOutput(partialStdout);
          } catch (error) {
            if (error instanceof PostboxError && error.code === 'BAD_REQUEST') {
              return error;
            }
          }
          return undefined;
        },
      });
      files = parseBatchOutput(rawBatch);
    }
    try {
      const validated = validateSourceOnlyBundleEntries(files, deletions);
      return {
        sortedFiles: validated.sortedFiles,
        sortedDeletions: validated.sortedDeletions,
      };
    } catch (error) {
      throw new PostboxError(
        'BAD_REQUEST',
        error instanceof Error ? error.message : 'invalid source-only tree bundle',
      );
    }
  }

  private async verifySourceOnlyDeltaAgainstBase(
    repoPath: string,
    repositoryId: string,
    baseSha: string,
    commitSha: string,
    target: VerificationTargetIdentity,
    claimedTreeSha: string,
    claimedSourceDigest: string,
    files: readonly VerificationSourceBundleEntry[],
    deletions: readonly string[],
  ): Promise<{
    sortedFiles: VerificationSourceBundleEntry[];
    sortedDeletions: string[];
    diffEntries: VerifiedDiffEntry[];
    actualPaths: string[];
    diffDigest: string;
  }> {
    if (!isAbsolute(repoPath)) {
      throw new PostboxError('FORBIDDEN', 'authorized absolute repository path is required');
    }
    if (!validSha(baseSha) || !validSha(claimedTreeSha)) {
      throw new PostboxError('BAD_REQUEST', 'invalid Git SHA coordinates');
    }
    const repoGitDir = (await runGit(repoPath, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
    const repoObjectsDir = (
      await runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])
    ).stdout.trim();
    const scratch = await mkdtemp(join(tmpdir(), 'postbox-vbundle-idx-'));
    const tempObjects = join(scratch, 'objects');
    const indexFile = join(scratch, 'index');
    try {
      await mkdir(tempObjects, { mode: 0o700 });
      const env = {
        GIT_DIR: repoGitDir,
        GIT_INDEX_FILE: indexFile,
        GIT_OBJECT_DIRECTORY: tempObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: repoObjectsDir,
      };
      // Start strictly from coordinator-authorized baseSha^{tree}.
      await this.runEphemeralGit(scratch, ['read-tree', `${baseSha}^{tree}`], env);
      const indexUpdates: Buffer[] = [];
      for (const entry of files) {
        const blobOid = (
          await this.runEphemeralGit(
            scratch,
            ['hash-object', '-w', '--stdin'],
            env,
            Buffer.from(entry.bytes, 'base64'),
            { maxStdoutBytes: 1024 },
          )
        )
          .toString('utf8')
          .trim();
        const gitMode = entry.mode === 'executable' ? '100755' : '100644';
        indexUpdates.push(Buffer.from(`${gitMode} ${blobOid}\t${entry.path}\0`, 'utf8'));
      }
      for (const delPath of deletions) {
        indexUpdates.push(Buffer.from(`0 ${'0'.repeat(40)}\t${delPath}\0`, 'utf8'));
      }
      if (indexUpdates.length > 0) {
        await this.runEphemeralGit(
          scratch,
          ['update-index', '-z', '--index-info'],
          env,
          Buffer.concat(indexUpdates),
          { maxStdoutBytes: 1024 },
        );
      }
      const computedTreeSha = (
        await this.runEphemeralGit(scratch, ['write-tree'], env, undefined, {
          maxStdoutBytes: 1024,
        })
      )
        .toString('utf8')
        .trim();
      if (computedTreeSha !== claimedTreeSha) {
        throw new PostboxError(
          'CONFLICT',
          'computed source tree SHA does not match claimed treeSha',
        );
      }
      const rawDiff = await this.runEphemeralGit(
        scratch,
        [
          'diff-tree',
          '-r',
          '--no-commit-id',
          '--no-renames',
          '-z',
          '--raw',
          '--no-ext-diff',
          baseSha,
          computedTreeSha,
          '--',
        ],
        env,
      );
      const manifestFiles: Array<{
        path: string;
        digest: string;
        mode: 'file' | 'executable' | 'deleted';
      }> = [];
      const diffDeletions: string[] = [];
      let offset = 0;
      while (offset < rawDiff.length) {
        const metaEnd = rawDiff.indexOf(0, offset);
        if (metaEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree record');
        const meta = rawDiff.subarray(offset, metaEnd).toString('utf8');
        const pathEnd = rawDiff.indexOf(0, metaEnd + 1);
        if (pathEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree path');
        let filePath: string;
        try {
          filePath = decodeStrictGitPath(rawDiff.subarray(metaEnd + 1, pathEnd), 'diff-tree path');
        } catch (error) {
          throw new PostboxError(
            'BAD_REQUEST',
            error instanceof Error ? error.message : 'invalid UTF-8 path in Git diff-tree',
          );
        }
        offset = pathEnd + 1;
        const match = VBUNDLE_DIFF_META.exec(meta);
        if (!match) throw new PostboxError('CONFLICT', 'unexpected diff-tree format');
        const [, , newMode, , newOid, status] = match;
        if (status === 'D') {
          diffDeletions.push(filePath);
          manifestFiles.push({
            path: filePath,
            digest: createHash('sha256').update('').digest('hex'),
            mode: 'deleted',
          });
          continue;
        }
        if (newMode !== '100644' && newMode !== '100755') {
          throw new PostboxError(
            'BAD_REQUEST',
            'source-only bundle cannot introduce symlink, submodule, or special mode',
          );
        }
        const blob = await this.runEphemeralGit(
          scratch,
          ['cat-file', 'blob', newOid!],
          env,
          undefined,
          {
            maxStdoutBytes: VBUNDLE_MAX_FILE_BYTES,
          },
        );
        manifestFiles.push({
          path: filePath,
          digest: createHash('sha256').update(blob).digest('hex'),
          mode: newMode === '100755' ? 'executable' : 'file',
        });
      }
      manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const computedSourceDigest = createHash('sha256')
        .update(
          canonicalCrewPayload({
            repositoryId,
            baseRevision: baseSha,
            files: manifestFiles,
          }),
        )
        .digest('hex');
      if (computedSourceDigest !== claimedSourceDigest) {
        throw new PostboxError(
          'CONFLICT',
          'computed sourceDigest does not match claimed sourceDigest',
        );
      }
      const renameDiffRaw = await this.runEphemeralGit(
        scratch,
        ['diff-tree', '-r', '-M', '-z', '--raw', '--no-ext-diff', baseSha, computedTreeSha, '--'],
        env,
      );
      let parsedDiff: ReturnType<typeof parseDiffTreeRawZ>;
      try {
        parsedDiff = parseDiffTreeRawZ(renameDiffRaw);
      } catch (error) {
        throw new PostboxError(
          'BAD_REQUEST',
          error instanceof Error ? error.message : 'invalid source-only diff-tree',
        );
      }
      const diffDigest = computeVerifiedDiffDigest({
        target,
        baseSha,
        commitSha,
        treeSha: computedTreeSha,
        sourceDigest: computedSourceDigest,
        entries: parsedDiff.entries,
        actualPaths: parsedDiff.actualPaths,
      });
      // Materialize the complete approved source-only tree from computedTreeSha (not delta only).
      const fullTree = await this.materializeFullTreeFromGitTree(scratch, computedTreeSha, env, [
        ...new Set([...deletions, ...diffDeletions]),
      ]);
      return {
        ...fullTree,
        diffEntries: parsedDiff.entries,
        actualPaths: parsedDiff.actualPaths,
        diffDigest,
      };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  private async readVerifiedCoordinatorCommitBundle(
    repoPath: string,
    repositoryId: string,
    baseSha: string,
    commitSha: string,
    expectedTreeSha: string,
    expectedSourceDigest?: string,
  ): Promise<{
    baseSha: string;
    commitSha: string;
    treeSha: string;
    sourceDigest: string;
    sortedFiles: VerificationSourceBundleEntry[];
    sortedDeletions: string[];
  }> {
    if (!isAbsolute(repoPath)) {
      throw new PostboxError('FORBIDDEN', 'authorized absolute repository path is required');
    }
    if (!validSha(baseSha) || !validSha(commitSha) || !validSha(expectedTreeSha)) {
      throw new PostboxError('BAD_REQUEST', 'invalid Git SHA coordinates');
    }
    if (baseSha !== commitSha && !(await gitIsAncestor(repoPath, baseSha, commitSha))) {
      throw new PostboxError('CONFLICT', 'commit does not advance authorized base');
    }
    const treeSha = (
      await this.runEphemeralGit(
        repoPath,
        ['rev-parse', '--verify', `${commitSha}^{tree}`],
        {},
        undefined,
        {
          maxStdoutBytes: 1024,
        },
      )
    )
      .toString('utf8')
      .trim();
    if (treeSha !== expectedTreeSha) {
      throw new PostboxError('CONFLICT', 'coordinator tree SHA does not match target treeSha');
    }
    const rawDiff = await this.runEphemeralGit(
      repoPath,
      [
        'diff-tree',
        '-r',
        '--no-commit-id',
        '--no-renames',
        '-z',
        '--raw',
        '--no-ext-diff',
        baseSha,
        commitSha,
        '--',
      ],
      {},
    );
    const deletions: string[] = [];
    const manifestFiles: Array<{
      path: string;
      digest: string;
      mode: 'file' | 'executable' | 'deleted';
    }> = [];
    let offset = 0;
    while (offset < rawDiff.length) {
      const metaEnd = rawDiff.indexOf(0, offset);
      if (metaEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree record');
      const meta = rawDiff.subarray(offset, metaEnd).toString('utf8');
      const pathEnd = rawDiff.indexOf(0, metaEnd + 1);
      if (pathEnd === -1) throw new PostboxError('CONFLICT', 'malformed diff-tree path');
      let filePath: string;
      try {
        filePath = decodeStrictGitPath(rawDiff.subarray(metaEnd + 1, pathEnd), 'diff-tree path');
      } catch (error) {
        throw new PostboxError(
          'BAD_REQUEST',
          error instanceof Error ? error.message : 'invalid UTF-8 path in Git diff-tree',
        );
      }
      offset = pathEnd + 1;
      const match = VBUNDLE_DIFF_META.exec(meta);
      if (!match) throw new PostboxError('CONFLICT', 'unexpected diff-tree format');
      const [, , newMode, , newOid, status] = match;
      try {
        validateSourceOnlyBundlePath(filePath);
      } catch (error) {
        throw new PostboxError(
          'BAD_REQUEST',
          error instanceof Error ? error.message : 'forbidden source-only path',
        );
      }
      if (status === 'D') {
        deletions.push(filePath);
        manifestFiles.push({
          path: filePath,
          digest: createHash('sha256').update('').digest('hex'),
          mode: 'deleted',
        });
        continue;
      }
      if (newMode !== '100644' && newMode !== '100755') {
        throw new PostboxError(
          'BAD_REQUEST',
          'source-only bundle cannot introduce symlink, submodule, or special mode',
        );
      }
      const blob = await this.runEphemeralGit(
        repoPath,
        ['cat-file', 'blob', newOid!],
        {},
        undefined,
        {
          maxStdoutBytes: VBUNDLE_MAX_FILE_BYTES,
        },
      );
      manifestFiles.push({
        path: filePath,
        digest: createHash('sha256').update(blob).digest('hex'),
        mode: newMode === '100755' ? 'executable' : 'file',
      });
    }
    manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const sourceDigest = createHash('sha256')
      .update(
        canonicalCrewPayload({
          repositoryId,
          baseRevision: baseSha,
          files: manifestFiles,
        }),
      )
      .digest('hex');
    if (expectedSourceDigest !== undefined && sourceDigest !== expectedSourceDigest) {
      throw new PostboxError(
        'CONFLICT',
        'coordinator sourceDigest does not match target sourceDigest',
      );
    }
    const { sortedFiles, sortedDeletions } = await this.materializeFullTreeFromGitTree(
      repoPath,
      treeSha,
      {},
      deletions,
    );
    return {
      baseSha,
      commitSha,
      treeSha,
      sourceDigest,
      sortedFiles,
      sortedDeletions,
    };
  }

  private async persistVerificationBundle(params: {
    scopeId: string;
    runId: string;
    stage: 'work' | 'review' | 'qa';
    target: VerificationTargetIdentity;
    transferKey: string;
    baseSha: string;
    commitSha: string;
    treeSha: string;
    sourceDigest: string;
    sortedFiles: VerificationSourceBundleEntry[];
    sortedDeletions: string[];
    diffEntries?: readonly VerifiedDiffEntry[];
    actualPaths?: readonly string[];
    diffDigest?: string;
    authorizeBeforeCommit: () => void;
    onDeferredRecord?: (record: SharedVerificationBundleRecord, rollbackFile: () => void) => void;
  }): Promise<VerificationBundleUploadOutput> {
    const bundleDigest = computeSourceBundleDigest({
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
      files: params.sortedFiles,
      deletions: params.sortedDeletions,
    });
    const sourceTreeManifestDigest = computeSourceTreeManifestDigest(
      params.sortedFiles,
      params.sortedDeletions,
    );
    const createdAt = this.clock.now().toISOString();
    const coordinatorSourceAttestationDigest = computeCoordinatorSourceAttestationDigest({
      transferKey: params.transferKey,
      bundleDigest,
      sourceTreeManifestDigest,
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
    });
    const storedPayload = JSON.stringify({
      transferKey: params.transferKey,
      bundleDigest,
      sourceTreeManifestDigest,
      coordinatorSourceAttestationDigest,
      stage: params.stage,
      target: params.target,
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
      files: params.sortedFiles,
      deletions: params.sortedDeletions,
      createdAt,
    });
    if (Buffer.byteLength(storedPayload) > VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES) {
      throw new PostboxError('BAD_REQUEST', 'verification bundle exceeds envelope size limit');
    }
    const directory = await this.verificationBundleDir();
    const dest = join(directory, `${params.transferKey}.json`);
    const staging = join(directory, `.vbundle-${randomBytes(16).toString('hex')}`);
    try {
      const handle = await open(staging, 'wx', 0o600);
      try {
        await handle.writeFile(storedPayload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      let weLinked = false;
      this.options.store.transaction(() => {
        params.authorizeBeforeCommit();
        const metadata = this.options.store.getSharedRun(this.tenantId, params.runId);
        if (!metadata?.coordination) throw staleAssignment();
        if (metadata.reconciliation?.blocked) {
          throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
        }
        const run = this.options.store.getCrewRun(this.tenantId, params.runId);
        if (!run || TERMINAL_RUN_STATES.has(run.state)) throw staleAssignment();

        try {
          linkSync(staging, dest);
          weLinked = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const existingText = readPrivateFileBoundedSync(
            dest,
            VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES,
          );
          const existing = JSON.parse(existingText) as {
            bundleDigest?: unknown;
            sourceTreeManifestDigest?: unknown;
            coordinatorSourceAttestationDigest?: unknown;
            stage?: unknown;
            target?: unknown;
          };
          if (
            existing.bundleDigest !== bundleDigest ||
            existing.sourceTreeManifestDigest !== sourceTreeManifestDigest ||
            existing.coordinatorSourceAttestationDigest !== coordinatorSourceAttestationDigest ||
            existing.stage !== params.stage ||
            !existing.target ||
            !sameTargetIdentity(existing.target as VerificationTargetIdentity, params.target)
          ) {
            throw new PostboxError(
              'CONFLICT',
              'transferKey already stores a different verification bundle',
            );
          }
        }
        try {
          const bundles = metadata.coordination.verificationBundles ?? [];
          const prior = bundles.find((entry) => entry.transferKey === params.transferKey);
          if (prior) {
            if (
              prior.bundleDigest !== bundleDigest ||
              prior.scopeId !== params.scopeId ||
              prior.runId !== params.runId ||
              prior.stage !== params.stage ||
              !sameTargetIdentity(prior.target, params.target) ||
              (params.diffDigest !== undefined &&
                prior.diffDigest !== undefined &&
                prior.diffDigest !== params.diffDigest) ||
              (params.actualPaths !== undefined &&
                prior.actualPaths !== undefined &&
                JSON.stringify(prior.actualPaths) !== JSON.stringify(params.actualPaths))
            ) {
              throw new PostboxError(
                'CONFLICT',
                'coordinator bundle record conflicts with uploaded digest',
              );
            }
            return;
          }
          const record: SharedVerificationBundleRecord = {
            transferKey: params.transferKey,
            bundleDigest,
            scopeId: params.scopeId,
            runId: params.runId,
            stage: params.stage,
            target: params.target,
            ...(params.diffEntries !== undefined ? { diffEntries: [...params.diffEntries] } : {}),
            ...(params.actualPaths !== undefined ? { actualPaths: [...params.actualPaths] } : {}),
            ...(params.diffDigest !== undefined ? { diffDigest: params.diffDigest } : {}),
            createdAt,
          };
          if (params.onDeferredRecord) {
            const rollbackFile = () => {
              if (!weLinked) return;
              try {
                unlinkSync(dest);
              } catch (unlinkErr) {
                const code = (unlinkErr as NodeJS.ErrnoException)?.code;
                logger.warn(
                  {
                    event: 'verification_bundle_rollback_unlink_failed',
                    transferKey: params.transferKey,
                    code: typeof code === 'string' ? code : 'unknown',
                  },
                  'failed to unlink staged verification bundle during deferred rollback',
                );
              }
            };
            params.onDeferredRecord(record, rollbackFile);
          } else {
            (metadata.coordination.verificationBundles ??= []).push(record);
            this.options.store.putSharedRun(metadata);
          }
        } catch (txErr) {
          if (weLinked) {
            try {
              unlinkSync(dest);
            } catch (unlinkErr) {
              const code = (unlinkErr as NodeJS.ErrnoException)?.code;
              logger.warn(
                {
                  event: 'verification_bundle_rollback_unlink_failed',
                  transferKey: params.transferKey,
                  code: typeof code === 'string' ? code : 'unknown',
                },
                'failed to unlink staged verification bundle during transaction rollback',
              );
            }
          }
          throw txErr;
        }
      });
    } finally {
      await rm(staging, { force: true });
    }
    return {
      transferKey: params.transferKey,
      bundleDigest,
      sourceTreeManifestDigest,
      coordinatorSourceAttestationDigest,
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
      createdAt,
    };
  }

  async uploadVerificationBundle(
    bearer: string | undefined,
    raw: unknown,
  ): Promise<VerificationBundleUploadOutput> {
    const input = parsePoolInviteInput(
      poolInviteContract.verificationBundleUpload.inputSchema,
      raw,
    );
    const envelopeBytes = Buffer.byteLength(JSON.stringify(input));
    if (envelopeBytes > VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES) {
      throw new PostboxError('BAD_REQUEST', 'verification bundle exceeds envelope size limit');
    }
    let validated: ReturnType<typeof validateSourceOnlyBundleEntries>;
    try {
      validated = validateSourceOnlyBundleEntries(input.files, input.deletions);
    } catch (error) {
      throw new PostboxError(
        'BAD_REQUEST',
        error instanceof Error ? error.message : 'invalid source-only bundle',
      );
    }

    const authorize = () =>
      this.options.store.transaction(() => {
        const credential = this.credential(bearer);
        const now = this.clock.now().getTime();
        const { assignment, scope } = this.currentAssignment(credential, input, now);
        const grant = credential.poolId
          ? this.options.store.getSharedGrant(this.tenantId, scope.scopeId, credential.poolId)
          : undefined;
        if (assignment.kind !== 'work') throw staleAssignment();
        const metadata = this.options.store.getSharedRun(this.tenantId, input.runId);
        if (!metadata?.coordination) throw staleAssignment();
        if (metadata.reconciliation?.blocked) {
          throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
        }
        const run = this.options.store.getCrewRun(this.tenantId, input.runId);
        if (!run || TERMINAL_RUN_STATES.has(run.state)) throw staleAssignment();
        if (
          !credential.verificationGrant?.enabled ||
          !credential.verificationGrant.allowBundleUpload ||
          !credential.verificationGrant.stages.includes('work') ||
          !grant?.verificationGrant?.enabled ||
          !grant.verificationGrant.allowBundleUpload ||
          !grant.verificationGrant.stages.includes('work')
        ) {
          throw new PostboxError('FORBIDDEN', 'positive verification bundle upload grant required');
        }
        const pin = this.getRunPin(input.runId);
        if (!pin) {
          throw new PostboxError(
            'CONFLICT',
            'verification bundle baseSha does not match coordinator-pinned run base',
          );
        }
        const taskAttemptGit = this.options.store.getTaskAttemptGit(
          this.tenantId,
          input.runId,
          input.taskId,
          input.attempt,
        );
        const previousAttemptGit = selectReworkBase(
          this.options.store,
          this.tenantId,
          input.runId,
          input.taskId,
          input.attempt,
        )?.git;
        if (taskAttemptGit && taskAttemptGit.baseSha !== input.baseSha) {
          throw new PostboxError(
            'CONFLICT',
            'verification bundle baseSha does not match pinned task attempt base',
          );
        }
        if (taskAttemptGit?.reviewedSha && taskAttemptGit.reviewedSha !== input.commitSha) {
          throw new PostboxError(
            'CONFLICT',
            'verification bundle commitSha does not match pinned task attempt commit',
          );
        }
        const target: VerificationTargetIdentity = {
          kind: 'candidate',
          scopeId: input.scopeId,
          runId: input.runId,
          taskId: input.taskId,
          workAttempt: input.attempt,
          originalProducerMemberId: assignment.memberId ?? assignment.userId,
          originalProducerUserId: assignment.userId,
          baseSha: input.baseSha,
          commitSha: input.commitSha,
          treeSha: input.treeSha,
          sourceDigest: input.sourceDigest,
        };
        const preUploadSnapshot = this.resolveVerificationStageSnapshot({
          scopeId: input.scopeId,
          runId: input.runId,
          stage: 'work',
          target,
          workAssignmentId: assignment.assignmentId,
        });
        return {
          credential,
          assignment,
          scope,
          pin,
          taskAttemptGit,
          previousAttemptGit,
          target,
          preUploadSnapshot,
        };
      });

    const initial = authorize();
    const { scope, pin, taskAttemptGit, previousAttemptGit, target, preUploadSnapshot } = initial;
    const repoPath = preUploadSnapshot.repoPath;
    const baseAuthorized = await this.isAuthorizedVerificationBase(
      repoPath,
      pin,
      input.baseSha,
      taskAttemptGit?.baseSha,
      previousAttemptGit?.reviewedSha ?? undefined,
    );
    if (!baseAuthorized) {
      throw new PostboxError(
        'CONFLICT',
        'verification bundle baseSha does not match coordinator-pinned run base or authorized ancestry',
      );
    }

    const fullTree = await this.verifySourceOnlyDeltaAgainstBase(
      repoPath,
      scope.repositoryId,
      input.baseSha,
      input.commitSha,
      target,
      input.treeSha,
      input.sourceDigest,
      validated.sortedFiles,
      validated.sortedDeletions,
    );

    const transferKey = createHmac('sha256', this.options.shared.replayKey)
      .update(
        `postbox/verification-bundle/v1\0${input.scopeId}\0${input.runId}\0${input.taskId}\0${input.attempt}\0${input.commitSha}\0${input.treeSha}\0${input.sourceDigest}`,
      )
      .digest('base64url');

    return this.persistVerificationBundle({
      scopeId: input.scopeId,
      runId: input.runId,
      stage: 'work',
      target,
      transferKey,
      baseSha: input.baseSha,
      commitSha: input.commitSha,
      treeSha: input.treeSha,
      sourceDigest: input.sourceDigest,
      sortedFiles: fullTree.sortedFiles,
      sortedDeletions: fullTree.sortedDeletions,
      diffEntries: fullTree.diffEntries,
      actualPaths: fullTree.actualPaths,
      diffDigest: fullTree.diffDigest,
      authorizeBeforeCommit: () => {
        const reauth = authorize();
        if (reauth.preUploadSnapshot.snapshot !== preUploadSnapshot.snapshot) {
          throw new PostboxError(
            'CONFLICT',
            'work verification stage authority drifted during bundle upload',
          );
        }
      },
    });
  }

  /**
   * Coordinator-only materialization of verified `review` or `qa` full-tree
   * source-only bundles directly from authorized coordinator Git. Callers are
   * never granted upload authority for `review` or `qa`.
   */
  async materializeVerificationBundleFromCoordinatorGit(params: {
    scopeId: string;
    runId: string;
    stage: 'review' | 'qa';
    target: VerificationTargetIdentity;
    transferKey?: string;
    baseSha?: string;
    allowLegacyVerificationRecheck?: {
      expectedTaskAttempt: number;
      priorProducerAssignmentId: string;
      policyDigest: string;
      recheckId?: string;
      recheckState?: SharedLegacyVerificationRecheckRecord['state'];
      sourceAttempt?: number;
      requiredChecksDigest?: string;
      transferKey?: string;
      jobId?: string;
    };
    onDeferredRecord?: (record: SharedVerificationBundleRecord, rollbackFile: () => void) => void;
  }): Promise<VerificationBundleUploadOutput> {
    const checkState = () =>
      this.options.store.transaction(() =>
        this.resolveVerificationStageSnapshot({
          scopeId: params.scopeId,
          runId: params.runId,
          stage: params.stage,
          target: params.target,
          ...(params.allowLegacyVerificationRecheck
            ? { allowLegacyVerificationRecheck: params.allowLegacyVerificationRecheck }
            : {}),
        }),
      );

    const initialAuth = checkState();
    const { scope, pin, repoPath } = initialAuth;

    let baseSha: string;
    let commitSha: string;
    let expectedTreeSha: string;
    let expectedSourceDigest: string | undefined;
    let transferKey: string;

    if (params.stage === 'review') {
      if (
        params.target.kind !== 'candidate' ||
        params.target.scopeId !== params.scopeId ||
        params.target.runId !== params.runId
      ) {
        throw new PostboxError('BAD_REQUEST', 'review bundle requires matching candidate target');
      }
      const taskAttemptGit = this.options.store.getTaskAttemptGit(
        this.tenantId,
        params.runId,
        params.target.taskId,
        params.target.workAttempt,
      );
      const previousAttemptGit = selectReworkBase(
        this.options.store,
        this.tenantId,
        params.runId,
        params.target.taskId,
        params.target.workAttempt,
      )?.git;
      if (taskAttemptGit) {
        if (taskAttemptGit.baseSha !== params.target.baseSha) {
          throw new PostboxError('CONFLICT', 'review target baseSha disagrees with taskAttemptGit');
        }
        if (taskAttemptGit.reviewedSha && taskAttemptGit.reviewedSha !== params.target.commitSha) {
          throw new PostboxError(
            'CONFLICT',
            'review target commitSha disagrees with taskAttemptGit',
          );
        }
      }
      const baseOk = await this.isAuthorizedVerificationBase(
        repoPath,
        pin,
        params.target.baseSha,
        taskAttemptGit?.baseSha,
        previousAttemptGit?.reviewedSha ?? undefined,
      );
      if (!baseOk) {
        throw new PostboxError('CONFLICT', 'review target baseSha is not authorized');
      }
      baseSha = params.target.baseSha;
      commitSha = params.target.commitSha;
      expectedTreeSha = params.target.treeSha;
      expectedSourceDigest = params.target.sourceDigest;
      transferKey =
        params.transferKey ??
        createHmac('sha256', this.options.shared.replayKey)
          .update(
            `postbox/verification-bundle/v1\0review\0${params.scopeId}\0${params.runId}\0${params.target.taskId}\0${params.target.workAttempt}\0${commitSha}\0${expectedTreeSha}\0${expectedSourceDigest}`,
          )
          .digest('base64url');
    } else {
      if (
        params.target.kind !== 'integrated_qa' ||
        params.target.scopeId !== params.scopeId ||
        params.target.runId !== params.runId
      ) {
        throw new PostboxError('BAD_REQUEST', 'qa bundle requires matching integrated_qa target');
      }
      baseSha = params.baseSha ?? pin.baseSha;
      const baseOk = await this.isAuthorizedVerificationBase(repoPath, pin, baseSha);
      if (!baseOk) {
        throw new PostboxError('CONFLICT', 'qa bundle baseSha is not authorized');
      }
      if (
        pin.integrationSha &&
        params.target.integratedCommitSha !== pin.integrationSha &&
        !(await gitIsAncestor(repoPath, params.target.integratedCommitSha, pin.integrationSha))
      ) {
        throw new PostboxError(
          'CONFLICT',
          'qa target integratedCommitSha is not on coordinator integration ancestry',
        );
      }
      commitSha = params.target.integratedCommitSha;
      expectedTreeSha = params.target.integratedTreeSha;
      transferKey =
        params.transferKey ??
        createHmac('sha256', this.options.shared.replayKey)
          .update(
            `postbox/verification-bundle/v1\0qa\0${params.scopeId}\0${params.runId}\0${params.target.qaAttempt}\0${commitSha}\0${expectedTreeSha}`,
          )
          .digest('base64url');
    }

    const materialized = await this.readVerifiedCoordinatorCommitBundle(
      repoPath,
      scope.repositoryId,
      baseSha,
      commitSha,
      expectedTreeSha,
      expectedSourceDigest,
    );

    return this.persistVerificationBundle({
      scopeId: params.scopeId,
      runId: params.runId,
      stage: params.stage,
      target: params.target,
      transferKey,
      baseSha: materialized.baseSha,
      commitSha: materialized.commitSha,
      treeSha: materialized.treeSha,
      sourceDigest: materialized.sourceDigest,
      sortedFiles: materialized.sortedFiles,
      sortedDeletions: materialized.sortedDeletions,
      authorizeBeforeCommit: () => {
        const currentAuth = checkState();
        if (currentAuth.snapshot !== initialAuth.snapshot) {
          throw new PostboxError(
            'CONFLICT',
            'verification stage authority drifted during coordinator bundle materialization',
          );
        }
      },
      ...(params.onDeferredRecord ? { onDeferredRecord: params.onDeferredRecord } : {}),
    });
  }

  async readVerificationBundle(
    bearer: string | undefined,
    raw: unknown,
  ): Promise<VerificationBundleReadOutput> {
    const input = parsePoolInviteInput(poolInviteContract.verificationBundleRead.inputSchema, raw);
    const authorizeRead = (allowMissingForCoordinatorStage: boolean) =>
      this.options.store.transaction(() => {
        const credential = this.credential(bearer);
        const now = this.clock.now().getTime();
        const { scope, session, grant } = this.contributorSession(
          credential,
          {
            scopeId: input.scopeId,
            sessionId: input.sessionId,
            generation: input.sessionGeneration,
          },
          now,
        );
        if (
          !session.protocolCapabilities?.includes('verification-jobs-v1') ||
          !credential.verificationGrant?.enabled ||
          !credential.verificationGrant.allowBundleRead ||
          !grant.verificationGrant?.enabled ||
          !grant.verificationGrant.allowBundleRead
        ) {
          throw new PostboxError(
            'FORBIDDEN',
            'upgraded session and positive verification bundle read grant required',
          );
        }
        const metadata = this.options.store.getSharedRun(this.tenantId, input.runId);
        if (!metadata?.coordination) throw staleAssignment();
        if (metadata.reconciliation?.blocked) {
          throw new PostboxError('FORBIDDEN', 'repository execution is quarantined');
        }
        const run = this.options.store.getCrewRun(this.tenantId, input.runId);
        if (!run || TERMINAL_RUN_STATES.has(run.state)) {
          throw staleAssignment();
        }
        const job = metadata.coordination.verificationJobs?.find(
          (entry) => entry.jobId === input.jobId && entry.scopeId === scope.scopeId,
        );
        if (
          !job ||
          job.state !== 'leased' ||
          job.latestGeneration !== input.generation ||
          job.transferKey !== input.transferKey
        ) {
          throw staleAssignment();
        }
        if (
          !credential.verificationGrant.stages.includes(job.stage) ||
          !credential.verificationGrant.checkIds.includes(job.checkId) ||
          !credential.verificationGrant.profileDigests.includes(job.profileDigest) ||
          !grant.verificationGrant.stages.includes(job.stage) ||
          !grant.verificationGrant.checkIds.includes(job.checkId) ||
          !grant.verificationGrant.profileDigests.includes(job.profileDigest)
        ) {
          throw new PostboxError(
            'FORBIDDEN',
            'verification bundle read grant does not cover check job',
          );
        }
        const gen = job.generations.find((entry) => entry.generation === input.generation);
        const tokenHash = createHash('sha256').update(input.token).digest('hex');
        if (
          !gen ||
          gen.state !== 'active' ||
          gen.leaseId !== input.leaseId ||
          gen.sessionId !== input.sessionId ||
          gen.sessionGeneration !== input.sessionGeneration ||
          gen.processInstanceId !== input.processInstanceId ||
          gen.credentialId !== credential.id ||
          gen.userId !== credential.userId ||
          gen.poolId !== session.poolId ||
          gen.hostId !== session.hostId ||
          gen.agentId !== session.agentId ||
          !(Date.parse(gen.leaseExpiresAt) > now) ||
          !(Date.parse(gen.noProgressDeadlineAt) > now) ||
          !(Date.parse(gen.continuousDeadlineAt) > now) ||
          !timingSafeEqual(Buffer.from(tokenHash, 'hex'), Buffer.from(gen.tokenHash, 'hex'))
        ) {
          throw staleAssignment();
        }
        const record = metadata.coordination.verificationBundles?.find(
          (entry) =>
            entry.transferKey === input.transferKey &&
            entry.scopeId === scope.scopeId &&
            entry.runId === input.runId &&
            entry.stage === job.stage &&
            sameTargetIdentity(entry.target, job.target),
        );
        const jobPin = {
          checkId: job.checkId,
          profileVersion: job.profileVersion,
          profileDigest: job.profileDigest,
          policyDigest: job.policyDigest,
          inputsDigest: job.inputsDigest,
          requiredChecksDigest: job.requiredChecksDigest,
        };
        const persistedRecheck =
          job.stage === 'review' &&
          job.target.kind === 'candidate' &&
          metadata.effectiveVerificationPolicy?.policyDigest
            ? (() => {
                const candidateTask = this.options.store.getTask(this.tenantId, job.target.taskId);
                return candidateTask
                  ? boundActiveRecheckForCandidate({
                      metadata,
                      task: candidateTask,
                      target: job.target,
                      policyDigest: metadata.effectiveVerificationPolicy.policyDigest,
                      job: {
                        jobId: job.jobId,
                        policyDigest: job.policyDigest,
                        requiredChecksDigest: job.requiredChecksDigest,
                        ...(job.transferKey !== undefined ? { transferKey: job.transferKey } : {}),
                      },
                    })
                  : undefined;
              })()
            : undefined;
        const allowLegacyVerificationRecheck = persistedRecheck
          ? {
              expectedTaskAttempt: persistedRecheck.currentTaskAttempt,
              priorProducerAssignmentId: persistedRecheck.priorProducerAssignmentId,
              policyDigest: persistedRecheck.policyDigest,
              recheckId: persistedRecheck.recheckId,
              recheckState: persistedRecheck.state,
              sourceAttempt: persistedRecheck.sourceAttempt,
              requiredChecksDigest: persistedRecheck.requiredChecksDigest,
              transferKey: persistedRecheck.transferKey,
              jobId: job.jobId,
            }
          : undefined;
        if (!record) {
          if (
            allowMissingForCoordinatorStage &&
            (job.stage === 'review' || job.stage === 'qa') &&
            job.transferKey
          ) {
            const stageAuth = this.resolveVerificationStageSnapshot({
              scopeId: scope.scopeId,
              runId: input.runId,
              stage: job.stage,
              target: job.target,
              requireActiveWorkAssignment: false,
              ...(allowLegacyVerificationRecheck ? { allowLegacyVerificationRecheck } : {}),
              job: jobPin,
            });
            return {
              needsMaterialize: true as const,
              jobStage: job.stage,
              jobTarget: job.target,
              jobPin,
              stageAuth,
              transferKey: job.transferKey,
              scopeId: scope.scopeId,
              runId: input.runId,
              ...(allowLegacyVerificationRecheck ? { allowLegacyVerificationRecheck } : {}),
            };
          }
          throw new PostboxError('NOT_FOUND', 'coordinator-verified verification bundle not found');
        }
        const stageAuth = this.resolveVerificationStageSnapshot({
          scopeId: scope.scopeId,
          runId: input.runId,
          stage: job.stage,
          target: job.target,
          requireActiveWorkAssignment: job.stage === 'work',
          allowWaitingVerificationWorkAssignment: job.stage === 'work',
          waitingJobId: job.jobId,
          waitingTransferKey: job.transferKey,
          ...(allowLegacyVerificationRecheck ? { allowLegacyVerificationRecheck } : {}),
          job: jobPin,
        });
        const readSnapshot = canonicalCrewPayload({
          stageSnapshot: stageAuth.snapshot,
          jobId: job.jobId,
          generation: job.latestGeneration,
          eligibilityGeneration: job.eligibilityGeneration,
          transferKey: job.transferKey,
          leaseId: gen.leaseId,
          sessionId: gen.sessionId,
          sessionGeneration: gen.sessionGeneration,
          processInstanceId: gen.processInstanceId,
          tokenHash: gen.tokenHash,
          bundleDigest: record.bundleDigest,
        });
        return {
          needsMaterialize: false as const,
          bundleRecord: record,
          jobStage: job.stage,
          jobTarget: job.target,
          jobPin,
          stageAuth,
          readSnapshot,
        };
      });

    const assertCandidateBaseAuthorized = async (
      stageAuth: ReturnType<PoolInvitesService['resolveVerificationStageSnapshot']>,
      baseSha: string,
    ): Promise<void> => {
      const baseAuthorized = await this.isAuthorizedVerificationBase(
        stageAuth.repoPath,
        stageAuth.pin,
        baseSha,
        stageAuth.taskAttemptGit?.baseSha ??
          (stageAuth.waitingCandidate &&
          (stageAuth.waitingCandidate.resumeState === 'waiting_checks' ||
            stageAuth.waitingCandidate.resumeState === 'checks_passed' ||
            stageAuth.waitingCandidate.resumeState === 'checks_failed')
            ? stageAuth.waitingCandidate.baseSha
            : undefined),
        stageAuth.previousAttemptGit?.reviewedSha ?? undefined,
      );
      if (!baseAuthorized) {
        throw new PostboxError(
          'CONFLICT',
          'verification bundle baseSha does not match coordinator-pinned run base or authorized ancestry',
        );
      }
    };

    let auth = authorizeRead(true);
    const neededMaterialize = auth.needsMaterialize;
    if (auth.jobTarget.kind === 'candidate') {
      await assertCandidateBaseAuthorized(auth.stageAuth, auth.jobTarget.baseSha);
    }
    if (auth.needsMaterialize) {
      const preBaseSha =
        auth.jobTarget.kind === 'candidate' ? auth.jobTarget.baseSha : auth.stageAuth.pin.baseSha;
      const preCommitSha =
        auth.jobTarget.kind === 'candidate'
          ? auth.jobTarget.commitSha
          : auth.jobTarget.integratedCommitSha;
      let preActualPaths = await this.resolveActualDiffPathsFromRepo(
        auth.stageAuth.repoPath,
        preBaseSha,
        preCommitSha,
      );
      if (auth.jobStage === 'review' && preBaseSha !== auth.stageAuth.pin.baseSha) {
        const runPaths = await this.resolveActualDiffPathsFromRepo(
          auth.stageAuth.repoPath,
          auth.stageAuth.pin.baseSha,
          preCommitSha,
        );
        preActualPaths = [...new Set([...preActualPaths, ...runPaths])].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
      }
      this.assertJobRequiredChecksMatch({
        stage: auth.jobStage,
        policy: auth.stageAuth.policy,
        pinnedChecks: auth.stageAuth.pinnedChecks,
        issueLabels: auth.stageAuth.issueLabels,
        qaStage: auth.stageAuth.qaStage,
        deliveryEnabled: auth.stageAuth.deliveryEnabled,
        actualPaths: preActualPaths,
        job: auth.jobPin,
      });
      await this.materializeVerificationBundleFromCoordinatorGit({
        scopeId: auth.scopeId,
        runId: auth.runId,
        stage: auth.jobStage,
        target: auth.jobTarget,
        transferKey: auth.transferKey,
        ...(auth.allowLegacyVerificationRecheck
          ? { allowLegacyVerificationRecheck: auth.allowLegacyVerificationRecheck }
          : {}),
      });
      auth = authorizeRead(false);
    }
    if (auth.needsMaterialize) {
      throw new PostboxError('NOT_FOUND', 'coordinator-verified verification bundle not found');
    }
    const { bundleRecord, jobStage, jobTarget, jobPin, stageAuth } = auth;
    if (neededMaterialize && jobTarget.kind === 'candidate') {
      await assertCandidateBaseAuthorized(stageAuth, jobTarget.baseSha);
    }

    const directory = await this.verificationBundleDir();
    const path = join(directory, `${bundleRecord.transferKey}.json`);
    let rawText: string;
    try {
      rawText = await readPrivateFileBounded(path, VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new PostboxError('NOT_FOUND', 'verification bundle missing');
      }
      throw error;
    }
    if (Buffer.byteLength(rawText) > VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES) {
      throw new PostboxError('CONFLICT', 'stored verification bundle exceeds size limit');
    }
    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(rawText);
    } catch {
      throw new PostboxError('CONFLICT', 'stored verification bundle is not valid JSON');
    }
    if (!Value.Check(poolInviteContract.verificationBundleRead.outputSchema, parsedUnknown)) {
      throw new PostboxError('CONFLICT', 'stored verification bundle failed schema validation');
    }
    const parsed = parsedUnknown;
    try {
      validateSourceOnlyBundleEntries(parsed.files, parsed.deletions);
    } catch {
      throw new PostboxError(
        'CONFLICT',
        'stored verification bundle failed source-only validation',
      );
    }
    if (
      parsed.transferKey !== bundleRecord.transferKey ||
      parsed.stage !== jobStage ||
      !sameTargetIdentity(parsed.target, jobTarget)
    ) {
      throw new PostboxError(
        'CONFLICT',
        'stored verification bundle identity does not match authorized job',
      );
    }
    if (jobTarget.kind === 'candidate') {
      if (
        parsed.baseSha !== jobTarget.baseSha ||
        parsed.commitSha !== jobTarget.commitSha ||
        parsed.treeSha !== jobTarget.treeSha ||
        parsed.sourceDigest !== jobTarget.sourceDigest
      ) {
        throw new PostboxError(
          'CONFLICT',
          'stored verification bundle Git coordinates do not match candidate target',
        );
      }
    } else if (
      parsed.commitSha !== jobTarget.integratedCommitSha ||
      parsed.treeSha !== jobTarget.integratedTreeSha
    ) {
      throw new PostboxError(
        'CONFLICT',
        'stored verification bundle Git coordinates do not match integrated_qa target',
      );
    }
    const recomputedManifestDigest = computeSourceTreeManifestDigest(
      parsed.files,
      parsed.deletions,
    );
    const recomputedBundleDigest = computeSourceBundleDigest({
      baseSha: parsed.baseSha,
      commitSha: parsed.commitSha,
      treeSha: parsed.treeSha,
      sourceDigest: parsed.sourceDigest,
      files: parsed.files,
      deletions: parsed.deletions,
    });
    const recomputedAttestationDigest = computeCoordinatorSourceAttestationDigest({
      transferKey: parsed.transferKey,
      bundleDigest: recomputedBundleDigest,
      sourceTreeManifestDigest: recomputedManifestDigest,
      baseSha: parsed.baseSha,
      commitSha: parsed.commitSha,
      treeSha: parsed.treeSha,
      sourceDigest: parsed.sourceDigest,
    });
    if (
      recomputedManifestDigest !== parsed.sourceTreeManifestDigest ||
      recomputedBundleDigest !== bundleRecord.bundleDigest ||
      parsed.bundleDigest !== bundleRecord.bundleDigest ||
      recomputedAttestationDigest !== parsed.coordinatorSourceAttestationDigest
    ) {
      throw new PostboxError('CONFLICT', 'stored verification bundle digest mismatch');
    }
    if (Buffer.byteLength(JSON.stringify(parsed)) > VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES) {
      throw new PostboxError('CONFLICT', 'stored verification bundle exceeds size limit');
    }
    if (jobTarget.kind === 'integrated_qa') {
      const qaBaseOk = await this.isAuthorizedVerificationBase(
        stageAuth.repoPath,
        stageAuth.pin,
        parsed.baseSha,
      );
      if (!qaBaseOk) {
        throw new PostboxError(
          'CONFLICT',
          'stored QA verification bundle baseSha is not authorized',
        );
      }
    }
    let actualPaths: string[];
    if (jobStage === 'work') {
      actualPaths = await this.resolveActualDiffPathsFromTreeBundle(
        stageAuth.repoPath,
        parsed.baseSha,
        parsed.files,
        parsed.deletions,
      );
      if (actualPaths.length === 0) {
        throw new PostboxError('CONFLICT', 'verification bundle has empty diff against base');
      }
      if (parsed.baseSha !== stageAuth.pin.baseSha) {
        const runPaths = await this.resolveActualDiffPathsFromTreeBundle(
          stageAuth.repoPath,
          stageAuth.pin.baseSha,
          parsed.files,
          [],
        );
        actualPaths = [...new Set([...actualPaths, ...runPaths])].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
      }
    } else {
      actualPaths = await this.resolveActualDiffPathsFromRepo(
        stageAuth.repoPath,
        parsed.baseSha,
        parsed.commitSha,
      );
      if (jobStage === 'review' && parsed.baseSha !== stageAuth.pin.baseSha) {
        const runPaths = await this.resolveActualDiffPathsFromRepo(
          stageAuth.repoPath,
          stageAuth.pin.baseSha,
          parsed.commitSha,
        );
        actualPaths = [...new Set([...actualPaths, ...runPaths])].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
      }
    }
    this.assertJobRequiredChecksMatch({
      stage: jobStage,
      policy: stageAuth.policy,
      pinnedChecks: stageAuth.pinnedChecks,
      issueLabels: stageAuth.issueLabels,
      qaStage: stageAuth.qaStage,
      deliveryEnabled: stageAuth.deliveryEnabled,
      actualPaths,
      job: jobPin,
    });
    // Final authoritative synchronous transactional fence: NO await after this before return.
    const postAuth = authorizeRead(false);
    if (
      postAuth.needsMaterialize ||
      postAuth.bundleRecord.bundleDigest !== bundleRecord.bundleDigest ||
      postAuth.bundleRecord.transferKey !== bundleRecord.transferKey ||
      postAuth.readSnapshot !== auth.readSnapshot ||
      postAuth.jobStage !== jobStage ||
      !sameTargetIdentity(postAuth.jobTarget, jobTarget) ||
      postAuth.stageAuth.repoPath !== stageAuth.repoPath ||
      postAuth.stageAuth.pin.baseSha !== stageAuth.pin.baseSha ||
      (postAuth.stageAuth.pin.integrationSha ?? null) !== (stageAuth.pin.integrationSha ?? null) ||
      (postAuth.stageAuth.taskAttemptGit?.baseSha ?? null) !==
        (stageAuth.taskAttemptGit?.baseSha ?? null) ||
      (postAuth.stageAuth.previousAttemptGit?.reviewedSha ?? null) !==
        (stageAuth.previousAttemptGit?.reviewedSha ?? null)
    ) {
      throw new PostboxError('CONFLICT', 'verification bundle authority drifted during read');
    }
    this.assertJobRequiredChecksMatch({
      stage: postAuth.jobStage,
      policy: postAuth.stageAuth.policy,
      pinnedChecks: postAuth.stageAuth.pinnedChecks,
      issueLabels: postAuth.stageAuth.issueLabels,
      qaStage: postAuth.stageAuth.qaStage,
      deliveryEnabled: postAuth.stageAuth.deliveryEnabled,
      actualPaths,
      job: postAuth.jobPin,
    });
    return parsed;
  }

  githubClientId(): string | undefined {
    const id = this.options.githubClientId;
    return id && /^[\w-]{1,128}$/.test(id) ? id : undefined;
  }

  installer(raw: unknown): string {
    const { inviteCode } = parsePoolInviteInput(poolInviteContract.installer.inputSchema, raw);
    const onboarding = this.requireOnboarding();
    const invite = this.redeemableInvite(inviteCode);
    this.inviteScope(invite);
    return `#!/bin/sh
set -eu
umask 077
coordinator=${shellQuote(onboarding.coordinatorUrl)}
invite=${shellQuote(inviteCode)}
binary_base=${shellQuote(onboarding.binaryBaseUrl)}
suffix=''
case "$(uname -s):$(uname -m)" in
  Darwin:arm64) platform=darwin-arm64 ;;
  Darwin:x86_64) platform=darwin-x64 ;;
  Linux:x86_64) platform=linux-x64 ;;
  Linux:aarch64|Linux:arm64) platform=linux-arm64 ;;
  MINGW*:x86_64|MSYS*:x86_64|CYGWIN*:x86_64) platform=windows-x64; suffix=.exe ;;
  *) printf '%s\\n' 'Postbox does not provide a binary for this platform.' >&2; exit 1 ;;
esac
bin_dir="\${POSTBOX_BIN_DIR:-$HOME/.local/bin}"
mkdir -p -- "$bin_dir"
target="$bin_dir/postbox$suffix"
staging=$(mktemp "$bin_dir/.postbox-install.XXXXXXXX")
trap 'rm -f -- "$staging"' 0
trap 'exit 1' HUP INT TERM
curl --fail --silent --show-error --location --proto '=${onboarding.binaryProtocol}' --proto-redir '=https' \\
  --output "$staging" "$binary_base/postbox-$platform$suffix"
chmod 700 "$staging"
mv -f -- "$staging" "$target"
if ( : </dev/tty ) 2>/dev/null; then
  "$target" join "$coordinator" --invite "$invite" </dev/tty
else
  "$target" join "$coordinator" --invite "$invite"
fi
`;
  }

  /** Resolve scope authority only after authenticating the current operator credential. */
  private operatorOwns(operator: SharedCredential, scope: SharedScopeRecord): boolean {
    return hasSharedScopeAuthority(this.options.store, this.tenantId, operator, scope);
  }

  /** Authority over a scope, resolved once per scope for the lifetime of one call. */
  private scopeAuthority(operator: SharedCredential): (scopeId: string) => boolean {
    const resolved = new Map<string, boolean>();
    return (scopeId) => {
      if (!resolved.has(scopeId)) {
        const scope = this.options.store.getSharedScope(this.tenantId, scopeId);
        resolved.set(scopeId, scope !== undefined && this.operatorOwns(operator, scope));
      }
      return resolved.get(scopeId) === true;
    };
  }

  private requireOperatorScope(operator: SharedCredential, scopeId: string): void {
    const scope = this.options.store.getSharedScope(this.tenantId, scopeId);
    if (!scope || !this.operatorOwns(operator, scope))
      throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository scope');
  }

  private inviteStatus(invite: StoredInvite, now: number): FactoryInvite['status'] {
    if (invite.revokedAt !== null) return 'revoked';
    if (invite.usedCount >= invite.maxUses) return 'exhausted';
    return Date.parse(invite.expiresAt) <= now ? 'expired' : 'active';
  }

  /** Strict projection to the operator contract: no code hash, tenant or raw code. */
  private projectInvite(invite: StoredInvite, now: number): FactoryInvite {
    return {
      inviteId: invite.inviteId,
      scopeId: invite.scopeId,
      repoScope: invite.repoScope,
      allowedRoles: invite.allowedRoles,
      ...(invite.allowedCapabilities === undefined
        ? {}
        : { allowedCapabilities: invite.allowedCapabilities }),
      maxSlotsCeiling: invite.maxSlotsCeiling,
      maxUses: invite.maxUses,
      usedCount: invite.usedCount,
      expiresAt: invite.expiresAt,
      createdAt: invite.createdAt,
      createdByActorId: invite.createdByActorId,
      revokedAt: invite.revokedAt,
      status: this.inviteStatus(invite, now),
    };
  }

  private operator(bearer: string | undefined): SharedCredential {
    const credential = this.credential(bearer);
    if (!credential.permissions.includes('operator'))
      throw new PostboxError('FORBIDDEN', 'pool operator authority required');
    return credential;
  }

  private credential(bearer: string | undefined): SharedCredential {
    const tokenHash = bearer && hashToken(bearer);
    const credential = this.options.shared.credentials.find(
      (entry) => entry.tokenHash === tokenHash,
    );
    if (
      !credential ||
      credential.audience !== 'shared-v1' ||
      credential.revokedAt !== null ||
      !(Date.parse(credential.expiresAt) > this.clock.now().getTime())
    ) {
      throw new PostboxError('UNAUTHENTICATED', 'valid shared bearer credential required');
    }
    return credential;
  }

  private scope(repoScope: string): SharedScopeRecord {
    const scopes = this.options.store
      .listSharedScopes(this.tenantId)
      .filter(
        (scope) => `${scope.owner}/${scope.repository}`.toLowerCase() === repoScope.toLowerCase(),
      );
    const [scope] = scopes;
    if (scopes.length !== 1 || !scope?.enabled) {
      throw new PostboxError('FORBIDDEN', 'repository must have one enabled shared scope');
    }
    return scope;
  }

  private inviteScope(invite: StoredInvite): SharedScopeRecord {
    const scope = this.options.store.getSharedScope(this.tenantId, invite.scopeId);
    if (
      !scope?.enabled ||
      scope.installationId !== invite.installationId ||
      scope.repositoryId !== invite.repositoryId ||
      `${scope.owner}/${scope.repository}`.toLowerCase() !== invite.repoScope
    ) {
      throw new PostboxError('FORBIDDEN', 'issued repository scope is no longer current');
    }
    return scope;
  }

  private redeemableInvite(inviteCode: string): StoredInvite {
    const record = this.storage.find(this.tenantId, hashToken(inviteCode));
    if (
      !record ||
      record.revokedAt !== null ||
      !(Date.parse(record.expiresAt) > this.clock.now().getTime())
    ) {
      throw new PostboxError('FORBIDDEN', 'pool invite is invalid, expired or revoked');
    }
    if (record.usedCount >= record.maxUses) throw exhausted();
    return record;
  }
}
