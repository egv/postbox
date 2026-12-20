import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import type Database from 'better-sqlite3';
import { gitIsAncestor, resolveGitCommit, runGit } from '../adapters/git-guards';
import type { FactoryInvite } from '../contracts/factory-operator';
import {
  maxRunCharterBytes,
  parsePoolInviteInput,
  poolInviteContract,
  type PoolGitStateInput,
  type PoolGitStateResult,
  type PoolInviteCreated,
  type PoolJoinConfig,
  type PoolJoinResult,
  type PoolPlanningAuthorityResult,
  type PoolPublicationInput,
  type PoolPublicationResult,
  type PoolQuotaReleaseInput,
  type PoolQuotaReleaseResult,
  type PoolRunCharterResult,
} from '../contracts/runner-pool';
import { parseSharedInput, sharedDefinition } from '../contracts/shared';
import { systemClock, type Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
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
  type SharedRepositoryIdentity,
  type SharedRole,
  type SharedScopeRecord,
} from '../domain/shared';
import type { Task } from '../domain/types';
import type {
  ContributorPoolNodeView,
  PoolInvite,
  ProviderDriverId,
  QuotaWindowState,
} from '../domain/wave1-types';
import { hashToken } from '../http/auth';
import { logger } from '../obs/logger';
import { canonicalCrewPayload, type Store } from '../store/store';
import type { BusService } from './bus';
import { sharedServiceAccess } from './shared-access';
import type { WakeupRegistry } from './wakeup';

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
  /** Verify the authenticated GitHub user and their access to the scoped repository. */
  verifyGitHubIdentity(
    token: string,
    repository: SharedRepositoryIdentity,
  ): Promise<VerifiedIdentity | null>;
}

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
  if (!/^[A-Za-z0-9_-]+$/.test(intent.runId))
    throw new PostboxError('BAD_REQUEST', 'invalid Git run branch identifier');
  const ref = `refs/heads/postbox/run-${intent.runId}`;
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
    const ancestry: Array<[string, string]> = [
      [intent.baseSha, intent.reviewedSha],
      [intent.reviewedSha, input.integratedSha],
      [input.integratedSha, observed],
      ...previousTips.map((sha): [string, string] => [sha, observed]),
    ];
    if (intent.integratedSha) ancestry.push([intent.integratedSha, input.integratedSha]);
    for (const [ancestor, descendant] of ancestry) {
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

function currentOutcome(coordination: SharedCoordinationState, task: Task) {
  return coordination.outcomes.find(
    (outcome) =>
      outcome.taskId === task.id &&
      outcome.attempt === task.attempt &&
      outcome.outcome === 'completed',
  );
}

function dependencyAccepted(
  store: Store,
  coordination: SharedCoordinationState,
  task: Task,
  requiredChecks: string[],
  assignmentId?: string,
  reviewIndependence: SharedScopeRecord['reviewIndependence'] = 'distinct_user',
): boolean {
  if (task.state !== 'completed') return false;
  const outcome = currentOutcome(coordination, task);
  if (
    !outcome?.sourceDigest ||
    !requiredChecks.every((name) =>
      outcome.checks.some((check) => check.name === name && check.status === 'pass'),
    )
  )
    return false;
  const producer = coordination.assignments.find(
    (assignment) => assignment.assignmentId === outcome.assignmentId,
  );
  if (producer?.kind !== 'work' || producer.state !== 'completed') return false;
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
    return false;
  return store
    .listReviewsForTask(task.id)
    .some(
      (review) =>
        review.attempt === task.attempt &&
        review.decision === 'SHIP' &&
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
  database.exec(`CREATE TABLE IF NOT EXISTS pool_invite_scope (
    invite_id TEXT PRIMARY KEY REFERENCES pool_invite(invite_id) ON DELETE CASCADE,
    scope_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    allowed_capabilities TEXT
  );
  CREATE TABLE IF NOT EXISTS pool_runner_credential (
    tenant_id TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (tenant_id, credential_id)
  )`);
  const scopeCols = (
    database.prepare('PRAGMA table_info(pool_invite_scope)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!scopeCols.includes('allowed_capabilities')) {
    database.exec('ALTER TABLE pool_invite_scope ADD COLUMN allowed_capabilities TEXT');
  }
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
const publicationKey = ({ runId, taskId, attempt }: PublicationTarget) =>
  JSON.stringify([runId, taskId, attempt]);

export class PoolInvitesService {
  private readonly tenantId: string;
  private readonly storage: InviteStorage;
  private readonly coordinatorUrl: string;
  private readonly binaryBaseUrl: string;
  private readonly binaryProtocol: string;
  private readonly clock: Clock;
  private readonly reworkAffinityMs: number;
  private readonly quotaStates = new Map<string, QuotaWindowState>();
  private readonly publications = new Map<string, PublicationRecord>();
  private readonly attemptSources = new Map<string, AttemptSource>();

  constructor(private readonly options: PoolInvitesOptions) {
    this.tenantId = `shared:${options.shared.collaborationId}`;
    this.clock = options.clock ?? systemClock;
    const affinity = options.reworkAffinitySeconds ?? 45;
    this.reworkAffinityMs =
      (Number.isFinite(affinity) ? Math.min(600, Math.max(0, affinity)) : 45) * 1000;
    const coordinator = safeOrigin(options.coordinatorUrl);
    if (coordinator.pathname !== '/') throw new Error('coordinator URL must be an origin');
    this.coordinatorUrl = coordinator.origin;
    const binaries = safeOrigin(options.binaryBaseUrl);
    this.binaryBaseUrl = binaries.href.replace(/\/+$/, '');
    this.binaryProtocol = binaries.protocol.slice(0, -1);
    if (options.database) {
      const sharesTransaction = options.store.transaction(
        () => options.database?.inTransaction === true,
      );
      if (!sharesTransaction)
        throw new Error('pool invite storage must share the coordinator store database connection');
      options.database.exec(`CREATE TABLE IF NOT EXISTS pool_publication_intent (
        tenant_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        crew_run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        assignment_id TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        reviewed_sha TEXT NOT NULL,
        integrated_sha TEXT,
        state TEXT NOT NULL CHECK (state IN ('intent', 'published', 'conflict', 'retired')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS ix_pool_publication_pending
        ON pool_publication_intent (tenant_id, scope_id, state);
      CREATE TABLE IF NOT EXISTS pool_attempt_source (
        tenant_id TEXT NOT NULL,
        crew_run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        assignment_id TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        PRIMARY KEY (tenant_id, crew_run_id, task_id, attempt)
      );`);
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

  create(bearer: string | undefined, raw: unknown): PoolInviteCreated {
    const operator = this.operator(bearer);
    const input = parsePoolInviteInput(poolInviteContract.create.inputSchema, raw);
    if (input.allowedCapabilities?.includes('qa')) {
      throw new PostboxError(
        'INVALID_BODY',
        'qa capability is controlled by allowedRoles, not allowedCapabilities',
      );
    }
    return this.options.store.transaction(() => {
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
      const inviteUrl = `${this.coordinatorUrl}/join/${inviteCode}`;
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
    const candidate = this.redeemableInvite(input.inviteCode);
    const knownScope = this.inviteScope(candidate);
    const { installationId, repositoryId, owner, repository } = knownScope;
    let identity: VerifiedIdentity | null;
    try {
      identity = await this.options.verifyGitHubIdentity(input.githubToken, {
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
        coordinatorUrl: this.coordinatorUrl,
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
      this.savePublication({
        ...intent,
        state: 'retired',
        updatedAt: this.clock.now().toISOString(),
      });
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
        run: pin ? { baseBranch: pin.baseBranch, baseSha: pin.baseSha } : null,
        previousReviewedSha: null,
        previousEvidence: null,
      };
      if (input.action === 'record_attempt') {
        const { assignment } = this.currentAssignment(credential, input, now.getTime());
        if (assignment.kind !== 'work') throw staleAssignment();
        if (!pin || input.baseSha === input.reviewedSha)
          throw new PostboxError('BAD_REQUEST', 'pinned run and advancing work commit required');
        this.recordAttemptSource(input, now.toISOString());
      }
      if (input.action === 'get_rework') {
        const { assignment, task, coordination } = this.currentAssignment(
          credential,
          input,
          now.getTime(),
        );
        if (assignment.kind !== 'work' || !task) throw staleAssignment();
        const target = { ...input, attempt: input.attempt - 1 };
        const outcome = currentOutcome(coordination, { ...task, attempt: target.attempt });
        if (outcome?.sourceDigest) {
          const recorded = this.getAttemptSource(target);
          const publication = this.getPublication(target);
          if (
            recorded?.assignmentId === outcome.assignmentId &&
            recorded.sourceDigest === outcome.sourceDigest
          )
            result.previousReviewedSha = recorded.reviewedSha;
          else if (publication?.sourceDigest === outcome.sourceDigest)
            result.previousReviewedSha = publication.reviewedSha;
          result.previousEvidence = {
            sourceDigest: outcome.sourceDigest,
            artifacts: outcome.artifacts.filter(({ shareWithTaskIds }) =>
              shareWithTaskIds.includes(task.id),
            ),
          };
        }
      }
      return result;
    });
  }

  private getRunPin(runId: string) {
    return this.options.store.getRunGitState(this.tenantId, runId);
  }

  private getAttemptSource(target: PublicationTarget): AttemptSource | undefined {
    const { database } = this.options;
    return database
      ? database
          .prepare<[string, string, string, number], AttemptSource>(
            `SELECT s.assignment_id AS assignmentId, s.source_digest AS sourceDigest, g.reviewed_sha AS reviewedSha
           FROM pool_attempt_source s JOIN task_attempt_git g USING (tenant_id, crew_run_id, task_id, attempt)
           WHERE s.tenant_id = ? AND s.crew_run_id = ? AND s.task_id = ? AND s.attempt = ?`,
          )
          .get(this.tenantId, target.runId, target.taskId, target.attempt)
      : this.attemptSources.get(publicationKey(target));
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
      store.afterCommit(() =>
        this.attemptSources.set(publicationKey(target), {
          assignmentId,
          sourceDigest,
          reviewedSha,
        }),
      );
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
                sourceDigest,
                baseSha,
                reviewedSha,
                artifacts: acceptance.artifacts.filter((artifact) =>
                  artifact.shareWithTaskIds.includes(taskId),
                ),
              },
            ];
          }),
        };
      }
      if (input.action === 'intent') return this.recordIntent(credential, input, now);

      const intent = this.requireAcceptedPublication(input, scope);
      if (intent.state === 'published')
        throw new PostboxError('CONFLICT', 'publication already confirmed');
      const metadata = store.getSharedRun(this.tenantId, intent.runId)!;
      metadata.reconciliation ??= { decisions: {} };
      metadata.reconciliation.decisions[`git-publication:${intent.taskId}:${intent.attempt}`] =
        `Git publication conflict: ${input.conflictingPaths.join(', ')}`.slice(0, 4096);
      store.putSharedRun(metadata);
      const conflict = { ...intent, state: 'conflict' as const, updatedAt: now.toISOString() };
      this.savePublication(conflict);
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
    if (!this.acceptedPublication(intent, scope))
      throw new PostboxError('STALE_ASSIGNMENT', 'durable SHIP for that publication is required');
    return intent;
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
      : [...this.publications.values()].flatMap((entry) =>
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
      const intent = this.requireAcceptedPublication(input, scope);
      return { scope, intent, now, tips: this.publicationHistory(intent.runId) };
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
        const { scope, intent, now, tips } = read();
        // A concurrent confirmation may have observed a more recent branch tip.
        // Recheck the evidence against current authority before persisting it.
        if (
          scope.revision !== before.scope.revision ||
          intent.assignmentId !== before.intent.assignmentId ||
          intent.integratedSha !== before.intent.integratedSha ||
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
        this.savePublication(published);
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
    const { assignment, task, coordination, scope } = this.currentAssignment(
      credential,
      input,
      now.getTime(),
    );
    if (
      assignment.kind !== 'review' ||
      !task ||
      currentOutcome(coordination, task)?.sourceDigest !== input.sourceDigest
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'current review and matching source required');
    if (input.baseSha === input.reviewedSha)
      throw new PostboxError('BAD_REQUEST', 'reviewed commit must differ from its base');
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
    this.savePublication(record);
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
    const outcome = currentOutcome(metadata.coordination, task);
    return outcome?.sourceDigest === intent.sourceDigest &&
      dependencyAccepted(
        store,
        metadata.coordination,
        task,
        metadata.requiredChecks ?? scope.requiredChecks,
        intent.assignmentId,
        scope.reviewIndependence,
      )
      ? outcome
      : undefined;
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
    const { database } = this.options;
    return database
      ? database
          .prepare<[string, string, string, number], PublicationRecord>(
            `SELECT ${publicationColumns} FROM pool_publication_intent
            WHERE tenant_id = ? AND crew_run_id = ? AND task_id = ? AND attempt = ?`,
          )
          .get(this.tenantId, target.runId, target.taskId, target.attempt)
      : this.publications.get(publicationKey(target));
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
      : [...this.publications.values()].filter(
          (entry) => entry.scopeId === scopeId && entry.state === 'intent',
        );
  }

  private savePublication(record: PublicationRecord): void {
    const { database, store } = this.options;
    if (!database) {
      const { runId, taskId, attempt, baseSha, reviewedSha, integratedSha, updatedAt } = record;
      const existing = store.getTaskAttemptGit(this.tenantId, runId, taskId, attempt);
      if (
        existing &&
        (existing.baseSha !== baseSha ||
          (existing.reviewedSha !== null && existing.reviewedSha !== reviewedSha) ||
          (existing.integratedSha !== null && existing.integratedSha !== integratedSha))
      )
        throw new PostboxError('CONFLICT', 'publication does not match existing Git evidence');
      store.upsertTaskAttemptGit({
        tenantId: this.tenantId,
        crewRunId: runId,
        taskId,
        attempt,
        baseSha,
        reviewedSha,
        integratedSha,
        rescueRef: existing?.rescueRef ?? null,
        updatedAt,
      });
      store.afterCommit(() => this.publications.set(publicationKey(record), record));
      return;
    }
    const row = { ...record, tenantId: this.tenantId };
    const updated = database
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

  releaseQuota(bearer: string | undefined, raw: unknown): PoolQuotaReleaseResult {
    const { store, bus, wakeup } = this.options;
    return store.transaction(() => {
      const credential = this.credential(bearer);
      const input = parsePoolInviteInput(poolInviteContract.quotaRelease.inputSchema, raw);
      const resetTime = Date.parse(input.resetsAt);
      if (!Number.isFinite(resetTime))
        throw new PostboxError('BAD_REQUEST', 'invalid quota reset time');
      const now = this.clock.now();
      const at = now.toISOString();
      const { scope, session, metadata, coordination, assignment, task, member, invitation } =
        this.currentAssignment(credential, input, now.getTime());
      if (!bus)
        throw new PostboxError(
          'UNSUPPORTED_CAPABILITY',
          'coordinator quota release is unavailable',
        );
      const work = assignment.kind === 'work' && task;
      const qa = assignment.kind === 'qa';
      const taskState = work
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
      const planningState = metadata.planningState === 'planned' ? 'planned' : 'queued';
      const role = assignmentRoles[assignment.kind];
      const mailbox =
        role === 'planner' ? coordination.coordinatorActorId : scope.mailboxes?.[role];
      if (!mailbox || mailbox !== invitation.mailboxActorId) throw staleAssignment();

      assignment.state = 'fenced';
      assignment.updatedAt = at;
      invitation.state = 'retired';
      invitation.retirementReason = 'provider quota release';
      for (const [messageId, actorId] of [
        [invitation.messageId, mailbox],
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
          currentActivity: 'provider quota release',
        });
      }
      if (work) store.updateTask({ ...work, state: taskState, claimedBy: null, updatedAt: at });
      if (role === 'planner') metadata.planningState = planningState;

      const correlationId = input.correlationId ?? newCorrelationId();
      if (taskState !== 'blocked') {
        const target = qa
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
        const kind = qa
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
                summary: label ? label.title : qa ? 'Verify integrated run' : 'Scoped planning',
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
        coordination.invitations.push({
          messageId: sent.messageId,
          mailboxActorId: mailbox,
          kind: assignment.kind,
          state: 'active',
          eligibilityGeneration: ++coordination.invitationGeneration,
          ...target,
        });
      }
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
        ...(input.taskId !== undefined && input.attempt !== undefined
          ? { taskId: input.taskId, attempt: input.attempt, taskState }
          : { planningAttempt: metadata.planningAttempt, planningState }),
      };
    });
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
    if (
      planning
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
    if (assignment.kind === 'work') {
      if (task.state !== 'claimed' || task.claimedBy !== member.id) throw staleAssignment();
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
    return { scope, session, metadata, coordination, assignment, task, member, invitation };
  }

  private currentPlanningAuthorization(
    scope: SharedScopeRecord,
    runId: string,
  ): SharedDesignAuthorization | undefined {
    const entry = this.options.shared.acceptedDesigns?.find(
      (candidate) => candidate.receiptId === scope.acceptedDesignReceiptId,
    );
    if (
      !entry ||
      !Value.Check(sharedDefinition('AcceptedDesignEntry'), entry) ||
      !entry.enabled ||
      !entry.authorizedScopeIds.includes(scope.scopeId) ||
      entry.receipt.id !== entry.receiptId ||
      entry.receipt.decision !== 'SHIP' ||
      entry.receipt.authorMemberId === entry.receipt.reviewerMemberId ||
      !entry.receipt.validatedByOperatorId ||
      !Number.isSafeInteger(entry.registryRevision) ||
      entry.registryRevision < 0
    )
      return undefined;
    return {
      receiptId: entry.receiptId,
      manifestDigest: entry.receipt.manifestDigest,
      registryRevision: entry.registryRevision,
      scopeId: scope.scopeId,
      runId,
      designRunId: entry.receipt.runId,
      designTaskId: entry.receipt.taskId,
      designTaskAttempt: entry.receipt.attempt,
      reviewerMemberId: entry.receipt.reviewerMemberId,
      decision: 'SHIP',
    };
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
    const url = `${this.coordinatorUrl}${poolInviteContract.artifactUpload.path}/${key}`;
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

  githubClientId(): string | undefined {
    const id = this.options.githubClientId;
    return id && /^[\w-]{1,128}$/.test(id) ? id : undefined;
  }

  installer(raw: unknown): string {
    const { inviteCode } = parsePoolInviteInput(poolInviteContract.installer.inputSchema, raw);
    const invite = this.redeemableInvite(inviteCode);
    this.inviteScope(invite);
    return `#!/bin/sh
set -eu
umask 077
coordinator=${shellQuote(this.coordinatorUrl)}
invite=${shellQuote(inviteCode)}
binary_base=${shellQuote(this.binaryBaseUrl)}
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
curl --fail --silent --show-error --location --proto '=${this.binaryProtocol}' --proto-redir '=https' \\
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

  /** Scope membership plus current repository identity: the boundary `create` enforces. */
  private operatorOwns(operator: SharedCredential, scope: SharedScopeRecord): boolean {
    return (
      operator.scopeIds.includes(scope.scopeId) &&
      operator.repositories.some(
        ({ installationId, repositoryId }) =>
          installationId === scope.installationId && repositoryId === scope.repositoryId,
      )
    );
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
