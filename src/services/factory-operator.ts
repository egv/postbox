import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  isCommitOnAncestryRange,
  resolveTrustedCandidateDiff,
} from '../adapters/candidate-preservation';
import { Value } from '@sinclair/typebox/value';
import { monotonicFactory } from 'ulid';
import { sharedServiceAccess } from './shared-access';
import {
  FactoryAccountSchema,
  FactoryAuditEventSchema,
  FactoryKeySchema,
  containsSecretField,
  factoryOperatorCatalog,
  parseFactoryOperatorInput,
  type FactoryAccountStatus,
  type FactoryAdapterContext,
  type FactoryAuditEvent,
  type FactoryCredentialPoolAdapter,
  type FactoryInvite,
  type FactoryKeyStatus,
  type FactoryOperatorInputs,
  type FactoryOperatorOutputs,
  type FactoryOperatorTool,
  type FactoryOperatorToolName,
  type FactoryOverview,
  type FactoryReconcileAdapter,
  type FactoryRunner,
  type FactoryRunDetail,
  type FactoryRunSummary,
  type FactoryScope,
  type FactoryTask,
  type ReconcileSummary,
} from '../contracts/factory-operator';
import { sharedCorrelationId } from '../contracts/shared';
import type { Static } from '@sinclair/typebox';
import type { PoolInviteCreated, createPoolInviteSchema } from '../contracts/runner-pool';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newCorrelationId, newId } from '../domain/ids';
import {
  normalizeSharedRole,
  type SharedCredential,
  type SharedInvitationRecord,
  type SharedLegacyVerificationRecheckRecord,
  type SharedPrincipal,
  type SharedReconcileLease,
  type SharedRepositoryIdentity,
  requiresLeaseRecovery,
  type SharedRunRecord,
  type SharedScopeInput,
  type SharedScopeRecord,
  type SharedSessionRecord,
  type SharedVerificationBundleRecord,
  type VerificationCandidateIdentity,
  type VerificationRequiredCheck,
} from '../domain/shared';
import {
  activeRecheckForTask,
  canonicalLegacyRecheckFingerprint,
  evaluateLegacyVerificationRecheckEligibility,
  formatLegacyRecheckNextAction,
  type LegacyRecheckDenialReason,
} from '../domain/factory-legacy-recovery';
import { evaluateStageRequiredChecks } from '../domain/placement-rules';
import { isCurrentAttemptShipped } from '../domain/taskgraph';
import type { CrewActivityEvent, CrewRun, Review, Task } from '../domain/types';
import type { PipelineStage, QuotaWindowState } from '../domain/wave1-types';
import { canonicalCrewPayload, type Store } from '../store/store';
import {
  VerificationAuthorityUnavailableError,
  VerificationGitResolutionError,
  deriveVerificationJobIdentity,
  resolveAuthoritativeWorkInputsDigest,
} from './shared';
import { logger } from '../obs/logger';
import type { Services } from './container';
import type { PoolInvitesService } from './pool-invites';
import { deriveRunTitle } from './crew';
import { topologicalWaves } from './mission-control';
import { hasSharedScopeAuthority } from './shared-authorization';
import {
  FactoryRepositoriesService,
  factoryRepositoryScopeId,
  type AuthenticateFactoryOperator,
} from './factory-repositories';
import { resolveFactoryOperator } from './factory-operator-context';

const authenticatedRepositoryTools = [
  'factory_scopes_list',
  'factory_repositories_list',
  'factory_repository_onboard',
  'factory_scope_settings_update',
  'factory_repository_labels_list',
  'factory_repository_label_ensure',
  'factory_invite_create',
] as const;
export type FactoryAuthenticatedOperatorTool = (typeof authenticatedRepositoryTools)[number];

/**
 * Factory Operator service (057, FR-002). One operator-authenticated entry point
 * drives the `/v1/factory/*` routes and the `factory_*` MCP tools.
 *
 * Authority is never re-invented here. Scope writes go through
 * SharedService's scope mutation machinery (repository identity verification,
 * authority, durable replay, revision); invites are minted by `PoolInvitesService`,
 * the storage `pool-mcp join` redeems from; run lifecycle edits write the same
 * coordination records SharedService writes. 054's reconciler and 055's vault are
 * reached only through optional adapters, so this module runs standalone. No tool
 * accepts raw secrets and every response is redacted and validated against its
 * closed catalog schema before it leaves.
 */

const DAY_MS = 86_400_000;
const MAX_AUDIT_EVENTS = 256;
const MAX_BEARER_LENGTH = 4_096;
const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(['done', 'stopped', 'failed']);
const PROVIDER_DRIVERS: readonly string[] = [
  'claude-code',
  'codex',
  'bb',
  'claudexor',
  'glm',
  'kimi',
];
const REDACTED = '[redacted credential]';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const isWorking = (task: Task) => task.state === 'claimed' || task.state === 'in_progress';
const clamp = (value: string, maxLength: number) =>
  value.length <= maxLength ? value : value.slice(0, maxLength);
const repoScopeOf = (scope: SharedScopeRecord) =>
  `${scope.owner}/${scope.repository}`.toLowerCase();
/** Bounded non-negative integer for summaries supplied by adapters. */
const boundedCount = (value: number) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const isoTimestamp = (value: string | null): string | null => {
  const parsed = value === null ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};
/** Real runners register a known driver; anything else is reported as the generic `bb` driver so the closed schema holds. */
const providerDriver = (value: string) =>
  (PROVIDER_DRIVERS.includes(value) ? value : 'bb') as FactoryRunner['providers'][number];
/** Remove envelope-only keys so a stored record or forwarded payload never carries them. */
function without<T extends object>(input: T, ...keys: string[]): T {
  const copy = { ...input };
  for (const key of keys) Reflect.deleteProperty(copy, key);
  return copy;
}

// Value-level secret hygiene (SC-003): property-name checks alone let a pasted
// token or PEM inside a brief, title or guidance reach an LLM transcript.
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|xox[baprs]-|hf_|AIza)[A-Za-z0-9_-]{8,}/,
  /\b[a-z][a-z\d+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i,
  /\b[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/i,
];
function containsSecretValue(value: unknown, depth = 0): boolean {
  if (depth > 16 || value === null || value === undefined) return false;
  if (typeof value === 'string') return SECRET_VALUE_PATTERNS.some((p) => p.test(value));
  if (typeof value !== 'object') return false;
  return Object.values(value).some((entry) => containsSecretValue(entry, depth + 1));
}
/** Replace credential-shaped material in free text before it is stored, forwarded or returned. */
function redact(value: string, maxLength: number): string {
  let text = value;
  for (const pattern of SECRET_VALUE_PATTERNS)
    text = text.replace(new RegExp(pattern.source, 'gi'), REDACTED);
  return clamp(text, maxLength);
}

type MaybePromise<T> = T | Promise<T>;
export interface FactoryInviteFilter {
  scopeId?: string;
  includeRevoked?: boolean;
}
/** Authority that mints, lists and revokes specialist invites alongside their redemption. */
export interface FactoryInviteAdapter {
  create(
    bearer: string,
    input: Static<typeof createPoolInviteSchema>,
  ): MaybePromise<PoolInviteCreated>;
  createAuthenticatedOperator?(
    authenticate: AuthenticateFactoryOperator,
    input: Static<typeof createPoolInviteSchema>,
  ): MaybePromise<PoolInviteCreated>;
  list(bearer: string, filter: FactoryInviteFilter): MaybePromise<FactoryInvite[]>;
  revoke(bearer: string, inviteId: string): MaybePromise<FactoryInvite>;
}
/** What 057 needs from `PoolInvitesService`; `list`/`revoke` are optional so an authority that lacks them fails explicitly instead of shadowing state. */
export interface PoolInviteAuthority {
  create(bearer: string | undefined, raw: unknown): PoolInviteCreated;
  createAuthenticatedOperator?(
    authenticate: AuthenticateFactoryOperator,
    raw: unknown,
  ): PoolInviteCreated;
  list?(bearer: string, filter: FactoryInviteFilter): MaybePromise<FactoryInvite[]>;
  revoke?(bearer: string, inviteId: string): MaybePromise<FactoryInvite>;
}
/**
 * Durable revocation of an onboarded runner's credential. The pool persists it next
 * to the redeemed invite, so a coordinator restart cannot resurrect the credential.
 */
export interface RunnerCredentialAuthority {
  revokeRunnerCredential(
    bearer: string | undefined,
    credentialId: string,
    revokedAt?: string,
  ): void;
}

/** Adapt the real pool service; capabilities it does not expose yet fail explicitly instead of being shadowed. */
export function poolInviteAdapter(authority: PoolInviteAuthority): FactoryInviteAdapter {
  const unsupported = (verb: string) =>
    new PostboxError(
      'UNSUPPORTED_CAPABILITY',
      `pool invite ${verb} is not exposed by the invite authority`,
    );
  return {
    create: async (bearer, input) => authority.create(bearer, input),
    ...(authority.createAuthenticatedOperator
      ? {
          createAuthenticatedOperator: (
            authenticate: AuthenticateFactoryOperator,
            input: Static<typeof createPoolInviteSchema>,
          ) => authority.createAuthenticatedOperator!(authenticate, input),
        }
      : {}),
    list: (bearer, filter) => {
      if (!authority.list) throw unsupported('listing');
      return authority.list(bearer, filter);
    },
    revoke: (bearer, inviteId) => {
      if (!authority.revoke) throw unsupported('revocation');
      return authority.revoke(bearer, inviteId);
    },
  };
}

export interface FactoryOperatorServiceOptions {
  /** Optional bridge to 055's vault / account manager; absent means the pool is not enabled. */
  credentialPool?: FactoryCredentialPoolAdapter;
  /** Optional trigger for an immediate bounded GitHub sweep (054 `SharedReconciler`). */
  reconcileNow?: FactoryReconcileAdapter;
  /** The invite authority (057 wires `PoolInvitesService` here); absent means invites are unavailable. */
  poolInvites?: FactoryInviteAdapter | PoolInvitesService;
  /** Informational only: invite links come from the invite authority's own coordinator origin. */
  coordinatorUrl?: string;
  version?: string;
  startedAtMs?: number;
}

type AuditSource = FactoryAuditEvent['source'];
type AuditDetail = NonNullable<FactoryAuditEvent['detail']>;
interface AuditWrite {
  action: string;
  targetType: string;
  targetId: string | null;
  detail: AuditDetail;
}
interface SharedRun {
  run: CrewRun;
  metadata: SharedRunRecord;
}
interface SlotAssignment {
  runId: string;
  taskId: string | null;
  role: string;
}
/**
 * Drain marks ride on the session row (JSON-persisted). SharedService reads no drain
 * flag, so a drain is expressed through two fields it does enforce: capabilities are
 * parked (minus `qa`, which keeps the QA inbox polling) so `eligible()` withholds
 * capped work and review invitations, and `maxConcurrent` drops to 0 so
 * `chooseWorkspace()` refuses every new claim of any kind — including
 * zero-capability and QA work — with CAPACITY_EXCEEDED. Neither field is consulted by
 * `currentAssignment`, so active leases keep renewing and finish. The original values
 * ride along and are restored on undrain.
 */
type DrainableSession = SharedSessionRecord & {
  draining?: boolean;
  drainCapabilities?: string[];
  drainMaxConcurrent?: number;
};
type ScopeGate = SharedScopeInput & { strictIssueSections?: boolean };

const POOL_FAILURES: Partial<Record<PostboxError['code'], string>> = {
  NOT_FOUND: 'credential pool entry not found',
  CONFLICT: 'credential pool rejected the state change',
  RATE_LIMITED: 'credential pool rate limited',
};
/**
 * Foreign adapters (the vault bridge, the reconciler trigger) are injected code whose
 * messages may quote vault or credential material: keep the code, never the message.
 * Configuration and projection errors are this service's own and keep theirs.
 */
function foreignError(
  error: unknown,
  rejected: string,
  unavailable: string,
  messages: Partial<Record<PostboxError['code'], string>> = {},
): PostboxError {
  if (error instanceof PostboxError)
    return new PostboxError(error.code, messages[error.code] ?? rejected);
  return new PostboxError('EXTERNAL_UNAVAILABLE', unavailable);
}
/**
 * Retry guidance retained on `run.summary` while a retried attempt waits for its run to
 * resume; keyed by task id and cleared by `reinvite` once that attempt is published.
 */
interface DeferredGuidance {
  [taskId: string]: { attempt: number; guidance: string };
}
const RETRY_GUIDANCE = 'retryGuidance';
function deferredGuidance(run: CrewRun): DeferredGuidance {
  const value = run.summary?.[RETRY_GUIDANCE];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as DeferredGuidance)
    : {};
}
/**
 * A scope's watch record as a sweep found it. `withLease` carries the prior lease's watch
 * forward, so only a change across a sweep proves that the sweep touched the scope.
 */
function watchFingerprint(
  watch: NonNullable<SharedReconcileLease['watch']>[string] | undefined,
): string | undefined {
  return watch && JSON.stringify(watch);
}
const STAGES: ReadonlySet<string> = new Set([
  'clarifying',
  'queued',
  'in_dev',
  'in_review',
  'in_qa',
  'delivered',
]);
const WAIT_REASONS: ReadonlySet<string> = new Set([
  'none',
  'waiting_on_planner',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
  'waiting_on_dependencies',
  'waiting_on_peer_pact',
  'waiting_on_peer_run',
  'waiting_on_worker_slot',
  'waiting_on_reviewer_slot',
  'waiting_on_qa_slot',
  'quota_hibernating',
  'memory_pressure',
  'integration_conflict',
  'silent_member',
]);

export class FactoryOperatorService {
  private readonly repositories: FactoryRepositoriesService;
  private readonly tenantId: string;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly version: string;
  private readonly startedAtMs: number;
  private readonly invites?: FactoryInviteAdapter;
  private readonly runnerCredentials?: RunnerCredentialAuthority;
  private readonly verificationBundleRepoPath?: (
    scope: SharedRepositoryIdentity,
  ) => string | undefined;
  private readonly materializeVerificationBundle?: PoolInvitesService['materializeVerificationBundleFromCoordinatorGit'];
  private readonly nextActivityId = monotonicFactory();
  private readonly audit: FactoryAuditEvent[] = [];
  private auditSequence = 0;
  private reconcileInFlight = false;

  constructor(
    private readonly services: Services,
    private readonly options: FactoryOperatorServiceOptions = {},
  ) {
    if (!services.config.shared || !services.shared)
      throw new Error('factory operator requires the shared registry and service');
    this.tenantId = services.shared.tenantId;
    this.store = services.store;
    this.clock = services.clock;
    this.repositories = new FactoryRepositoriesService(services);
    this.version = options.version ?? 'unknown';
    this.startedAtMs = options.startedAtMs ?? this.clock.now().getTime();
    const pool = options.poolInvites;
    this.invites = !pool
      ? undefined
      : typeof (pool as Partial<FactoryInviteAdapter>).list === 'function'
        ? (pool as FactoryInviteAdapter)
        : poolInviteAdapter(pool as PoolInvitesService);
    // Only an authority that owns the runner credential store can make a revocation durable.
    this.runnerCredentials =
      pool &&
      typeof (pool as Partial<RunnerCredentialAuthority>).revokeRunnerCredential === 'function'
        ? (pool as RunnerCredentialAuthority)
        : undefined;
    this.verificationBundleRepoPath =
      pool &&
      typeof (pool as Partial<PoolInvitesService>).getVerificationBundleRepoPath === 'function'
        ? (scope) => (pool as PoolInvitesService).getVerificationBundleRepoPath(scope)
        : undefined;
    this.materializeVerificationBundle =
      pool &&
      typeof (pool as Partial<PoolInvitesService>)
        .materializeVerificationBundleFromCoordinatorGit === 'function'
        ? (params) =>
            (pool as PoolInvitesService).materializeVerificationBundleFromCoordinatorGit(params)
        : undefined;
  }

  // -----------------------------------------------------------------------
  // Authority
  // -----------------------------------------------------------------------

  /**
   * Operator authority is the only authority. A missing, malformed, expired,
   * revoked or wrong-audience bearer is 401; a valid non-operator bearer is 403.
   * There is no anonymous or legacy fallback.
   */
  authenticate(bearer: string | undefined): SharedCredential {
    const registry = this.services.config.shared;
    if (this.services.config.listenerProfile !== 'shared' || !registry)
      throw new PostboxError('UNAUTHENTICATED', 'factory operator requires the shared profile');
    const token = typeof bearer === 'string' ? bearer.trim() : '';
    if (!token || token.length > MAX_BEARER_LENGTH || /\s/.test(token))
      throw new PostboxError('UNAUTHENTICATED', 'valid operator bearer credential required');
    const credential = registry.credentials.find((entry) => entry.tokenHash === sha256(token));
    const expiresAt = credential ? Date.parse(credential.expiresAt) : NaN;
    if (
      !credential ||
      credential.audience !== 'shared-v1' ||
      credential.revokedAt !== null ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= this.clock.now().getTime()
    )
      throw new PostboxError('UNAUTHENTICATED', 'valid operator bearer credential required');
    if (!credential.permissions.includes('operator'))
      throw new PostboxError('FORBIDDEN', 'factory operator authority required');
    return credential;
  }

  /** Scope authority is resolved after current operator credential authentication. */
  private coversScope(
    credential: SharedCredential,
    scope: { scopeId: string; installationId: string; repositoryId: string },
  ): boolean {
    return hasSharedScopeAuthority(this.store, this.tenantId, credential, scope);
  }

  /** Read a scope the operator holds authority over (disabled scopes stay visible). */
  private authorizeRead(credential: SharedCredential, scopeId: string): SharedScopeRecord {
    const scope = this.store.getSharedScope(this.tenantId, scopeId);
    if (!scope) throw new PostboxError('NOT_FOUND', 'scope not found');
    if (!this.coversScope(credential, scope))
      throw new PostboxError('FORBIDDEN', 'operator lacks authority for this repository scope');
    return scope;
  }

  private authorizedScopes(credential: SharedCredential): SharedScopeRecord[] {
    return this.store
      .listSharedScopes(this.tenantId)
      .filter((scope) => this.coversScope(credential, scope))
      .sort((a, b) => a.scopeId.localeCompare(b.scopeId));
  }

  private authorizedScopeIds(credential: SharedCredential): Set<string> {
    return new Set(this.authorizedScopes(credential).map((scope) => scope.scopeId));
  }

  /** Runtime closure identical to SharedService.authorized: bus sends and actor registration inside the shared tenant. */
  private authorized<T>(credential: SharedCredential, scopeId: string, action: () => T): T {
    const principal: SharedPrincipal = Object.freeze({
      credentialId: credential.id,
      userId: credential.userId,
      poolId: credential.poolId,
      tenantId: this.tenantId,
    });
    return sharedServiceAccess(principal, scopeId, 'status')(action);
  }

  // -----------------------------------------------------------------------
  // Dispatch
  // -----------------------------------------------------------------------

  async execute<K extends FactoryOperatorToolName>(
    toolName: K,
    bearer: string | undefined,
    rawInput: unknown,
    correlationId: string,
  ): Promise<FactoryOperatorOutputs[K]> {
    return this.executeWithOperator(
      toolName,
      () => this.authenticate(bearer),
      typeof bearer === 'string' ? bearer.trim() : '',
      rawInput,
      correlationId,
    );
  }

  /**
   * Server-only onboarding seam for an authenticated portal adapter.
   * The adapter supplies a resolver that revalidates its session and returns the
   * associated current operator credential. Neither this resolver nor a claimed
   * principal can be supplied through the HTTP/MCP catalog.
   */
  executeAuthenticatedOperator<K extends FactoryAuthenticatedOperatorTool>(
    toolName: K,
    authenticate: AuthenticateFactoryOperator,
    rawInput: unknown,
    correlationId: string,
  ): Promise<FactoryOperatorOutputs[K]> {
    if (!(authenticatedRepositoryTools as readonly string[]).includes(toolName))
      throw new PostboxError('FORBIDDEN', 'authenticated repository operation required');
    return this.executeWithOperator(toolName, authenticate, '', rawInput, correlationId);
  }

  private async executeWithOperator<K extends FactoryOperatorToolName>(
    toolName: K,
    authenticate: AuthenticateFactoryOperator,
    token: string,
    rawInput: unknown,
    correlationId: string,
  ): Promise<FactoryOperatorOutputs[K]> {
    const tool = factoryOperatorCatalog.find((entry) => entry.name === toolName);
    if (!tool) throw new PostboxError('NOT_FOUND', 'unknown factory operator tool');
    // Authority precedes input validation so non-operators learn nothing about shapes.
    let subject: { id: string; userId: string; poolId: string | null } | undefined;
    const currentOperator = () => {
      if (this.services.config.listenerProfile !== 'shared')
        throw new PostboxError('UNAUTHENTICATED', 'current operator credential required');
      const current = resolveFactoryOperator(
        authenticate,
        this.services.config.shared!,
        this.clock.now(),
      );
      if (
        subject &&
        (current.id !== subject.id ||
          current.userId !== subject.userId ||
          current.poolId !== subject.poolId)
      )
        throw new PostboxError('FORBIDDEN', 'current operator authority required');
      subject ??= { id: current.id, userId: current.userId, poolId: current.poolId };
      return current;
    };
    const credential = currentOperator();
    // Secret-shaped correlation ids and inputs are refused before anything is dispatched,
    // audited or logged, so a denied request cannot contaminate the trail (SC-003).
    if (containsSecretValue(correlationId))
      throw new PostboxError('BAD_REQUEST', 'correlation id must not carry credential material');
    const correlation = sharedCorrelationId(correlationId) ?? newCorrelationId();
    const input = structuredClone(parseFactoryOperatorInput(toolName, rawInput));
    if (containsSecretField(input) || containsSecretValue(input))
      throw new PostboxError('BAD_REQUEST', 'request must not carry credential material');
    const result = await this.dispatch(
      toolName,
      credential,
      token,
      input,
      correlation,
      currentOperator,
    );
    this.validateOutput(tool, result);
    return result as FactoryOperatorOutputs[K];
  }

  private dispatch<K extends FactoryOperatorToolName>(
    toolName: K,
    credential: SharedCredential,
    token: string,
    input: FactoryOperatorInputs[K],
    correlation: string,
    authenticate: AuthenticateFactoryOperator,
  ): unknown {
    const context: FactoryAdapterContext = { correlationId: correlation };
    switch (toolName) {
      case 'factory_overview':
        return this.overview(credential);
      case 'factory_scopes_list':
        return { scopes: this.authorizedScopes(credential).map((scope) => this.scopeView(scope)) };
      case 'factory_repositories_list':
        return this.repositories.list(authenticate).then((repositories) => ({
          repositories: repositories.map((repository) => ({
            ...repository,
            scopes: repository.scopes.map((scope) => this.scopeView(scope)),
          })),
        }));
      case 'factory_repository_onboard': {
        const body = input as FactoryOperatorInputs['factory_repository_onboard'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'repository_onboard',
            targetType: 'scope',
            targetId: factoryRepositoryScopeId(body.repoScope),
            detail: { scopeId: factoryRepositoryScopeId(body.repoScope) },
          },
          async () =>
            this.scopeView(await this.repositories.onboard(authenticate, body, correlation)),
        );
      }
      case 'factory_scope_settings_update': {
        const body = input as FactoryOperatorInputs['factory_scope_settings_update'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'scope_settings_update',
            targetType: 'scope',
            targetId: body.scopeId,
            detail: { scopeId: body.scopeId },
          },
          async () =>
            this.scopeView(await this.repositories.updateSettings(authenticate, body, correlation)),
        );
      }
      case 'factory_repository_labels_list': {
        const body = input as FactoryOperatorInputs['factory_repository_labels_list'];
        return this.repositories.labels(authenticate, body.scopeId);
      }
      case 'factory_repository_label_ensure': {
        const body = input as FactoryOperatorInputs['factory_repository_label_ensure'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'repository_label_ensure',
            targetType: 'scope',
            targetId: body.scopeId,
            detail: { scopeId: body.scopeId },
          },
          () =>
            this.repositories.labels(authenticate, body.scopeId, {
              name: body.name,
              ...(body.color === undefined ? {} : { color: body.color }),
              ...(body.description === undefined ? {} : { description: body.description }),
            }),
        );
      }
      case 'factory_scope_upsert': {
        const body = input as FactoryOperatorInputs['factory_scope_upsert'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'scope_upsert',
            targetType: 'scope',
            targetId: body.scopeId,
            detail: { scopeId: body.scopeId },
          },
          () => this.scopePut(token, correlation, body),
        );
      }
      case 'factory_scope_disable': {
        const body = input as FactoryOperatorInputs['factory_scope_disable'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'scope_disable',
            targetType: 'scope',
            targetId: body.scopeId,
            detail: { scopeId: body.scopeId },
          },
          () => this.scopeDisable(credential, token, correlation, body),
        );
      }
      case 'factory_reconcile_now':
        return this.mutate(
          credential,
          correlation,
          { action: 'reconcile_now', targetType: 'integration', targetId: null, detail: {} },
          () => this.reconcileNow(credential, context),
        );
      case 'factory_invites_list':
        return this.invitesList(
          credential,
          token,
          input as FactoryOperatorInputs['factory_invites_list'],
        );
      case 'factory_invite_create': {
        const body = input as FactoryOperatorInputs['factory_invite_create'];
        const detail: AuditDetail = {};
        return this.mutate(
          credential,
          correlation,
          { action: 'invite_create', targetType: 'scope', targetId: null, detail },
          () => this.inviteCreate(credential, token, correlation, body, detail, authenticate),
        );
      }
      case 'factory_invite_revoke': {
        const body = input as FactoryOperatorInputs['factory_invite_revoke'];
        const detail: AuditDetail = {};
        return this.mutate(
          credential,
          correlation,
          { action: 'invite_revoke', targetType: 'invite', targetId: body.inviteId, detail },
          () => this.inviteRevoke(credential, token, body, detail),
        );
      }
      case 'factory_runners_list':
        return this.runnersList(credential, input as FactoryOperatorInputs['factory_runners_list']);
      case 'factory_runner_drain': {
        const body = input as FactoryOperatorInputs['factory_runner_drain'];
        const detail: AuditDetail = { draining: body.draining };
        return this.mutate(
          credential,
          correlation,
          { action: 'runner_drain', targetType: 'runner', targetId: body.nodeId, detail },
          () => this.runnerDrain(credential, body, detail),
        );
      }
      case 'factory_runner_revoke': {
        const body = input as FactoryOperatorInputs['factory_runner_revoke'];
        const detail: AuditDetail = {};
        return this.mutate(
          credential,
          correlation,
          { action: 'runner_revoke', targetType: 'runner', targetId: body.nodeId, detail },
          () => this.runnerRevoke(credential, token, body, detail),
        );
      }
      case 'factory_runs_list':
        return this.runsList(credential, input as FactoryOperatorInputs['factory_runs_list']);
      case 'factory_run_inspect':
        return this.runInspect(credential, input as FactoryOperatorInputs['factory_run_inspect']);
      case 'factory_run_control': {
        const body = input as FactoryOperatorInputs['factory_run_control'];
        const detail: AuditDetail = { action: body.action, scopeId: this.scopeIdOfRun(body.runId) };
        return this.mutate(
          credential,
          correlation,
          { action: 'run_control', targetType: 'run', targetId: body.runId, detail },
          () => this.runControl(credential, correlation, body),
        );
      }
      case 'factory_task_retry': {
        const body = input as FactoryOperatorInputs['factory_task_retry'];
        const detail: AuditDetail = { taskId: body.taskId, scopeId: this.scopeIdOfRun(body.runId) };
        return this.mutate(
          credential,
          correlation,
          { action: 'task_retry', targetType: 'run', targetId: body.runId, detail },
          () => this.taskRetry(credential, correlation, body),
        );
      }
      case 'factory_credentials_status':
        return this.credentialsStatus(context);
      case 'factory_key_set_status': {
        const body = input as FactoryOperatorInputs['factory_key_set_status'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'key_set_status',
            targetType: 'key',
            targetId: body.keyId,
            detail: { status: body.status },
          },
          () => this.keySetStatus(context, body),
        );
      }
      case 'factory_key_revoke': {
        const body = input as FactoryOperatorInputs['factory_key_revoke'];
        return this.mutate(
          credential,
          correlation,
          { action: 'key_revoke', targetType: 'key', targetId: body.keyId, detail: {} },
          () => this.keyRevoke(context, body),
        );
      }
      case 'factory_account_set_enabled': {
        const body = input as FactoryOperatorInputs['factory_account_set_enabled'];
        return this.mutate(
          credential,
          correlation,
          {
            action: 'account_set_enabled',
            targetType: 'account',
            targetId: body.accountId,
            detail: { enabled: body.enabled },
          },
          () => this.accountSetEnabled(context, body),
        );
      }
      case 'factory_audit_tail':
        return this.auditTail(credential, input as FactoryOperatorInputs['factory_audit_tail']);
      case 'factory_verification_recheck':
        return this.verificationRecheck(
          credential,
          token,
          correlation,
          input as FactoryOperatorInputs['factory_verification_recheck'],
        );
    }
  }

  private scopeIdOfRun(runId: string): string | undefined {
    return this.store.getSharedRun(this.tenantId, runId)?.scopeId;
  }

  /** Mutations are audited with their correlation id whether applied or denied. */
  private async mutate<T>(
    credential: SharedCredential,
    correlation: string,
    event: AuditWrite,
    action: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const result = await action();
      this.recordAudit('operator', event, 'applied', credential.userId, correlation);
      return result;
    } catch (error) {
      if (error instanceof PostboxError)
        this.recordAudit(
          'operator',
          event,
          'denied',
          credential.userId,
          correlation,
          error.code.toLowerCase(),
        );
      throw error;
    }
  }

  private recordAudit(
    source: AuditSource,
    event: AuditWrite,
    outcome: FactoryAuditEvent['outcome'],
    actorUserId: string,
    correlation: string,
    status?: string,
  ): void {
    // Defensive screening: identifiers that originate in requests are redacted before they
    // reach the trail or the log, so a denied request can neither contaminate the record
    // nor make factory_audit_tail fail output validation.
    const safe = (value: string) => redact(value, 128);
    const detail: AuditDetail = { ...event.detail, ...(status ? { status } : {}) };
    for (const key of ['scopeId', 'taskId'] as const)
      if (detail[key] !== undefined) detail[key] = safe(detail[key] as string);
    const targetId = event.targetId === null ? null : safe(event.targetId);
    const actor = safe(actorUserId);
    const trace = safe(correlation);
    this.audit.unshift({
      eventId: newId(),
      sequence: ++this.auditSequence,
      at: this.clock.now().toISOString(),
      source,
      action: event.action,
      targetType: event.targetType,
      targetId,
      actorUserId: actor,
      outcome,
      correlationId: trace,
      ...(Object.keys(detail).length ? { detail } : {}),
    });
    if (this.audit.length > MAX_AUDIT_EVENTS) this.audit.length = MAX_AUDIT_EVENTS;
    // The in-memory trail is bounded and process-lifetime; the structured log is the durable record.
    logger.info(
      {
        correlationId: trace,
        source,
        action: event.action,
        targetType: event.targetType,
        targetId,
        actorUserId: actor,
        outcome,
        ...detail,
      },
      'factory operator audit',
    );
  }

  /** Newest first; merges in-memory trail with durable sanitized verification_recheck records across authorized scopes. */
  private auditTail(
    credential: SharedCredential,
    input: FactoryOperatorInputs['factory_audit_tail'],
  ) {
    const authorized = this.authorizedScopeIds(credential);
    const byEventId = new Map<string, FactoryAuditEvent>();
    for (const event of this.audit) {
      if (!event.detail?.scopeId || authorized.has(event.detail.scopeId)) {
        byEventId.set(event.eventId, event);
      }
    }
    for (const { run, metadata } of this.sharedRuns()) {
      if (!authorized.has(metadata.scopeId)) continue;
      for (const record of this.store.listCrewRecords(this.tenantId, run.id)) {
        if (record.kind !== 'verification_recheck') continue;
        const candidate = record.payload?.auditEvent;
        if (
          !candidate ||
          !Value.Check(FactoryAuditEventSchema, candidate) ||
          containsSecretField(candidate) ||
          containsSecretValue(candidate)
        ) {
          continue;
        }
        if (candidate.detail?.scopeId !== metadata.scopeId) continue;
        if (!byEventId.has(candidate.eventId)) {
          byEventId.set(candidate.eventId, candidate);
        }
      }
    }
    const events = [...byEventId.values()].sort(
      (a, b) => b.at.localeCompare(a.at) || b.sequence - a.sequence,
    );
    return { events: events.slice(0, input.limit ?? 50).map((event) => ({ ...event })) };
  }

  /** Closed-schema, secret-field and secret-value guard: nothing invalid or leaky leaves the service. */
  private validateOutput(tool: FactoryOperatorTool, value: unknown): void {
    if (
      !Value.Check(tool.outputSchema, value) ||
      containsSecretField(value) ||
      containsSecretValue(value)
    )
      throw new PostboxError('INTERNAL', 'factory operator response failed validation');
  }

  // -----------------------------------------------------------------------
  // Overview
  // -----------------------------------------------------------------------

  private async overview(credential: SharedCredential): Promise<FactoryOverview> {
    const now = this.clock.now().getTime();
    const scopes = this.authorizedScopes(credential);
    const scopeIds = new Set(scopes.map((scope) => scope.scopeId));
    const runners = this.runnerViews(credential, undefined, now);
    const count = (state: FactoryRunner['state']) =>
      runners.filter((runner) => runner.state === state).length;
    const online = runners.filter((runner) => runner.state === 'online');
    let active = 0;
    let paused = 0;
    let needsHuman = 0;
    let starved = 0;
    for (const { run, metadata } of this.sharedRuns()) {
      if (!scopeIds.has(metadata.scopeId)) continue;
      const state = this.runState(run);
      const terminal = TERMINAL_RUN_STATES.has(state);
      // Both pause states count as paused: an operator/engine pause and a provider quota hold.
      const pausedState = state === 'paused' || state === 'paused_limit';
      if (pausedState) paused++;
      else if (!terminal) active++;
      const tasks = this.tasksOf(run);
      if (tasks.some((task) => task.state === 'needs_human')) needsHuman++;
      // Capability-starved: work is ready but no online, non-draining runner in the
      // scope can accept it (the same rule SharedService.eligible applies).
      if (
        !terminal &&
        !pausedState &&
        tasks.some(
          (task) => task.state === 'ready' && !this.canClaim(metadata, online, task, runners),
        )
      )
        starved++;
    }
    return {
      server: {
        version: this.version,
        uptimeSec: Math.max(0, Math.floor((now - this.startedAtMs) / 1_000)),
        listenerProfile: 'shared',
      },
      scopes: { total: scopes.length, enabled: scopes.filter((scope) => scope.enabled).length },
      runs: { active, paused, needsHuman, starved },
      runners: {
        online: count('online'),
        draining: count('draining'),
        offline: count('offline'),
        capabilities: [...new Set(online.flatMap((runner) => runner.capabilities ?? []))].sort(),
      },
      credentials: await this.credentialHealth(),
    };
  }

  /** Mirror of SharedService.eligible for a work invitation: an online worker in the scope whose capabilities cover the task label. */
  private canClaim(
    metadata: SharedRunRecord,
    online: FactoryRunner[],
    task: Task,
    runners: FactoryRunner[],
  ): boolean {
    const label = metadata.taskLabels[task.id];
    if (!label) return false;
    const capable = (runner: FactoryRunner) =>
      label.capabilities.every((capability) => (runner.capabilities ?? []).includes(capability));
    if (label.selectedMemberId) {
      const identity = metadata.memberIdentities.find((m) => m.memberId === label.selectedMemberId);
      if (!identity) return false;
      const selected = runners.find((runner) => runner.nodeId === identity.sessionId);
      return Boolean(selected && selected.state === 'online' && capable(selected));
    }
    return online.some(
      (runner) =>
        runner.scopeId === metadata.scopeId && runner.roles.includes('worker') && capable(runner),
    );
  }

  private async credentialHealth(): Promise<FactoryOverview['credentials']> {
    const adapter = this.options.credentialPool;
    const unavailable = { available: false, activeKeysByProvider: {}, activeAccountsByHarness: {} };
    if (!adapter) return unavailable;
    try {
      const context = { correlationId: 'overview' };
      const [keys, accounts] = await Promise.all([
        adapter.keys(context),
        adapter.accounts(context),
      ]);
      const countBy = (entries: string[]) =>
        entries.reduce<Record<string, number>>((counts, key) => {
          counts[key] = (counts[key] ?? 0) + 1;
          return counts;
        }, {});
      return {
        available: true,
        activeKeysByProvider: countBy(
          this.projectKeys(keys).flatMap((key) => (key.status === 'active' ? [key.provider] : [])),
        ),
        activeAccountsByHarness: countBy(
          this.projectAccounts(accounts).flatMap((account) =>
            account.enabled ? [account.harness] : [],
          ),
        ),
      };
    } catch {
      // Health must not fail because the vault is unreachable; report it as unavailable.
      return unavailable;
    }
  }

  // -----------------------------------------------------------------------
  // Scopes: authoritative path through SharedService.execute('scope_put')
  // -----------------------------------------------------------------------

  private scopeView(scope: SharedScopeRecord): FactoryScope {
    return {
      scopeId: scope.scopeId,
      integrationId: scope.integrationId,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
      owner: scope.owner,
      repository: scope.repository,
      repoScope: repoScopeOf(scope),
      eligibleLabel: scope.eligibleLabel,
      allowedPoolIds: [...scope.allowedPoolIds],
      plannerPoolIds: [...scope.plannerPoolIds],
      requiredChecks: [...scope.requiredChecks],
      maxConcurrent: scope.maxConcurrent,
      enabled: scope.enabled,
      acceptedDesignReceiptId: scope.acceptedDesignReceiptId,
      ...(scope.qaStage === undefined ? {} : { qaStage: scope.qaStage }),
      ...(scope.baseBranch === undefined ? {} : { baseBranch: scope.baseBranch }),
      ...(scope.coordinationMode === undefined ? {} : { coordinationMode: scope.coordinationMode }),
      ...(scope.pactTimeoutSeconds === undefined
        ? {}
        : { pactTimeoutSeconds: scope.pactTimeoutSeconds }),
      revision: scope.revision,
      createdAt: scope.createdAt,
      updatedAt: scope.updatedAt,
    };
  }

  /** Scope fields SharedService needs, taken verbatim from a stored record (issue gate preserved). */
  private scopeFields(
    scope: SharedScopeRecord,
  ): Omit<ScopeGate, 'contractVersion' | 'correlationId' | 'requestId' | 'expectedRevision'> {
    const gate = (scope as SharedScopeRecord & { strictIssueSections?: boolean })
      .strictIssueSections;
    return {
      scopeId: scope.scopeId,
      integrationId: scope.integrationId,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
      owner: scope.owner,
      repository: scope.repository,
      eligibleLabel: scope.eligibleLabel,
      allowedPoolIds: [...scope.allowedPoolIds],
      plannerPoolIds: [...scope.plannerPoolIds],
      requiredChecks: [...scope.requiredChecks],
      maxConcurrent: scope.maxConcurrent,
      enabled: scope.enabled,
      acceptedDesignReceiptId: scope.acceptedDesignReceiptId,
      ...(scope.qaStage === undefined ? {} : { qaStage: scope.qaStage }),
      ...(scope.baseBranch === undefined ? {} : { baseBranch: scope.baseBranch }),
      ...(scope.coordinationMode === undefined ? {} : { coordinationMode: scope.coordinationMode }),
      ...(scope.pactTimeoutSeconds === undefined
        ? {}
        : { pactTimeoutSeconds: scope.pactTimeoutSeconds }),
      ...(gate === undefined ? {} : { strictIssueSections: gate }),
      ...(scope.reviewIndependence === undefined
        ? {}
        : { reviewIndependence: scope.reviewIndependence }),
      ...(scope.evidenceOnlyPolicy === undefined
        ? {}
        : { evidenceOnlyPolicy: structuredClone(scope.evidenceOnlyPolicy) }),
      ...(scope.verificationPolicy === undefined
        ? {}
        : { verificationPolicy: structuredClone(scope.verificationPolicy) }),
    };
  }

  /** SharedService verifies repository identity, enforces scope authority, replays requestId and checks the revision before anything commits. */
  private async scopePut(
    token: string,
    correlation: string,
    input: FactoryOperatorInputs['factory_scope_upsert'],
  ): Promise<FactoryScope> {
    const fields = without(input, 'correlationId', 'requestId', 'expectedRevision');
    const scopeInput: ScopeGate = {
      ...fields,
      contractVersion: '1.0',
      correlationId: correlation,
      requestId: input.requestId ?? newId(),
      expectedRevision: input.expectedRevision,
    };
    await this.services.shared!.upsertOperatorScope(token, scopeInput);
    return this.scopeView(this.store.getSharedScope(this.tenantId, input.scopeId)!);
  }

  private async scopeDisable(
    credential: SharedCredential,
    token: string,
    correlation: string,
    input: FactoryOperatorInputs['factory_scope_disable'],
  ): Promise<FactoryScope> {
    const scope = this.authorizeRead(credential, input.scopeId);
    if (input.expectedRevision !== undefined && input.expectedRevision !== scope.revision)
      throw new PostboxError('STALE_REVISION', 'scope revision changed');
    // Idempotent at the caller's expected revision.
    if (!scope.enabled) return this.scopeView(scope);
    const scopeInput: ScopeGate = {
      ...this.scopeFields(scope),
      contractVersion: '1.0',
      correlationId: correlation,
      requestId: input.requestId ?? newId(),
      enabled: false,
      expectedRevision: input.expectedRevision ?? scope.revision,
    };
    await this.services.shared!.execute('scope_put', token, scopeInput);
    return this.scopeView(this.store.getSharedScope(this.tenantId, input.scopeId)!);
  }

  // -----------------------------------------------------------------------
  // Reconciliation
  // -----------------------------------------------------------------------

  private async reconcileNow(
    credential: SharedCredential,
    context: FactoryAdapterContext,
  ): Promise<ReconcileSummary> {
    // Single flight: a second trigger while a sweep runs reports alreadyRunning.
    if (this.reconcileInFlight)
      return { alreadyRunning: true, scopesChecked: 0, issuesAdmitted: 0 };
    this.reconcileInFlight = true;
    try {
      let summary: ReconcileSummary;
      if (this.options.reconcileNow) {
        try {
          summary = await this.options.reconcileNow(context);
        } catch (error) {
          // The injected reconciler is foreign code: its message never travels, only its code.
          throw foreignError(
            error,
            'reconciliation sweep rejected the request',
            'reconciliation sweep unavailable',
          );
        }
      } else summary = await this.builtinSweep(credential);
      const bounded: ReconcileSummary = {
        alreadyRunning: summary.alreadyRunning === true,
        scopesChecked: boundedCount(summary.scopesChecked),
        issuesAdmitted: boundedCount(summary.issuesAdmitted),
      };
      this.recordAudit(
        'reconciler',
        {
          action: 'reconcile_sweep',
          targetType: 'integration',
          targetId: null,
          detail: { count: bounded.scopesChecked },
        },
        'applied',
        credential.userId,
        context.correlationId,
      );
      logger.info({ correlationId: context.correlationId, ...bounded }, 'factory reconcile sweep');
      return bounded;
    } finally {
      this.reconcileInFlight = false;
    }
  }

  /**
   * The built-in reconciler reports nothing, so counts are derived only from what it
   * actually touched. `runOnce()` leases each integration for one pass and records the
   * pass outcome on that lease, so a scope counts as checked only when its integration
   * lease was acquired during this sweep and the pass completed cleanly, or when the
   * pass was incomplete ('CONFLICT') but the scope's own scan record was changed by this
   * sweep and confirms it the way the reconciler computes `complete`. Any other recorded
   * error fails the scope outright: the lease carries the prior pass's watch records
   * forward, so they are history, not evidence. Anything skipped, deferred or failed is
   * reported as unavailable rather than folded into a success count. Issues admitted are the
   * shared runs whose ids are new since the sweep began. Without an automation
   * credential the sweep cannot run at all, which is reported, not fabricated.
   */
  private async builtinSweep(credential: SharedCredential): Promise<ReconcileSummary> {
    const shared = this.services.shared;
    const registry = this.services.config.shared;
    if (!shared || !registry)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'reconciler is not configured');
    if (!registry.automationCredentialFile)
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        'reconciler automation credential is not configured',
      );
    const enabled = this.authorizedScopes(credential).filter((scope) => scope.enabled);
    const before = new Map<string, string | undefined>();
    for (const integrationId of new Set(enabled.map((scope) => scope.integrationId)))
      before.set(
        integrationId,
        this.store.getSharedReconcileLease(this.tenantId, integrationId)?.holder,
      );
    // Admissions are new run ids: a timestamp comparison would re-count runs created in
    // the same millisecond, and a frozen test clock makes every run look new.
    const beforeRunIds = new Set(this.store.listCrewRuns(this.tenantId).map((run) => run.id));
    // withLease spreads the prior lease's watch records into the lease it mints, so a
    // record's content alone never proves this sweep touched the scope: compare across.
    const beforeWatch = new Map<string, string | undefined>();
    for (const scope of enabled)
      beforeWatch.set(
        scope.scopeId,
        watchFingerprint(
          this.store.getSharedReconcileLease(this.tenantId, scope.integrationId)?.watch?.[
            scope.scopeId
          ],
        ),
      );
    await shared.webhooks.runOnce();
    const confirmed = new Set<string>();
    const failed = new Map<string, Set<string>>();
    const unconfirmed: string[] = [];
    for (const scope of enabled) {
      const lease = this.store.getSharedReconcileLease(this.tenantId, scope.integrationId);
      // withLease mints a fresh holder per pass; an untouched lease means the integration was skipped or deferred.
      if (!lease || lease.holder === before.get(scope.integrationId)) {
        unconfirmed.push(scope.scopeId);
        continue;
      }
      if (!lease.lastError) {
        confirmed.add(scope.scopeId);
        continue;
      }
      // Any other recorded error means this pass failed before or during discovery (no
      // automation credential, a GitHub failure, lost leadership...). Whatever the spread
      // watch records say, they are history: this sweep checked nothing it can vouch for.
      if (lease.lastError !== 'CONFLICT') {
        failed.set(lease.lastError, (failed.get(lease.lastError) ?? new Set()).add(scope.scopeId));
        continue;
      }
      // 'CONFLICT' means the pass was incomplete (a scope skipped, discovery unfinished or
      // admissions still pending), so the integration lease proves nothing on its own. Only
      // the scope's own scan record can, and only when this sweep changed it and it mirrors
      // the reconciler's `complete`; an unchanged record was spread from the prior lease.
      const watch = lease.watch?.[scope.scopeId];
      if (
        watchFingerprint(watch) !== beforeWatch.get(scope.scopeId) &&
        watch?.scanComplete &&
        !watch.pending.length &&
        !watch.lastError &&
        !watch.configurationConflict &&
        !watch.unavailable
      ) {
        confirmed.add(scope.scopeId);
        continue;
      }
      unconfirmed.push(scope.scopeId);
    }
    if (failed.size) {
      // Error codes only: lease text never reaches an operator transcript.
      const detail = [...failed]
        .map(([code, scopeIds]) => `${code} (${scopeIds.size})`)
        .sort()
        .join(', ');
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        `reconciliation sweep incomplete: ${enabled.length - confirmed.size} of ${enabled.length} scope(s) not confirmed (${detail})`,
      );
    }
    if (unconfirmed.length)
      throw new PostboxError(
        'EXTERNAL_UNAVAILABLE',
        `reconciliation sweep incomplete: ${unconfirmed.length} of ${enabled.length} scope(s) not confirmed (incomplete discovery)`,
      );
    const enabledIds = new Set(enabled.map((scope) => scope.scopeId));
    const issuesAdmitted = this.store.listCrewRuns(this.tenantId).filter((run) => {
      const metadata = this.store.getSharedRun(this.tenantId, run.id);
      return (
        !beforeRunIds.has(run.id) && metadata !== undefined && enabledIds.has(metadata.scopeId)
      );
    }).length;
    return { alreadyRunning: false, scopesChecked: confirmed.size, issuesAdmitted };
  }

  // -----------------------------------------------------------------------
  // Invites: minted by the same authority that redeems them
  // -----------------------------------------------------------------------

  private requireInvites(): FactoryInviteAdapter {
    if (!this.invites)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'invite authority is not configured');
    return this.invites;
  }

  private inviteStatus(invite: FactoryInvite, now: number): FactoryInvite['status'] {
    if (invite.revokedAt !== null) return 'revoked';
    if (invite.usedCount >= invite.maxUses) return 'exhausted';
    return Date.parse(invite.expiresAt) <= now ? 'expired' : 'active';
  }

  /** Resolve the scope an invite targets; it must be unique, enabled and inside the operator's authority. */
  private inviteScope(
    credential: SharedCredential,
    selector: { repoScope?: string; scopeId?: string },
  ): SharedScopeRecord {
    let scope: SharedScopeRecord;
    if (selector.scopeId !== undefined) scope = this.authorizeRead(credential, selector.scopeId);
    else {
      const wanted = (selector.repoScope ?? '').toLowerCase();
      const matches = this.authorizedScopes(credential).filter((s) => repoScopeOf(s) === wanted);
      if (!matches.length) throw new PostboxError('NOT_FOUND', 'scope not found');
      if (matches.length > 1)
        throw new PostboxError('CONFLICT', 'repository matches multiple scopes');
      scope = matches[0]!;
    }
    if (!scope.enabled) throw new PostboxError('CONFLICT', 'scope is disabled');
    return scope;
  }

  private async invitesList(
    credential: SharedCredential,
    token: string,
    input: FactoryOperatorInputs['factory_invites_list'],
  ): Promise<FactoryOperatorOutputs['factory_invites_list']> {
    const authority = this.requireInvites();
    const authorized = this.authorizedScopeIds(credential);
    if (input.scopeId !== undefined) this.authorizeRead(credential, input.scopeId);
    const now = this.clock.now().getTime();
    const invites = await authority.list(token, {
      scopeId: input.scopeId,
      includeRevoked: input.includeRevoked,
    });
    return {
      invites: invites
        .filter((invite) => authorized.has(invite.scopeId))
        .map((invite) => ({ ...invite, status: this.inviteStatus(invite, now) }))
        .sort(
          (a, b) => b.createdAt.localeCompare(a.createdAt) || a.inviteId.localeCompare(b.inviteId),
        ),
    };
  }

  private async inviteCreate(
    credential: SharedCredential,
    token: string,
    correlation: string,
    input: FactoryOperatorInputs['factory_invite_create'],
    detail: AuditDetail,
    authenticate: AuthenticateFactoryOperator,
  ): Promise<FactoryOperatorOutputs['factory_invite_create']> {
    // Same rule as pool-invites.ts: QA is granted through allowedRoles, never as a tag.
    if (input.allowedCapabilities?.includes('qa'))
      throw new PostboxError(
        'INVALID_BODY',
        'qa capability is controlled by allowedRoles, not allowedCapabilities',
      );
    const scope = this.inviteScope(credential, input);
    detail.scopeId = scope.scopeId;
    const request = {
      correlationId: correlation,
      repoScope: repoScopeOf(scope),
      allowedRoles: [...input.allowedRoles],
      ...(input.allowedCapabilities === undefined
        ? {}
        : { allowedCapabilities: [...input.allowedCapabilities] }),
      ...(input.maxSlotsCeiling === undefined ? {} : { maxSlotsCeiling: input.maxSlotsCeiling }),
      ...(input.ttlSeconds === undefined ? {} : { expiresInSeconds: input.ttlSeconds }),
      ...(input.maxUses === undefined ? {} : { maxUses: input.maxUses }),
    };
    const authority = this.requireInvites();
    if (!token && !authority.createAuthenticatedOperator)
      throw new PostboxError(
        'UNSUPPORTED_CAPABILITY',
        'authenticated invite minting is unavailable',
      );
    const created = token
      ? await authority.create(token, request)
      : await authority.createAuthenticatedOperator!(authenticate, request);
    // The redemption authority owns the code; only its hash lives in pool storage.
    const invite: FactoryInvite = {
      ...without(created.invite, 'tenantId', 'codeHash'),
      scopeId: scope.scopeId,
      status: 'active',
    };
    // Both arguments come from the redemption authority; request data and the
    // informational coordinator URL cannot redirect a runner's join command.
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
    const coordinatorOrigin = new URL(created.inviteUrl).origin;
    return {
      inviteCode: created.inviteCode,
      inviteUrl: created.inviteUrl,
      installCommand: created.installCommand,
      joinCommand: `postbox join ${shellQuote(coordinatorOrigin)} --invite ${shellQuote(created.inviteCode)}`,
      invite,
    };
  }

  private async inviteRevoke(
    credential: SharedCredential,
    token: string,
    input: FactoryOperatorInputs['factory_invite_revoke'],
    detail: AuditDetail,
  ): Promise<FactoryInvite> {
    const authority = this.requireInvites();
    // Authority precedes the mutation: an invite the operator can see is checked here first.
    const existing = (await authority.list(token, { includeRevoked: true })).find(
      (invite) => invite.inviteId === input.inviteId,
    );
    if (existing) {
      this.authorizeRead(credential, existing.scopeId);
      detail.scopeId = existing.scopeId;
    }
    // An invite hidden by the authority's own scope filter is refused by the authority
    // before anything mutates (the real pool: 404 unknown, 403 unauthorized), which keeps
    // a cross-scope attempt a FORBIDDEN like runs and runners, not a false NOT_FOUND.
    const revoked = await authority.revoke(token, input.inviteId);
    this.authorizeRead(credential, revoked.scopeId);
    detail.scopeId = revoked.scopeId;
    return { ...revoked, status: this.inviteStatus(revoked, this.clock.now().getTime()) };
  }

  // -----------------------------------------------------------------------
  // Runners
  // -----------------------------------------------------------------------

  /** Fenced sessions were superseded or revoked and are no longer runners. */
  private requireSession(credential: SharedCredential, nodeId: string): DrainableSession {
    const session = this.store.getSharedSession(this.tenantId, nodeId) as
      DrainableSession | undefined;
    if (!session || session.status === 'fenced')
      throw new PostboxError('NOT_FOUND', 'runner not found');
    this.authorizeRead(credential, session.scopeId);
    return session;
  }

  private activeAssignments(scopeIds: ReadonlySet<string>): Map<string, SlotAssignment[]> {
    const index = new Map<string, SlotAssignment[]>();
    if (!scopeIds.size) return index;
    const store = this.store as Store & {
      listSharedRunsByScope?(tenantId: string, scopeId: string): SharedRunRecord[];
    };
    const runs = store.listSharedRunsByScope
      ? [...scopeIds]
          .flatMap((scopeId) => store.listSharedRunsByScope!(this.tenantId, scopeId))
          // Keep the tenant-wide query's run ordering when combining scopes.
          .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
      : store.listSharedRuns(this.tenantId);
    for (const metadata of runs) {
      if (!scopeIds.has(metadata.scopeId)) continue;
      const live = (metadata.coordination?.assignments ?? []).filter(
        (assignment) => assignment.state === 'active' || assignment.state === 'suspect',
      );
      // Settled terminal runs have no live slots. Do not discard live assignments
      // solely because a run has already reached done, stopped, or failed.
      if (!live.length) continue;
      for (const assignment of live) {
        const list = index.get(assignment.sessionId) ?? [];
        list.push({
          runId: assignment.runId,
          taskId: assignment.taskId ?? null,
          role:
            assignment.kind === 'review'
              ? 'reviewer'
              : assignment.kind === 'planning'
                ? 'planner'
                : 'worker',
        });
        index.set(assignment.sessionId, list);
      }
    }
    return index;
  }

  private quotaStates(session: SharedSessionRecord): QuotaWindowState[] {
    return this.store.listSlotQuotaStates(this.tenantId, session.sessionId).flatMap((quota) => {
      const updatedAt = isoTimestamp(quota.updatedAt);
      if (!updatedAt) return [];
      return [
        {
          provider: quota.provider,
          state: quota.state,
          utilizationPct: Number.isFinite(quota.utilizationPct) ? quota.utilizationPct : null,
          resetsAt: isoTimestamp(quota.resetsAt),
          reason: quota.reason ? redact(quota.reason, 1024) : null,
          updatedAt,
        },
      ];
    });
  }

  private runnerViews(
    credential: SharedCredential,
    scopeId: string | undefined,
    now: number,
  ): FactoryRunner[] {
    const authorized = this.authorizedScopeIds(credential);
    const scopeIds =
      scopeId === undefined ? authorized : new Set(authorized.has(scopeId) ? [scopeId] : []);
    if (!scopeIds.size) return [];
    const assignments = this.activeAssignments(scopeIds);
    // Session listing scans the tenant, so fetch once even when several scopes are authorized.
    return this.store
      .listSharedSessions(this.tenantId, scopeId)
      .filter((session) => session.status !== 'fenced' && scopeIds.has(session.scopeId))
      .map((session) =>
        this.runnerView(session as DrainableSession, assignments.get(session.sessionId) ?? [], now),
      )
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  private runnerView(
    session: DrainableSession,
    slots: SlotAssignment[],
    now: number,
  ): FactoryRunner {
    const expiresAt = Date.parse(session.expiresAt);
    const expired = Number.isFinite(expiresAt) && expiresAt <= now;
    const draining = session.draining === true;
    // While draining, report the capabilities the host will offer again once undrained.
    const capabilities = draining
      ? (session.drainCapabilities ?? session.capabilities)
      : session.capabilities;
    const quotaStates = this.quotaStates(session);
    const quotaPaused = quotaStates.some(
      (quota) => quota.provider === session.provider && quota.state === 'paused_limit',
    );
    const state: FactoryRunner['state'] = expired
      ? 'offline'
      : draining
        ? 'draining'
        : session.status === 'suspect'
          ? 'suspect'
          : quotaPaused
            ? 'paused_limit'
            : 'online';
    const roles = [...new Set(session.roles.map((role) => normalizeSharedRole(role)))];
    // A QA-only pool session carries `qa` as a capability rather than a role.
    if (!roles.length) roles.push(session.capabilities.includes('qa') ? 'qa' : 'worker');
    const active = slots.slice(0, 32);
    return {
      nodeId: session.sessionId,
      scopeId: session.scopeId,
      hostId: session.hostId,
      hostLabel: clamp(session.hostId, 128),
      githubLogin: null,
      providers: [providerDriver(session.provider)],
      roles,
      ...(capabilities.length ? { capabilities: capabilities.slice(0, 64) } : {}),
      busySlots: active.length,
      // While draining the stored ceiling is 0; report the slots the host offers again once undrained.
      maxSlots: draining ? (session.drainMaxConcurrent ?? 1) : session.maxConcurrent,
      ramAvailableMb: null,
      state,
      draining,
      quotaStates,
      activeAssignments: active,
      lastHeartbeatAt: session.updatedAt,
    };
  }

  private runnersList(
    credential: SharedCredential,
    input: FactoryOperatorInputs['factory_runners_list'],
  ) {
    if (input.scopeId !== undefined) this.authorizeRead(credential, input.scopeId);
    return { runners: this.runnerViews(credential, input.scopeId, this.clock.now().getTime()) };
  }

  /**
   * Drain is enforced by SharedService itself, never by a flag only this service
   * reads: parking capabilities (minus `qa`) makes `eligible()` reject, and `inbox`
   * withhold, capped work and review invitations, while the 0 slot ceiling makes
   * `chooseWorkspace()` refuse every remaining claim kind. `currentAssignment` — which
   * only needs roles and workspaces — keeps renewing active leases. Undrain restores
   * both fields. A restarted host registers a new session, so a drain is per session.
   */
  private runnerDrain(
    credential: SharedCredential,
    input: FactoryOperatorInputs['factory_runner_drain'],
    detail: AuditDetail,
  ): FactoryRunner {
    const session = this.requireSession(credential, input.nodeId);
    detail.scopeId = session.scopeId;
    const now = this.clock.now().toISOString();
    if (input.draining) {
      if (session.draining !== true)
        this.store.putSharedSession({
          ...session,
          capabilities: session.capabilities.filter((capability) => capability === 'qa'),
          maxConcurrent: 0,
          draining: true,
          drainCapabilities: [...session.capabilities],
          drainMaxConcurrent: session.maxConcurrent > 0 ? session.maxConcurrent : 1,
          updatedAt: now,
        } as DrainableSession);
    } else if (session.draining === true) {
      const restored: DrainableSession = {
        ...session,
        capabilities: session.drainCapabilities ?? session.capabilities,
        maxConcurrent: session.drainMaxConcurrent ?? session.maxConcurrent,
        updatedAt: now,
      };
      Reflect.deleteProperty(restored, 'draining');
      Reflect.deleteProperty(restored, 'drainCapabilities');
      Reflect.deleteProperty(restored, 'drainMaxConcurrent');
      this.store.putSharedSession(restored);
    }
    const current = this.store.getSharedSession(
      this.tenantId,
      session.sessionId,
    ) as DrainableSession;
    return this.runnerView(
      current,
      this.activeAssignments(new Set([session.scopeId])).get(session.sessionId) ?? [],
      this.clock.now().getTime(),
    );
  }

  private runnerRevoke(
    credential: SharedCredential,
    token: string,
    input: FactoryOperatorInputs['factory_runner_revoke'],
    detail: AuditDetail,
  ): FactoryOperatorOutputs['factory_runner_revoke'] {
    const session = this.requireSession(credential, input.nodeId);
    detail.scopeId = session.scopeId;
    const now = this.clock.now().toISOString();
    const registry = this.services.config.shared;
    this.store.transaction(() => {
      // Fencing is durable: every later claim or heartbeat fails STALE_ASSIGNMENT.
      this.store.putSharedSession({ ...session, status: 'fenced', updatedAt: now });
      // The runner's credential (never the operator's own) is revoked too. When the
      // invite authority owns the credential store, the revocation is persisted there
      // in the same commit so a restart cannot resurrect it; otherwise the registry
      // entry SharedService authenticates against is marked in place.
      if (session.credentialId !== credential.id) {
        if (this.runnerCredentials)
          this.runnerCredentials.revokeRunnerCredential(token, session.credentialId, now);
        else {
          const runnerCredential = registry?.credentials.find(
            (entry) => entry.id === session.credentialId,
          );
          if (runnerCredential) runnerCredential.revokedAt = now;
        }
      }
    });
    return { nodeId: session.sessionId, revokedAt: now };
  }

  // -----------------------------------------------------------------------
  // Runs and tasks
  // -----------------------------------------------------------------------

  private sharedRuns(): SharedRun[] {
    return this.store.listCrewRuns(this.tenantId).flatMap((run) => {
      const metadata = this.store.getSharedRun(this.tenantId, run.id);
      return metadata ? [{ run, metadata }] : [];
    });
  }

  /** Mission Control's derived state: a quota pause reads as `paused_limit`. */
  private runState(run: CrewRun): FactoryRunSummary['state'] {
    return run.state === 'paused' &&
      ['provider_quota_hold', 'quota_hibernating'].includes(String(run.summary?.reason))
      ? 'paused_limit'
      : run.state;
  }

  private requireSharedRun(credential: SharedCredential, runId: string): SharedRun {
    const run = this.store.getCrewRun(this.tenantId, runId);
    const metadata = run ? this.store.getSharedRun(this.tenantId, run.id) : undefined;
    if (!run || !metadata) throw new PostboxError('NOT_FOUND', 'run not found');
    this.authorizeRead(credential, metadata.scopeId);
    return { run, metadata };
  }

  private tasksOf(run: CrewRun): Task[] {
    return this.store.listTasks(run.id).filter((task) => task.tenantId === run.tenantId);
  }

  private reviewsOf(run: CrewRun): Map<string, Review[]> {
    const byTask = new Map<string, Review[]>();
    for (const review of this.store.listReviewsForRun(run.id)) {
      if (review.tenantId !== run.tenantId || review.crewRunId !== run.id) continue;
      const list = byTask.get(review.taskId) ?? [];
      list.push(review);
      byTask.set(review.taskId, list);
    }
    return byTask;
  }

  /** Shared runs are accepted through SharedService's own acceptance rule. */
  private accepted(
    metadata: SharedRunRecord,
    scope: SharedScopeRecord | undefined,
    task: Task,
    reviews: Review[],
  ): boolean {
    return scope && this.services.shared
      ? this.services.shared.missionControlAccepted(metadata, scope, task, reviews)
      : isCurrentAttemptShipped(task, reviews);
  }

  private questionBlocks(metadata: SharedRunRecord, taskId?: string): boolean {
    return (metadata.questions ?? []).some(
      (question) => question.status === 'open' && (!question.taskId || question.taskId === taskId),
    );
  }

  private hasOpenPactQuestion(metadata: SharedRunRecord): boolean {
    return Object.keys(metadata.pactQuestions ?? {}).some(
      (pactId) =>
        this.store.getCrossCrewPact(this.tenantId, metadata.scopeId, pactId)?.state === 'escalated',
    );
  }

  /** Coordination requests that still need a decision and the tasks they affect (mirrors Mission Control's pending set). */
  private pendingRequests(run: CrewRun): Array<{ affectedTaskIds: string[] }> {
    return this.store
      .listCrewRecords(this.tenantId, run.id)
      .filter((record) => record.kind === 'request')
      .filter(
        (record) =>
          record.result.status === 'needs_decision' ||
          (record.payload.shared === true && record.result.state === 'pending'),
      )
      .map((record) => ({
        affectedTaskIds: Array.isArray(record.payload.affectedTaskIds)
          ? (record.payload.affectedTaskIds as string[])
          : [],
      }));
  }

  /** Mirror of SharedService.prerequisites for work invitations. */
  private prerequisitesMet(
    metadata: SharedRunRecord,
    run: CrewRun,
    scope: SharedScopeRecord,
    task: Task,
    tasks: Task[],
  ): boolean {
    if (this.questionBlocks(metadata, task.id)) return false;
    if (this.pendingRequests(run).some((request) => request.affectedTaskIds.includes(task.id)))
      return false;
    const label = metadata.taskLabels[task.id];
    const dependencies = label?.integration
      ? tasks.filter((other) => other.id !== task.id).map((other) => other.id)
      : task.dependsOn;
    return dependencies.every((id) => {
      const dependency = tasks.find((item) => item.id === id);
      return (
        dependency !== undefined &&
        this.accepted(metadata, scope, dependency, this.store.listReviewsForTask(id))
      );
    });
  }

  private runFacts(run: CrewRun, metadata: SharedRunRecord, now: number) {
    const tasks = this.tasksOf(run);
    const scope = this.store.getSharedScope(this.tenantId, metadata.scopeId);
    const reviews = this.reviewsOf(run);
    const shipped = new Set(
      tasks
        .filter((task) => this.accepted(metadata, scope, task, reviews.get(task.id) ?? []))
        .map((task) => task.id),
    );
    const stageOf = (task: Task): PipelineStage =>
      shipped.has(task.id)
        ? 'delivered'
        : task.state === 'completed'
          ? 'in_review'
          : isWorking(task)
            ? 'in_dev'
            : 'queued';
    const waves = topologicalWaves(tasks);
    const remaining = tasks.filter((task) => stageOf(task) !== 'delivered');
    const currentWave = remaining.length
      ? Math.min(...remaining.map((task) => waves.get(task.id) ?? 1))
      : Math.max(0, ...waves.values());
    const next = remaining.find((task) => (waves.get(task.id) ?? 1) === currentWave);
    const state = this.runState(run);
    // The shared record is the authority SharedService writes; derived values only fill gaps.
    const stage: PipelineStage = STAGES.has(metadata.stage as string)
      ? (metadata.stage as PipelineStage)
      : next
        ? stageOf(next)
        : tasks.length
          ? 'delivered'
          : state === 'done'
            ? 'delivered'
            : 'clarifying';
    const reason = String(run.summary?.reason ?? '');
    const needsHumanTasks = tasks.filter((task) => task.state === 'needs_human').length;
    const ownerNeeded =
      typeof metadata.ownerNeeded === 'boolean'
        ? metadata.ownerNeeded
        : typeof run.summary?.ownerNeeded === 'boolean'
          ? run.summary.ownerNeeded
          : needsHumanTasks > 0 ||
            this.questionBlocks(metadata) ||
            ['owner_decision', 'intake_gate', 'needs_decision'].includes(reason);
    const acknowledged =
      run.summary?.acknowledged === true || typeof run.summary?.acknowledgedAt === 'string';
    const failedTasks = tasks.filter((task) => task.state === 'failed').length;
    const executionHold =
      !TERMINAL_RUN_STATES.has(state) && (failedTasks > 0 || requiresLeaseRecovery(metadata));
    const bucket: FactoryRunSummary['bucket'] =
      state === 'paused' || executionHold
        ? 'needs_attention'
        : state === 'failed'
          ? acknowledged
            ? 'history'
            : 'needs_attention'
          : TERMINAL_RUN_STATES.has(state)
            ? Date.parse(run.updatedAt) >= now - DAY_MS
              ? 'recent_completed'
              : 'history'
            : 'active';
    const waitReason: FactoryRunSummary['waitReason'] =
      state === 'paused_limit'
        ? 'quota_hibernating'
        : executionHold
          ? 'waiting_on_operator_triage'
          : WAIT_REASONS.has(metadata.waitReason as string)
            ? (metadata.waitReason as FactoryRunSummary['waitReason'])
            : ownerNeeded
              ? 'waiting_on_github_author'
              : state === 'paused'
                ? 'waiting_on_operator_triage'
                : state === 'planning'
                  ? 'waiting_on_planner'
                  : 'none';
    return {
      tasks,
      state,
      stage,
      ownerNeeded,
      bucket,
      waitReason,
      counts: {
        totalTasks: tasks.length,
        shippedTasks: shipped.size,
        activeTasks: tasks.filter((task) => ['in_dev', 'in_review'].includes(stageOf(task))).length,
        blockedTasks: tasks.filter((task) => ['blocked', 'needs_human'].includes(task.state))
          .length,
        needsAuthorTasks: ownerNeeded ? needsHumanTasks : 0,
        needsTriageTasks: failedTasks + (ownerNeeded ? 0 : needsHumanTasks),
      },
    };
  }

  private runSummary(
    run: CrewRun,
    metadata: SharedRunRecord,
    now: number,
    facts = this.runFacts(run, metadata, now),
  ): FactoryRunSummary {
    return {
      runId: run.id,
      scopeId: metadata.scopeId,
      title: redact(deriveRunTitle(run.brief, run.id), 512),
      state: facts.state,
      bucket: facts.bucket,
      stage: facts.stage,
      ownerNeeded: facts.ownerNeeded,
      waitReason: facts.waitReason,
      counts: facts.counts,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  private runsList(
    credential: SharedCredential,
    input: FactoryOperatorInputs['factory_runs_list'],
  ) {
    const authorized =
      input.scopeId !== undefined
        ? new Set([this.authorizeRead(credential, input.scopeId).scopeId])
        : this.authorizedScopeIds(credential);
    const now = this.clock.now().getTime();
    const runs = this.sharedRuns()
      .filter(({ metadata }) => authorized.has(metadata.scopeId))
      .map(({ run, metadata }) => this.runSummary(run, metadata, now))
      .filter((summary) => (input.state ? summary.state === input.state : true))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.runId.localeCompare(a.runId));
    return { runs: runs.slice(0, input.limit ?? 50) };
  }

  private runInspect(
    credential: SharedCredential,
    input: FactoryOperatorInputs['factory_run_inspect'],
  ): FactoryRunDetail {
    const now = this.clock.now().getTime();
    const { run, metadata } = this.requireSharedRun(credential, input.runId);
    const facts = this.runFacts(run, metadata, now);
    const tasks: FactoryTask[] = facts.tasks.map((task) => ({
      taskId: task.id,
      title: redact(
        metadata.taskLabels[task.id]?.title ?? deriveRunTitle(task.description, task.id),
        512,
      ),
      state: task.state,
      attempt: task.attempt,
      role: task.role === undefined ? null : clamp(task.role, 64),
      dependsOn: [...new Set(task.dependsOn)].slice(0, 500),
      updatedAt: task.updatedAt,
    }));
    return {
      ...this.runSummary(run, metadata, now, facts),
      brief: redact(run.brief, 262_144),
      tasks,
    };
  }

  private activity(
    run: CrewRun,
    kind: CrewActivityEvent['kind'],
    summary: string,
    credential: SharedCredential,
    correlation: string,
    taskId: string | null = null,
    detail: string | null = null,
  ): void {
    this.store.insertCrewActivity({
      id: this.nextActivityId(),
      tenantId: run.tenantId,
      crewRunId: run.id,
      kind,
      // No actor row exists for the shared operator; the trace lives in the detail.
      actorId: null,
      role: 'operator',
      taskId,
      summary,
      detail: detail ?? `factory operator ${credential.id} (correlation ${correlation})`,
      createdAt: this.clock.now().toISOString(),
    });
  }

  /** Cancel ends every live member and returns in-flight claims (SC-010). */
  private finishRunMembers(run: CrewRun, now: string): void {
    for (const member of this.store.listCrewMembers(run.id)) {
      this.store.releaseHeldReservationsByHolder(member.id, now);
      if (member.state !== 'finished' && member.state !== 'dead')
        this.store.updateCrewMember({ ...member, state: 'finished' });
    }
  }

  // Shared coordination records are the authority for invitations and leases;
  // the helpers below write exactly what SharedService's private helpers write.

  /** Mirror of SharedService.retireInvitation. */
  private retire(invitation: SharedInvitationRecord, reason: string): void {
    invitation.state = 'retired';
    invitation.retirementReason = reason;
    const delivery = this.store.getDeliveryForMessageAndRecipient(
      this.tenantId,
      invitation.messageId,
      invitation.mailboxActorId,
    );
    if (delivery?.state === 'pending') this.store.setDeliveryState(delivery.id, 'aged_out', null);
  }

  private retireActiveInvitations(metadata: SharedRunRecord, reason: string): number {
    const active = (metadata.coordination?.invitations ?? []).filter(
      (invitation) => invitation.state === 'active',
    );
    for (const invitation of active) this.retire(invitation, reason);
    return active.length;
  }

  /** Whether an unretired invitation of this kind targets exactly this task attempt. */
  private hasInvitation(
    metadata: SharedRunRecord,
    kind: 'work' | 'review' | 'qa',
    taskId: string,
    attempt: number,
  ): boolean {
    return (metadata.coordination?.invitations ?? []).some(
      (invitation) =>
        invitation.kind === kind &&
        invitation.state !== 'retired' &&
        invitation.taskId === taskId &&
        invitation.attempt === attempt,
    );
  }

  /** Mirror of SharedService.fenceAssignment: release capacity, dead member, quarantine the unconfirmed workspace. */
  private fenceAssignments(metadata: SharedRunRecord, reason: string, at: string): number {
    const coordination = metadata.coordination;
    if (!coordination) return 0;
    let fenced = 0;
    for (const assignment of coordination.assignments) {
      if (assignment.state !== 'active' && assignment.state !== 'suspect') continue;
      assignment.state = 'fenced';
      assignment.updatedAt = at;
      const member = this.store.getCrewMember(this.tenantId, assignment.memberId);
      if (member)
        this.store.updateCrewMember({ ...member, state: 'dead', currentActivity: reason });
      const invitation = coordination.invitations.find(
        (i) => i.messageId === assignment.invitationMessageId,
      );
      if (invitation && invitation.state !== 'retired') this.retire(invitation, reason);
      const quarantine = coordination.quarantines.find(
        (q) => q.assignmentId === assignment.assignmentId,
      );
      if (quarantine) quarantine.reason = reason;
      else
        coordination.quarantines.push({
          assignmentId: assignment.assignmentId,
          scopeId: assignment.scopeId,
          poolId: assignment.poolId,
          hostId: assignment.hostId,
          workspaceId: assignment.workspaceId,
          reason,
        });
      fenced++;
    }
    return fenced;
  }

  /** Wake every session in the scope after commit, exactly like SharedService.notify. */
  private notify(scopeId: string): void {
    this.store.afterCommit(() => {
      for (const session of this.store.listSharedSessions(this.tenantId, scopeId))
        this.services.wakeup.signal(session.actorId);
    });
  }

  private discoveryMailbox(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    role: 'worker' | 'reviewer' | 'qa',
  ): string {
    return this.authorized(credential, scope.scopeId, () =>
      this.services.actors.register(this.tenantId, {
        displayName: `shared ${role} discovery`,
        kind: 'agent',
      }),
    ).id;
  }

  /** Mirror of SharedService.publishInvitation for planning, work, review and QA invitations. */
  private publishInvitation(
    credential: SharedCredential,
    run: CrewRun,
    metadata: SharedRunRecord,
    scope: SharedScopeRecord,
    kind: 'planning' | 'work' | 'review' | 'qa',
    task: Task | undefined,
    correlation: string,
    extra: Record<string, unknown> = {},
  ): boolean {
    const coordination = metadata.coordination;
    if (!coordination) return false;
    const role =
      kind === 'planning'
        ? 'planner'
        : kind === 'review'
          ? 'reviewer'
          : kind === 'qa'
            ? 'qa'
            : 'worker';
    const outcome =
      task &&
      coordination.outcomes.find(
        (o) => o.taskId === task.id && o.attempt === task.attempt && o.outcome === 'completed',
      );
    // A QA round targets the integrated attempt SharedService recorded; work and review
    // invitations target a task attempt (review needs the completed outcome's digests).
    const target = ((): Record<string, unknown> | undefined => {
      if (kind === 'planning') return { planningAttempt: metadata.planningAttempt };
      if (kind === 'qa')
        return metadata.qaAttempt === undefined || !metadata.reviewedIntegrationSha
          ? undefined
          : {
              attempt: metadata.qaAttempt,
              reviewedIntegrationSha: metadata.reviewedIntegrationSha,
            };
      if (!task) return undefined;
      if (kind === 'review')
        return outcome?.sourceDigest
          ? {
              taskId: task.id,
              attempt: task.attempt,
              sourceDigest: outcome.sourceDigest,
              checksDigest: outcome.checksDigest,
            }
          : undefined;
      return { taskId: task.id, attempt: task.attempt };
    })();
    if (!target) return false;
    if (
      coordination.invitations.some(
        (invitation) =>
          invitation.kind === kind &&
          invitation.state !== 'retired' &&
          Object.entries(target).every(
            ([key, value]) => invitation[key as keyof SharedInvitationRecord] === value,
          ),
      )
    )
      return false;
    if (role !== 'planner' && !scope.mailboxes?.[role]) {
      scope.mailboxes ??= {
        worker: this.discoveryMailbox(credential, scope, 'worker'),
        reviewer: this.discoveryMailbox(credential, scope, 'reviewer'),
      };
      if (role === 'qa') scope.mailboxes.qa = this.discoveryMailbox(credential, scope, 'qa');
      this.store.putSharedScope(scope);
    }
    const actorId = role === 'planner' ? coordination.coordinatorActorId : scope.mailboxes![role]!;
    const label = task ? metadata.taskLabels[task.id] : undefined;
    const title =
      kind === 'planning'
        ? 'Scoped planning'
        : kind === 'qa'
          ? 'Verify integrated run'
          : (task && (label?.title ?? redact(deriveRunTitle(task.description, task.id), 160))) ||
            '';
    // SharedService's `inbox` forwards only `summary` to a runner, so operator guidance
    // for a retried attempt travels there (guidance first, so a long note is not cut off).
    const payload: Record<string, unknown> = { ...extra };
    const guidance = typeof payload.guidance === 'string' ? payload.guidance : '';
    Reflect.deleteProperty(payload, 'guidance');
    const body = {
      scopeId: scope.scopeId,
      runId: run.id,
      kind:
        kind === 'planning'
          ? 'planning_request'
          : kind === 'qa'
            ? 'qa_available'
            : kind === 'review'
              ? 'review_available'
              : 'work_available',
      summary: guidance ? clamp(`Operator guidance: ${guidance}\n\nTask: ${title}`, 2048) : title,
      createdAt: this.clock.now().toISOString(),
      ...target,
      ...(kind === 'planning'
        ? {}
        : {
            capabilities:
              kind === 'qa'
                ? []
                : kind === 'review' && label
                  ? label.reviewCapabilities
                  : (label?.capabilities ?? []),
          }),
      ...payload,
    };
    const sent = this.authorized(credential, scope.scopeId, () =>
      this.services.bus.send(
        { tenantId: this.tenantId, actorId: coordination.coordinatorActorId },
        { destKind: 'actor', dest: actorId, body, type: 'event', correlationId: correlation },
      ),
    );
    coordination.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: actorId,
      kind,
      state: 'active',
      eligibilityGeneration: ++coordination.invitationGeneration,
      ...target,
    });
    this.notify(scope.scopeId);
    return true;
  }

  /**
   * Mirror of SharedService.refreshReady's task loop: supersede stale attempts, (re)publish
   * work and review invitations (carrying any guidance deferred by a retry on a paused
   * run), then restore the current QA round, which a pause withdraws like every other
   * invitation.
   */
  private reinvite(
    credential: SharedCredential,
    run: CrewRun,
    metadata: SharedRunRecord,
    scope: SharedScopeRecord,
    correlation: string,
  ): number {
    const coordination = metadata.coordination;
    if (!coordination) return 0;
    const now = this.clock.now().toISOString();
    const tasks = this.tasksOf(run);
    const reviews = this.reviewsOf(run);
    const deferred = deferredGuidance(run);
    const publishedGuidance = new Set<string>();
    let published = 0;
    // A question answer leaves planning queued while manually paused. Resume must
    // replace the retired Planner invitation at the current planning attempt.
    if (
      !metadata.reconciliation?.blocked &&
      !this.questionBlocks(metadata) &&
      !this.hasOpenPactQuestion(metadata) &&
      metadata.planningState === 'queued' &&
      this.publishInvitation(credential, run, metadata, scope, 'planning', undefined, correlation)
    )
      published++;
    for (const task of tasks) {
      for (const invitation of coordination.invitations)
        if (
          invitation.taskId === task.id &&
          invitation.state !== 'retired' &&
          invitation.attempt !== task.attempt
        )
          this.retire(invitation, 'task attempt superseded');
      if (
        (task.state === 'blocked' || task.state === 'ready') &&
        this.prerequisitesMet(metadata, run, scope, task, tasks)
      ) {
        const ready =
          task.state === 'ready' ? task : { ...task, state: 'ready' as const, updatedAt: now };
        if (task.state !== 'ready') this.store.updateTask(ready);
        // Guidance retained for exactly this attempt rides the first invitation it gets.
        const pending = deferred[task.id];
        const guided = pending?.attempt === ready.attempt ? pending : undefined;
        if (
          this.publishInvitation(
            credential,
            run,
            metadata,
            scope,
            'work',
            ready,
            correlation,
            guided ? { guidance: guided.guidance } : {},
          )
        ) {
          published++;
          if (guided) publishedGuidance.add(task.id);
        }
      } else if (
        task.state === 'completed' &&
        !this.questionBlocks(metadata, task.id) &&
        coordination.outcomes.some(
          (o) =>
            o.taskId === task.id &&
            o.attempt === task.attempt &&
            o.outcome === 'completed' &&
            o.sourceDigest,
        ) &&
        !this.accepted(metadata, scope, task, reviews.get(task.id) ?? [])
      ) {
        if (this.publishInvitation(credential, run, metadata, scope, 'review', task, correlation))
          published++;
      }
    }
    if (publishedGuidance.size) {
      const { ...remaining } = deferred;
      for (const taskId of publishedGuidance) delete remaining[taskId];
      const summary = { ...run.summary };
      if (Object.keys(remaining).length) summary[RETRY_GUIDANCE] = remaining;
      else delete summary[RETRY_GUIDANCE];
      this.store.updateCrewRun({ ...run, summary });
    }
    // Pause withdraws the QA invitation too: restore the current eligible round (same
    // attempt and reviewed sha) so a run awaiting verification does not stall until an
    // unrelated sweep, mirroring SharedService.refreshReady.
    if (
      !metadata.reconciliation?.blocked &&
      !this.questionBlocks(metadata) &&
      metadata.qaState === 'in_qa' &&
      metadata.qaAttempt !== undefined &&
      metadata.reviewedIntegrationSha &&
      this.publishInvitation(credential, run, metadata, scope, 'qa', undefined, correlation)
    )
      published++;
    this.store.putSharedRun(metadata);
    return published;
  }

  /** An engine pause (open question, pending decision, needs_human) is only lifted once nothing is held. */
  private requireNoHolds(run: CrewRun, metadata: SharedRunRecord): void {
    const reason = String(run.summary?.reason ?? '');
    const held =
      this.questionBlocks(metadata) ||
      this.hasOpenPactQuestion(metadata) ||
      this.pendingRequests(run).length > 0 ||
      this.tasksOf(run).some((task) => task.state === 'needs_human') ||
      (reason !== '' && !['needs_human', 'needs_decision'].includes(reason));
    if (held)
      throw new PostboxError(
        'CONFLICT',
        'run is held by an open question, pending decision or needs_human task; resolve the hold first',
      );
  }

  /** Pause withdraws outstanding invitations; resume republishes them; cancel fences leases so capacity is released. */
  private runControl(
    credential: SharedCredential,
    correlation: string,
    input: FactoryOperatorInputs['factory_run_control'],
  ): FactoryOperatorOutputs['factory_run_control'] {
    return this.store.withCrewTransaction(this.tenantId, input.runId, null, () => {
      const { run, metadata } = this.requireSharedRun(credential, input.runId);
      const scope = this.authorizeRead(credential, metadata.scopeId);
      const now = this.clock.now().toISOString();
      let next = run;
      if (input.action === 'pause') {
        if (
          run.state === 'executing' ||
          run.state === 'reviewing' ||
          (run.state === 'paused' && run.summary?.manualPause !== true)
        ) {
          const newlyPaused = run.state !== 'paused';
          next = {
            ...run,
            state: 'paused',
            // Independent holds (summary.reason) are preserved; only the manual flag is added,
            // so resume still has to clear them.
            summary: { ...run.summary, manualPause: true },
            updatedAt: now,
          };
          this.store.updateCrewRun(next);
          if (newlyPaused) {
            // The shared record is the authority for wait state: a run paused here waits on
            // the operator. An engine-paused run keeps its own hold's reason.
            metadata.waitReason = 'waiting_on_operator_triage';
            metadata.ownerNeeded = false;
          }
        } else if (run.state !== 'paused') {
          // Already manually paused is idempotent; planning and closed runs cannot be paused.
          throw new PostboxError('CONFLICT', 'run cannot be paused in its current state');
        }
        // Outstanding invitations are withdrawn so no new claim lands while paused.
        const withdrawn = this.retireActiveInvitations(metadata, 'run paused by operator');
        if (withdrawn || next !== run) this.store.putSharedRun(metadata);
        if (next !== run || withdrawn)
          this.activity(
            next,
            'run_paused',
            withdrawn
              ? `paused the run (${withdrawn} outstanding invitation(s) withdrawn)`
              : 'paused the run',
            credential,
            correlation,
          );
      } else if (input.action === 'resume') {
        if (run.state === 'paused') {
          // A manual pause never releases an independent hold: quota holds, open questions,
          // pending decisions and needs_human tasks keep the run paused (CONFLICT) and nothing
          // is republished until they clear.
          this.requireNoHolds(run, metadata);
          const summary = { ...run.summary };
          delete summary.manualPause;
          // Nothing is held any more, so a recorded engine reason is resolved.
          delete summary.reason;
          next = {
            ...run,
            state:
              metadata.planningState === 'queued' && !this.tasksOf(run).length
                ? 'planning'
                : 'executing',
            summary,
            updatedAt: now,
          };
          this.store.updateCrewRun(next);
          // Running again: the shared record waits on nothing until SharedService says otherwise.
          metadata.waitReason = 'none';
          metadata.ownerNeeded = false;
          this.store.putSharedRun(metadata);
          const published = this.reinvite(credential, next, metadata, scope, correlation);
          this.activity(
            next,
            'run_resumed',
            published
              ? `resumed the run (${published} invitation(s) republished)`
              : 'resumed the run',
            credential,
            correlation,
          );
        } else if (TERMINAL_RUN_STATES.has(run.state)) {
          throw new PostboxError('CONFLICT', 'run is closed');
        }
        // planning/executing/reviewing are already running: idempotent no-op.
      } else if (!TERMINAL_RUN_STATES.has(run.state)) {
        const fenced = this.fenceAssignments(metadata, 'run cancelled by operator', now);
        const withdrawn = this.retireActiveInvitations(metadata, 'run cancelled by operator');
        for (const job of metadata.coordination?.verificationJobs ?? []) {
          let changed = false;
          for (const generation of job.generations) {
            if (generation.state !== 'active' && generation.state !== 'suspect') continue;
            generation.state = 'fenced';
            generation.updatedAt = now;
            changed = true;
          }
          if (job.state === 'pending' || job.state === 'leased' || job.state === 'suspect') {
            job.state = 'superseded';
            changed = true;
          }
          if (changed) {
            job.eligibilityGeneration += 1;
            job.updatedAt = now;
          }
        }
        if (metadata.coordination?.quarantines.length) metadata.coordination.quarantines = [];
        this.store.putSharedRun(metadata);
        this.finishRunMembers(run, now);
        for (const task of this.tasksOf(run))
          if (task.state === 'claimed')
            this.store.updateTask({ ...task, state: 'ready', claimedBy: null, updatedAt: now });
        next = {
          ...run,
          state: 'stopped',
          // Same terminal summary as CrewService.cancel: no stale pause or triage flags survive.
          summary: { reason: 'cancelled' },
          updatedAt: now,
        };
        this.store.updateCrewRun(next);
        this.activity(
          next,
          'run_cancelled',
          `cancelled the run (${fenced} lease(s) fenced, ${withdrawn} invitation(s) withdrawn)`,
          credential,
          correlation,
        );
      }
      this.services.missionControl.invalidateStageTelemetry(this.tenantId);
      return { runId: run.id, action: input.action, state: next.state, updatedAt: next.updatedAt };
    });
  }

  /** Mirrors CrewService.writeTaskRetry, then publishes the new attempt so a real runner receives it. */
  private taskRetry(
    credential: SharedCredential,
    correlation: string,
    input: FactoryOperatorInputs['factory_task_retry'],
  ): FactoryOperatorOutputs['factory_task_retry'] {
    const guidance =
      input.guidance === undefined ? null : redact(input.guidance.trim(), 8192) || null;
    return this.store.withCrewTransaction(this.tenantId, input.runId, null, () => {
      const { run, metadata } = this.requireSharedRun(credential, input.runId);
      const scope = this.authorizeRead(credential, metadata.scopeId);
      const task = this.store.getTask(this.tenantId, input.taskId);
      if (!task || task.crewRunId !== run.id)
        throw new PostboxError('NOT_FOUND', `unknown task: ${input.taskId}`);
      if (
        !['paused', 'executing'].includes(run.state) ||
        !['needs_human', 'failed'].includes(task.state)
      )
        throw new PostboxError('CONFLICT', 'task cannot be retried in its current state');
      // Same holds as CrewService.retryTask: an open clarification or a pending structured
      // request must be resolved first, since its answer may change the work.
      if (this.questionBlocks(metadata, task.id))
        throw new PostboxError('CONFLICT', 'resolve the open question before retrying this task');
      if (this.pendingRequests(run).some((request) => request.affectedTaskIds.includes(task.id)))
        throw new PostboxError(
          'CONFLICT',
          'resolve the structured coordination request before retrying',
        );
      const now = this.clock.now().toISOString();
      const tasks = this.tasksOf(run);
      const reviews = this.reviewsOf(run);
      const ready = task.dependsOn.every((id) => {
        const dependency = tasks.find((item) => item.id === id);
        return (
          dependency !== undefined &&
          this.accepted(metadata, scope, dependency, reviews.get(id) ?? [])
        );
      });
      // A negative shared review already reserves N+1, even when the cap parks it.
      // Reuse that reservation only until some work or review has consumed it.
      // An active legacy recheck owns N+1, so a retry must advance beyond its pinned attempt.
      const coordination = metadata.coordination;
      const reservedAttempt =
        coordination !== undefined &&
        !activeRecheckForTask(metadata, task) &&
        (reviews.get(task.id) ?? []).some(
          (review) =>
            review.attempt === task.attempt - 1 &&
            (review.decision === 'NEEDS_WORK' || review.decision === 'MAJOR_RETHINK') &&
            coordination.reviewBindings.some(
              (binding) =>
                binding.reviewId === review.id &&
                binding.taskId === task.id &&
                binding.attempt === review.attempt,
            ),
        ) &&
        !coordination.assignments.some(
          (assignment) => assignment.taskId === task.id && assignment.attempt === task.attempt,
        ) &&
        !coordination.outcomes.some(
          (outcome) => outcome.taskId === task.id && outcome.attempt === task.attempt,
        ) &&
        !this.store.getTaskAttemptGit(this.tenantId, run.id, task.id, task.attempt);
      const updated: Task = {
        ...task,
        state: ready ? 'ready' : 'blocked',
        claimedBy: null,
        attempt: reservedAttempt ? task.attempt : task.attempt + 1,
        updatedAt: now,
      };
      this.store.updateTask(updated);
      // Invitation summaries are not the provider prompt. Bind guidance to the actual
      // work attempt so pause/resume and invitation replacement cannot lose it.
      const label = metadata.taskLabels[task.id];
      if (label && guidance) label.retryGuidance = { attempt: updated.attempt, text: guidance };
      else if (label) delete label.retryGuidance;

      // The run's post-retry state is decided BEFORE anything is published: a run that
      // stays paused (manual pause, quota hold or any other hold) must not receive a
      // claimable invitation, or the attempt would be claimed while the run is paused.
      const current = this.tasksOf(run);
      const needsHuman = current.filter((item) => item.state === 'needs_human').length;
      const summary: Record<string, unknown> = { ...(run.summary ?? {}) };
      const parkedReason = String(summary.reason ?? '');
      // Mirror of CrewService.resumeAfterRetry: a run parked only by needs_human or
      // needs_decision (never by an operator's manual pause) resumes once nothing else
      // holds it; any other hold keeps the run paused.
      const recovered =
        updated.state === 'ready' &&
        run.state === 'paused' &&
        summary.manualPause !== true &&
        ['needs_human', 'needs_decision'].includes(parkedReason) &&
        needsHuman === 0 &&
        !this.questionBlocks(metadata) &&
        this.pendingRequests(run).length === 0;
      const executing = recovered || run.state === 'executing';
      if (recovered || (needsHuman === 0 && summary.reason === 'needs_human'))
        delete summary.reason;

      // Old-attempt invitations are ineligible. The new attempt reaches the worker mailbox
      // only while the run executes; otherwise its guidance is retained on the run so the
      // resume's reinvite publishes exactly this attempt.
      for (const invitation of metadata.coordination?.invitations ?? [])
        if (
          invitation.taskId === task.id &&
          invitation.state !== 'retired' &&
          invitation.attempt !== updated.attempt
        )
          this.retire(invitation, 'task attempt superseded');
      const nextSummary: Record<string, unknown> = {
        ...summary,
        needsHuman,
        blocked: current.filter((item) => item.state === 'blocked').length,
      };
      let published = false;
      let deferred = false;
      if (recovered) {
        // This retry recovers the run. Earlier retries made while it was paused kept their
        // guidance deferred for exactly this moment, so every waiting attempt and this one
        // are published by the same guided path a manual resume uses: the run executes
        // first, then each attempt receives exactly one invitation carrying its own guidance.
        // Nothing was published before recovery, and an attempt that is not eligible keeps
        // its guidance deferred and inspectable.
        const pending = { ...deferredGuidance(run) };
        if (guidance === null) delete pending[task.id];
        else pending[task.id] = { attempt: updated.attempt, guidance };
        if (Object.keys(pending).length) nextSummary[RETRY_GUIDANCE] = pending;
        else delete nextSummary[RETRY_GUIDANCE];
        const next: CrewRun = { ...run, state: 'executing', summary: nextSummary, updatedAt: now };
        this.store.updateCrewRun(next);
        this.reinvite(credential, next, metadata, scope, correlation);
        published = this.hasInvitation(metadata, 'work', task.id, updated.attempt);
      } else {
        if (updated.state === 'ready' && executing)
          published = this.publishInvitation(
            credential,
            run,
            metadata,
            scope,
            'work',
            updated,
            correlation,
            guidance === null ? {} : { guidance },
          );
        else if (updated.state === 'ready' && guidance !== null) {
          nextSummary[RETRY_GUIDANCE] = {
            ...deferredGuidance(run),
            [task.id]: { attempt: updated.attempt, guidance },
          };
          deferred = true;
        }
        if (published) {
          const retained = { ...deferredGuidance(run) };
          delete retained[task.id];
          if (Object.keys(retained).length) nextSummary[RETRY_GUIDANCE] = retained;
          else delete nextSummary[RETRY_GUIDANCE];
        }
        if (metadata.coordination) this.store.putSharedRun(metadata);
        if (run.summary || deferred)
          this.store.updateCrewRun({ ...run, summary: nextSummary, updatedAt: now });
      }
      this.activity(
        run,
        'guidance',
        published
          ? `retried task ${task.id} (attempt ${updated.attempt} published)`
          : deferred
            ? `retried task ${task.id} (attempt ${updated.attempt}; publication deferred until the run resumes)`
            : `retried task ${task.id}`,
        credential,
        correlation,
        task.id,
        guidance === null
          ? null
          : `Guidance: ${guidance} (factory operator ${credential.id}, correlation ${correlation})`,
      );
      // Like CrewService.writeTaskRetry, the activity entry is the durable, inspectable
      // record; a `retry` crew record is written only for an explicit idempotency key,
      // which this operation does not take (a correlation id is not one).
      if (recovered)
        this.activity(
          run,
          'run_resumed',
          'resumed the run after task recovery',
          credential,
          correlation,
        );
      this.services.missionControl.invalidateStageTelemetry(this.tenantId);
      return {
        runId: run.id,
        taskId: task.id,
        state: updated.state,
        attempt: updated.attempt,
        guidance,
        updatedAt: now,
      };
    });
  }

  // -----------------------------------------------------------------------
  // Credential pool adapters
  // -----------------------------------------------------------------------

  private projectKeys(values: unknown): FactoryKeyStatus[] {
    if (!Array.isArray(values)) throw this.invalidPool();
    return values.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') throw this.invalidPool();
      const { keyId, provider, label, fingerprint, status, spentTodayUsd, cooldownUntil } =
        entry as Record<string, unknown>;
      // Projection only: anything else on the adapter payload (ciphertext, IV...) is dropped.
      const key = {
        keyId,
        provider,
        label: typeof label === 'string' ? redact(label, 128) : label,
        fingerprint,
        status,
        spentTodayUsd,
        cooldownUntil: cooldownUntil ?? null,
      };
      if (!Value.Check(FactoryKeySchema, key) || containsSecretValue(key)) throw this.invalidPool();
      return [key];
    });
  }

  private projectAccounts(values: unknown): FactoryAccountStatus[] {
    if (!Array.isArray(values)) throw this.invalidPool();
    return values.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') throw this.invalidPool();
      const { accountId, hostId, harness, profileId, enabled, quotaState, resetsAt } =
        entry as Record<string, unknown>;
      const account = {
        accountId,
        hostId,
        harness,
        profileId,
        enabled,
        quotaState,
        resetsAt: resetsAt ?? null,
      };
      if (!Value.Check(FactoryAccountSchema, account) || containsSecretValue(account))
        throw this.invalidPool();
      return [account];
    });
  }

  private invalidPool(): PostboxError {
    return new PostboxError('EXTERNAL_UNAVAILABLE', 'credential pool returned invalid metadata');
  }

  private async credentialsStatus(
    context: FactoryAdapterContext,
  ): Promise<FactoryOperatorOutputs['factory_credentials_status']> {
    if (!this.options.credentialPool) return { available: false, keys: [], accounts: [] };
    const [keys, accounts] = await this.poolCall(context, (pool) =>
      Promise.all([pool.keys(context), pool.accounts(context)]),
    );
    return {
      available: true,
      keys: this.projectKeys(keys),
      accounts: this.projectAccounts(accounts),
    };
  }

  private async keySetStatus(
    context: FactoryAdapterContext,
    input: FactoryOperatorInputs['factory_key_set_status'],
  ): Promise<FactoryKeyStatus> {
    const key = await this.poolCall(context, (pool) =>
      pool.setKeyStatus(input.keyId, input.status, context),
    );
    return this.projectKeys([key])[0]!;
  }

  private async keyRevoke(
    context: FactoryAdapterContext,
    input: FactoryOperatorInputs['factory_key_revoke'],
  ): Promise<FactoryKeyStatus> {
    const key = await this.poolCall(context, (pool) => pool.revokeKey(input.keyId, context));
    return this.projectKeys([key])[0]!;
  }

  private async accountSetEnabled(
    context: FactoryAdapterContext,
    input: FactoryOperatorInputs['factory_account_set_enabled'],
  ): Promise<FactoryAccountStatus> {
    const account = await this.poolCall(context, (pool) =>
      pool.setAccountEnabled(input.accountId, input.enabled, context),
    );
    return this.projectAccounts([account])[0]!;
  }

  /**
   * Only the adapter's own failure is sanitized: it is foreign code whose message may
   * quote vault material. Configuration and projection errors are this service's and
   * keep their message.
   */
  private async verificationRecheck(
    credential: SharedCredential,
    token: string,
    correlation: string,
    input: FactoryOperatorInputs['factory_verification_recheck'],
  ): Promise<FactoryOperatorOutputs['factory_verification_recheck']> {
    const scope = this.authorizeRead(credential, input.scopeId);
    const { run, metadata } = this.requireSharedRun(credential, input.runId);
    if (metadata.scopeId !== scope.scopeId) {
      throw new PostboxError('NOT_FOUND', 'run not found');
    }
    const task = this.store.getTask(this.tenantId, input.taskId);
    if (!task || task.crewRunId !== run.id) {
      throw new PostboxError('NOT_FOUND', 'task not found');
    }

    if (!input.dryRun) {
      return this.executeLegacyVerificationRecheck(
        credential,
        token,
        correlation,
        scope,
        run,
        task,
        input,
      );
    }

    const snapshot = this.store.transaction(() => {
      const revision = this.store.getCrewRevision(this.tenantId, run.id);
      const reviews = this.store
        .listReviewsForTask(task.id)
        .filter((review) => review.tenantId === this.tenantId && review.crewRunId === run.id);
      const hasPendingRequest = this.pendingRequests(run).length > 0;
      const runGitState = this.store.getRunGitState(this.tenantId, run.id);
      const taskAttemptGit = this.store.getTaskAttemptGit(
        this.tenantId,
        run.id,
        task.id,
        input.sourceAttempt,
      );
      const rawIssueLabels = (metadata as { issueLabels?: readonly string[] }).issueLabels;
      const issueLabels = Array.isArray(rawIssueLabels) ? rawIssueLabels : [];
      const eligibility = evaluateLegacyVerificationRecheckEligibility({
        input,
        scope,
        run,
        metadata,
        task,
        revision,
        reviews,
        hasPendingRequest,
        runGitState,
        taskAttemptGit,
        issueLabels,
      });
      return { revision, runGitState, issueLabels, eligibility };
    });

    const requiresIntegratedQa = (metadata.qaStage ?? scope.qaStage ?? 'required') !== 'off';
    const deniedDryRun = (
      denialCode: NonNullable<FactoryOperatorOutputs['factory_verification_recheck']['denialCode']>,
      denialReason: LegacyRecheckDenialReason,
      nextAction = formatLegacyRecheckNextAction(false, denialReason),
    ): FactoryOperatorOutputs['factory_verification_recheck'] => {
      this.recordAudit(
        'operator',
        {
          action: 'verification_recheck',
          targetType: 'run',
          targetId: run.id,
          detail: {
            scopeId: scope.scopeId,
            taskId: task.id,
            action: 'dry_run',
            revision: snapshot.revision,
            attempt: task.attempt,
          },
        },
        'denied',
        credential.userId,
        correlation,
        denialReason,
      );
      return {
        mode: 'dry_run',
        eligible: false,
        outcome: 'denied',
        replayed: false,
        scopeId: scope.scopeId,
        runId: run.id,
        taskId: task.id,
        sourceAttempt: input.sourceAttempt,
        expectedTaskAttempt: input.expectedTaskAttempt,
        priorReviewId: input.priorReviewId,
        revision: snapshot.revision,
        recheckId: null,
        bundleTransferKey: null,
        requiredCheckCount: 0,
        verificationJobIds: [],
        denialCode,
        denialReason,
        requiresFreshIndependentReview: true,
        requiresIntegratedQa,
        nextAction: clamp(nextAction, 256),
        auditEventId: null,
      };
    };

    if (!snapshot.eligibility.eligible) {
      return deniedDryRun(
        snapshot.eligibility.denialCode,
        snapshot.eligibility.denialReason,
        snapshot.eligibility.nextAction,
      );
    }

    // Async independent coordinator Git verification runs OUTSIDE any store transaction.
    const repoIdentity: SharedRepositoryIdentity = {
      owner: scope.owner,
      repository: scope.repository,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
    };
    const repoPath =
      this.services.shared?.getSharedRepoPath(scope) ??
      this.verificationBundleRepoPath?.(repoIdentity);
    if (typeof repoPath !== 'string' || repoPath.trim().length === 0 || !isAbsolute(repoPath)) {
      return deniedDryRun('DEPENDENCY_BLOCKED', 'trusted_source_unavailable');
    }

    const candidateTarget: VerificationCandidateIdentity = {
      kind: 'candidate',
      scopeId: scope.scopeId,
      runId: run.id,
      taskId: task.id,
      workAttempt: input.sourceAttempt,
      originalProducerMemberId: snapshot.eligibility.producer.memberId,
      originalProducerUserId: snapshot.eligibility.producer.userId,
      baseSha: input.baseSha,
      commitSha: input.commitSha,
      treeSha: input.treeSha,
      sourceDigest: input.sourceDigest,
    };

    if (snapshot.runGitState && snapshot.runGitState.baseSha !== input.baseSha) {
      try {
        const onRange = await isCommitOnAncestryRange(
          repoPath,
          snapshot.runGitState.baseSha,
          input.baseSha,
          input.commitSha,
        );
        if (!onRange) {
          return deniedDryRun('CONFLICT', 'candidate_binding_mismatch');
        }
      } catch {
        return deniedDryRun('DEPENDENCY_BLOCKED', 'trusted_source_unavailable');
      }
    }

    let trustedActualPaths: readonly string[];
    try {
      const trustedDiff = await resolveTrustedCandidateDiff(
        repoPath,
        scope.repositoryId,
        candidateTarget,
      );
      trustedActualPaths = trustedDiff.actualPaths;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/tree SHA|source digest|does not advance|actual diff is empty/i.test(message)) {
        return deniedDryRun('CONFLICT', 'candidate_binding_mismatch');
      }
      return deniedDryRun('DEPENDENCY_BLOCKED', 'trusted_source_unavailable');
    }

    const policy = snapshot.eligibility.policy;
    const requiredChecks = [
      ...new Set(
        evaluateStageRequiredChecks(policy, {
          stage: 'review',
          issueLabels: [...snapshot.issueLabels],
          plannedPaths: [],
          actualPaths: trustedActualPaths,
        }),
      ),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (requiredChecks.length === 0 || requiredChecks.some((checkId) => !policy.checks[checkId])) {
      return deniedDryRun('CONFLICT', 'no_required_review_checks');
    }

    const expectedEntries: VerificationRequiredCheck[] = requiredChecks.map((checkId) => {
      const pin = policy.checks[checkId]!;
      return {
        checkId,
        stage: 'review',
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      };
    });
    const requiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));

    const existingBundle = (metadata.coordination?.verificationBundles ?? []).find(
      (bundle) =>
        bundle.scopeId === scope.scopeId &&
        bundle.runId === run.id &&
        bundle.stage === 'review' &&
        bundle.target.kind === 'candidate' &&
        bundle.target.taskId === task.id &&
        bundle.target.workAttempt === input.sourceAttempt &&
        bundle.target.baseSha === input.baseSha &&
        bundle.target.commitSha === input.commitSha &&
        bundle.target.treeSha === input.treeSha &&
        bundle.target.sourceDigest === input.sourceDigest,
    );

    const verificationJobIds: string[] = [];
    const sharedConfig = this.services.config.shared!;
    for (const checkId of requiredChecks) {
      const pin = policy.checks[checkId]!;
      let inputsDigest: string;
      try {
        inputsDigest = resolveAuthoritativeWorkInputsDigest(sharedConfig, pin, checkId);
      } catch (error) {
        if (error instanceof PostboxError && error.code === 'DEPENDENCY_BLOCKED') {
          return deniedDryRun('DEPENDENCY_BLOCKED', 'trusted_source_unavailable');
        }
        return deniedDryRun('CONFLICT', 'policy_drift');
      }
      const derived = deriveVerificationJobIdentity({
        scopeId: scope.scopeId,
        runId: run.id,
        stage: 'review',
        target: candidateTarget,
        checkId,
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
        policyDigest: policy.policyDigest,
        inputsDigest,
        requiredChecksDigest,
        ...(existingBundle ? { transferKey: existingBundle.transferKey } : {}),
      });
      verificationJobIds.push(derived.jobId);
    }

    this.recordAudit(
      'operator',
      {
        action: 'verification_recheck',
        targetType: 'run',
        targetId: run.id,
        detail: {
          scopeId: scope.scopeId,
          taskId: task.id,
          action: 'dry_run',
          revision: snapshot.revision,
          attempt: task.attempt,
          count: verificationJobIds.length,
        },
      },
      'applied',
      credential.userId,
      correlation,
    );

    return {
      mode: 'dry_run',
      eligible: true,
      outcome: 'eligible',
      replayed: false,
      scopeId: scope.scopeId,
      runId: run.id,
      taskId: task.id,
      sourceAttempt: input.sourceAttempt,
      expectedTaskAttempt: input.expectedTaskAttempt,
      priorReviewId: input.priorReviewId,
      revision: snapshot.revision,
      recheckId: null,
      bundleTransferKey: existingBundle?.transferKey ?? null,
      requiredCheckCount: requiredChecks.length,
      verificationJobIds,
      denialCode: null,
      denialReason: null,
      requiresFreshIndependentReview: true,
      requiresIntegratedQa: snapshot.eligibility.requiresIntegratedQa,
      nextAction: formatLegacyRecheckNextAction(true, null),
      auditEventId: null,
    };
  }

  /**
   * 4-phase D3b execute for explicit authorized legacy verification-only recheck:
   *  (a) fast precheck (durable replay first, then eligibility)
   *  (b) async independent Git verification + snapshot resolution + deferred bundle staging OUTSIDE store tx
   *  (c) atomic TOCTOU revalidation + state/job/audit/activity commit inside withCrewTransaction
   *  (d) post-commit telemetry invalidation + notify
   */
  private async executeLegacyVerificationRecheck(
    credential: SharedCredential,
    token: string,
    correlation: string,
    scope: SharedScopeRecord,
    run: CrewRun,
    task: Task,
    input: FactoryOperatorInputs['factory_verification_recheck'],
  ): Promise<FactoryOperatorOutputs['factory_verification_recheck']> {
    const fingerprint = canonicalLegacyRecheckFingerprint(input);
    const replayOrThrow = (
      actorCredential: SharedCredential,
    ): FactoryOperatorOutputs['factory_verification_recheck'] | null => {
      const existing = this.store.getCrewRecord(
        this.tenantId,
        run.id,
        'verification_recheck',
        input.requestId,
      );
      if (!existing) return null;
      if (
        existing.payload.fingerprint !== fingerprint ||
        existing.payload.credentialId !== actorCredential.id
      ) {
        this.recordAudit(
          'operator',
          {
            action: 'verification_recheck',
            targetType: 'run',
            targetId: run.id,
            detail: { scopeId: scope.scopeId, taskId: task.id, action: 'execute' },
          },
          'denied',
          actorCredential.userId,
          correlation,
          'idempotency_payload_conflict',
        );
        throw new PostboxError(
          'CONFLICT',
          'idempotency_payload_conflict: requestId is already bound to a different payload or credential',
        );
      }
      const sealed = existing.result as FactoryOperatorOutputs['factory_verification_recheck'];
      return {
        ...sealed,
        replayed: true,
        outcome: 'replayed',
        nextAction: clamp(formatLegacyRecheckNextAction(true, null, 'execute', true), 256),
      };
    };

    const denyExecute: (
      denialCode: PostboxError['code'],
      denialReason: LegacyRecheckDenialReason,
      revision: number,
      attempt: number,
      nextAction?: string,
    ) => never = (
      denialCode,
      denialReason,
      revision,
      attempt,
      nextAction = formatLegacyRecheckNextAction(false, denialReason),
    ) => {
      this.recordAudit(
        'operator',
        {
          action: 'verification_recheck',
          targetType: 'run',
          targetId: run.id,
          detail: {
            scopeId: scope.scopeId,
            taskId: task.id,
            action: 'execute',
            revision,
            attempt,
          },
        },
        'denied',
        credential.userId,
        correlation,
        denialReason,
      );
      throw new PostboxError(denialCode, `${denialReason}: ${nextAction}`);
    };

    // Phase (a): fast precheck (durable replay check first).
    const precheck = this.store.transaction(() => {
      const replayed = replayOrThrow(credential);
      if (replayed) return { replayed, revision: replayed.revision } as const;

      const freshScope = this.store.getSharedScope(this.tenantId, scope.scopeId) ?? scope;
      const freshRun = this.store.getCrewRun(this.tenantId, run.id) ?? run;
      const freshMetadata = this.store.getSharedRun(this.tenantId, run.id)!;
      const freshTask = this.store.getTask(this.tenantId, task.id) ?? task;
      const revision = this.store.getCrewRevision(this.tenantId, run.id);
      const reviews = this.store
        .listReviewsForTask(freshTask.id)
        .filter((review) => review.tenantId === this.tenantId && review.crewRunId === run.id);
      const hasPendingRequest = this.pendingRequests(freshRun).length > 0;
      const runGitState = this.store.getRunGitState(this.tenantId, run.id);
      const taskAttemptGit = this.store.getTaskAttemptGit(
        this.tenantId,
        run.id,
        freshTask.id,
        input.sourceAttempt,
      );
      const rawIssueLabels = (freshMetadata as { issueLabels?: readonly string[] }).issueLabels;
      const issueLabels = Array.isArray(rawIssueLabels) ? rawIssueLabels : [];
      const eligibility = evaluateLegacyVerificationRecheckEligibility({
        input,
        scope: freshScope,
        run: freshRun,
        metadata: freshMetadata,
        task: freshTask,
        revision,
        reviews,
        hasPendingRequest,
        runGitState,
        taskAttemptGit,
        issueLabels,
      });
      return {
        replayed: null,
        revision,
        attempt: freshTask.attempt,
        runGitState,
        metadata: freshMetadata,
        eligibility,
      } as const;
    });

    if (precheck.replayed) return precheck.replayed;
    if (!precheck.eligibility.eligible) {
      denyExecute(
        precheck.eligibility.denialCode,
        precheck.eligibility.denialReason,
        precheck.revision,
        precheck.attempt,
        precheck.eligibility.nextAction,
      );
    }

    const eligible = precheck.eligibility;
    const policy = eligible.policy;

    // Phase (b): async independent Git verification, snapshot resolution & deferred bundle staging.
    const repoIdentity: SharedRepositoryIdentity = {
      owner: scope.owner,
      repository: scope.repository,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
    };
    const repoPath =
      this.services.shared?.getSharedRepoPath(scope) ??
      this.verificationBundleRepoPath?.(repoIdentity);
    if (
      typeof repoPath !== 'string' ||
      repoPath.trim().length === 0 ||
      !isAbsolute(repoPath) ||
      !this.materializeVerificationBundle ||
      !this.services.shared
    ) {
      denyExecute(
        'DEPENDENCY_BLOCKED',
        'trusted_source_unavailable',
        precheck.revision,
        precheck.attempt,
      );
    }

    const candidateTarget: VerificationCandidateIdentity = {
      kind: 'candidate',
      scopeId: scope.scopeId,
      runId: run.id,
      taskId: task.id,
      workAttempt: input.sourceAttempt,
      originalProducerMemberId: eligible.producer.memberId,
      originalProducerUserId: eligible.producer.userId,
      baseSha: input.baseSha,
      commitSha: input.commitSha,
      treeSha: input.treeSha,
      sourceDigest: input.sourceDigest,
    };

    if (precheck.runGitState && precheck.runGitState.baseSha !== input.baseSha) {
      try {
        const onRange = await isCommitOnAncestryRange(
          repoPath,
          precheck.runGitState.baseSha,
          input.baseSha,
          input.commitSha,
        );
        if (!onRange) {
          denyExecute(
            'CONFLICT',
            'candidate_binding_mismatch',
            precheck.revision,
            precheck.attempt,
          );
        }
      } catch (error) {
        if (error instanceof PostboxError) throw error;
        denyExecute(
          'DEPENDENCY_BLOCKED',
          'trusted_source_unavailable',
          precheck.revision,
          precheck.attempt,
        );
      }
    }

    try {
      await resolveTrustedCandidateDiff(repoPath, scope.repositoryId, candidateTarget);
    } catch (error) {
      if (error instanceof PostboxError) throw error;
      const message = error instanceof Error ? error.message : '';
      if (/tree SHA|source digest|does not advance|actual diff is empty/i.test(message)) {
        denyExecute('CONFLICT', 'candidate_binding_mismatch', precheck.revision, precheck.attempt);
      }
      denyExecute(
        'DEPENDENCY_BLOCKED',
        'trusted_source_unavailable',
        precheck.revision,
        precheck.attempt,
      );
    }

    let stageSnapshot: Awaited<
      ReturnType<NonNullable<Services['shared']>['resolveLegacyRecheckStageSnapshot']>
    >;
    try {
      stageSnapshot = await this.services.shared.resolveLegacyRecheckStageSnapshot({
        scopeId: scope.scopeId,
        runId: run.id,
        target: candidateTarget,
        policyDigest: policy.policyDigest,
        recheckSourceAttempt: input.sourceAttempt,
        recheckProducerAssignmentId: eligible.producer.assignmentId,
      });
    } catch (error) {
      if (error instanceof PostboxError) throw error;
      if (
        error instanceof VerificationAuthorityUnavailableError ||
        error instanceof VerificationGitResolutionError
      ) {
        denyExecute(
          'DEPENDENCY_BLOCKED',
          'trusted_source_unavailable',
          precheck.revision,
          precheck.attempt,
        );
      }
      denyExecute('CONFLICT', 'candidate_binding_mismatch', precheck.revision, precheck.attempt);
    }

    const requiredChecks = [...new Set(stageSnapshot.resolved.requiredChecks)].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (requiredChecks.length === 0 || requiredChecks.some((checkId) => !policy.checks[checkId])) {
      denyExecute('CONFLICT', 'no_required_review_checks', precheck.revision, precheck.attempt);
    }

    const existingBundle = (precheck.metadata.coordination?.verificationBundles ?? []).find(
      (bundle) =>
        bundle.scopeId === scope.scopeId &&
        bundle.runId === run.id &&
        bundle.stage === 'review' &&
        bundle.target.kind === 'candidate' &&
        bundle.target.taskId === task.id &&
        bundle.target.workAttempt === input.sourceAttempt &&
        bundle.target.baseSha === input.baseSha &&
        bundle.target.commitSha === input.commitSha &&
        bundle.target.treeSha === input.treeSha &&
        bundle.target.sourceDigest === input.sourceDigest,
    );

    let deferredBundleRecord: SharedVerificationBundleRecord | undefined;
    let rollbackBundleFile: (() => void) | undefined;
    let materializedTransferKey: string;
    try {
      const materialized = await this.materializeVerificationBundle({
        scopeId: scope.scopeId,
        runId: run.id,
        stage: 'review',
        target: candidateTarget,
        ...(existingBundle ? { transferKey: existingBundle.transferKey } : {}),
        allowLegacyVerificationRecheck: {
          expectedTaskAttempt: input.expectedTaskAttempt,
          priorProducerAssignmentId: eligible.producer.assignmentId,
          policyDigest: policy.policyDigest,
        },
        onDeferredRecord: (record, rollbackFile) => {
          deferredBundleRecord = record;
          rollbackBundleFile = rollbackFile;
        },
      });
      materializedTransferKey = materialized.transferKey;
    } catch (error) {
      rollbackBundleFile?.();
      if (error instanceof PostboxError) throw error;
      denyExecute(
        'DEPENDENCY_BLOCKED',
        'trusted_source_unavailable',
        precheck.revision,
        precheck.attempt,
      );
    }

    try {
      const expectedEntries: VerificationRequiredCheck[] = requiredChecks.map((checkId) => {
        const pin = policy.checks[checkId]!;
        return {
          checkId,
          stage: 'review',
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
        };
      });
      const requiredChecksDigest = sha256(canonicalCrewPayload(expectedEntries));
      const sharedConfig = this.services.config.shared!;
      const derivedJobs = requiredChecks.map((checkId) => {
        const pin = policy.checks[checkId]!;
        let inputsDigest: string;
        try {
          inputsDigest = resolveAuthoritativeWorkInputsDigest(sharedConfig, pin, checkId);
        } catch (error) {
          if (error instanceof PostboxError && error.code === 'DEPENDENCY_BLOCKED') {
            denyExecute(
              'DEPENDENCY_BLOCKED',
              'trusted_source_unavailable',
              precheck.revision,
              precheck.attempt,
            );
          }
          denyExecute('CONFLICT', 'policy_drift', precheck.revision, precheck.attempt);
        }
        return deriveVerificationJobIdentity({
          scopeId: scope.scopeId,
          runId: run.id,
          stage: 'review',
          target: candidateTarget,
          checkId,
          profileVersion: pin.profileVersion,
          profileDigest: pin.profileDigest,
          policyDigest: policy.policyDigest,
          inputsDigest,
          requiredChecksDigest,
          transferKey: materializedTransferKey,
        });
      });

      // Phase (c): atomic TOCTOU revalidation + commit inside withCrewTransaction.
      // Pass null for expectedRevision so replayOrThrow runs first inside the atomic tx
      // (same-requestId concurrent winner returns sealed replay; any other drift fails via
      // evaluateLegacyVerificationRecheckEligibility with STALE_REVISION / CONFLICT).
      const txResult = this.store.withCrewTransaction(this.tenantId, run.id, null, () => {
        const freshCredential = this.authenticate(token);
        if (freshCredential.id !== credential.id) {
          throw new PostboxError('UNAUTHENTICATED', 'operator credential changed during recheck');
        }
        const freshScope = this.authorizeRead(freshCredential, input.scopeId);

        const raced = replayOrThrow(freshCredential);
        if (raced) {
          return { committed: false as const, response: raced };
        }

        const freshRun = this.store.getCrewRun(this.tenantId, run.id);
        const freshMetadata = this.store.getSharedRun(this.tenantId, run.id);
        const freshTask = this.store.getTask(this.tenantId, task.id);
        if (!freshRun || !freshMetadata || freshMetadata.scopeId !== freshScope.scopeId) {
          throw new PostboxError('NOT_FOUND', 'run not found');
        }
        if (!freshTask || freshTask.crewRunId !== freshRun.id) {
          throw new PostboxError('NOT_FOUND', 'task not found');
        }

        const freshRevision = this.store.getCrewRevision(this.tenantId, freshRun.id);
        const freshReviews = this.store
          .listReviewsForTask(freshTask.id)
          .filter(
            (review) => review.tenantId === this.tenantId && review.crewRunId === freshRun.id,
          );
        const freshHasPendingRequest = this.pendingRequests(freshRun).length > 0;
        const freshRunGitState = this.store.getRunGitState(this.tenantId, freshRun.id);
        const freshTaskAttemptGit = this.store.getTaskAttemptGit(
          this.tenantId,
          freshRun.id,
          freshTask.id,
          input.sourceAttempt,
        );
        const freshRawLabels = (freshMetadata as { issueLabels?: readonly string[] }).issueLabels;
        const freshIssueLabels = Array.isArray(freshRawLabels) ? freshRawLabels : [];

        const freshEligibility = evaluateLegacyVerificationRecheckEligibility({
          input,
          scope: freshScope,
          run: freshRun,
          metadata: freshMetadata,
          task: freshTask,
          revision: freshRevision,
          reviews: freshReviews,
          hasPendingRequest: freshHasPendingRequest,
          runGitState: freshRunGitState,
          taskAttemptGit: freshTaskAttemptGit,
          issueLabels: freshIssueLabels,
        });
        if (!freshEligibility.eligible) {
          denyExecute(
            freshEligibility.denialCode,
            freshEligibility.denialReason,
            freshRevision,
            freshTask.attempt,
            freshEligibility.nextAction,
          );
        }

        const now = this.clock.now().toISOString();
        const coordination = freshMetadata.coordination!;

        // Retire any unclaimed active rework invitations at N+1 so workers never race this recheck.
        for (const inv of coordination.invitations) {
          if (
            inv.kind === 'work' &&
            inv.taskId === freshTask.id &&
            inv.attempt === freshTask.attempt &&
            inv.state === 'active'
          ) {
            inv.state = 'retired';
            inv.retirementReason = 'superseded_by_verification_recheck';
          }
        }

        // Atomically persist deferred bundle metadata if newly staged in phase (b).
        if (deferredBundleRecord) {
          const bundles = (coordination.verificationBundles ??= []);
          if (!bundles.some((b) => b.transferKey === deferredBundleRecord!.transferKey)) {
            bundles.push(deferredBundleRecord);
          }
        }

        const recheckId = newId();
        const verificationJobIds = derivedJobs.map((job) => job.jobId);
        const recheckRecord: SharedLegacyVerificationRecheckRecord = {
          recheckId,
          requestId: input.requestId,
          scopeId: freshScope.scopeId,
          runId: freshRun.id,
          taskId: freshTask.id,
          sourceAttempt: input.sourceAttempt,
          currentTaskAttempt: freshTask.attempt,
          priorReviewId: input.priorReviewId,
          priorProducerAssignmentId: freshEligibility.producer.assignmentId,
          originalProducerMemberId: freshEligibility.producer.memberId,
          originalProducerUserId: freshEligibility.producer.userId,
          baseSha: input.baseSha,
          commitSha: input.commitSha,
          treeSha: input.treeSha,
          sourceDigest: input.sourceDigest,
          checksDigest: input.checksDigest,
          policyDigest: freshEligibility.policy.policyDigest,
          requiredChecksDigest,
          requiredChecks,
          transferKey: materializedTransferKey,
          verificationJobIds,
          state: 'checking',
          confirmedByUserId: freshCredential.userId,
          confirmedByCredentialId: freshCredential.id,
          confirmVerificationOnly: true,
          createdAt: now,
          updatedAt: now,
        };
        (coordination.legacyVerificationRechecks ??= []).push(recheckRecord);

        // Validate resolved snapshot against live tx state and create deterministic pending review jobs.
        this.services.shared!.upsertLegacyRecheckPendingJobsInTx(
          freshMetadata,
          freshScope,
          derivedJobs,
          stageSnapshot,
          now,
        );

        freshMetadata.waitReason = 'waiting_on_verification_checks';
        this.store.putSharedRun(freshMetadata);

        const nextRevision = freshRevision + 1;
        const safe = (value: string) => redact(value, 128);
        const auditEvent: FactoryAuditEvent = {
          eventId: newId(),
          sequence: ++this.auditSequence,
          at: now,
          source: 'operator',
          action: 'verification_recheck',
          targetType: 'run',
          targetId: safe(freshRun.id),
          actorUserId: safe(freshCredential.userId),
          outcome: 'applied',
          correlationId: safe(correlation),
          detail: {
            scopeId: safe(freshScope.scopeId),
            taskId: safe(freshTask.id),
            action: 'execute',
            revision: nextRevision,
            attempt: freshTask.attempt,
            count: verificationJobIds.length,
          },
        };

        const response: FactoryOperatorOutputs['factory_verification_recheck'] = {
          mode: 'execute',
          eligible: true,
          outcome: 'scheduled',
          replayed: false,
          scopeId: freshScope.scopeId,
          runId: freshRun.id,
          taskId: freshTask.id,
          sourceAttempt: input.sourceAttempt,
          expectedTaskAttempt: input.expectedTaskAttempt,
          priorReviewId: input.priorReviewId,
          revision: nextRevision,
          recheckId,
          bundleTransferKey: materializedTransferKey,
          requiredCheckCount: requiredChecks.length,
          verificationJobIds,
          denialCode: null,
          denialReason: null,
          requiresFreshIndependentReview: true,
          requiresIntegratedQa: freshEligibility.requiresIntegratedQa,
          nextAction: clamp(formatLegacyRecheckNextAction(true, null, 'execute', false), 256),
          auditEventId: auditEvent.eventId,
        };

        this.store.putCrewRecord({
          tenantId: this.tenantId,
          crewRunId: freshRun.id,
          kind: 'verification_recheck',
          key: input.requestId,
          payload: {
            fingerprint,
            credentialId: freshCredential.id,
            recheckId,
            auditEvent,
          },
          result: response,
        });

        const committedRevision = this.store.getCrewRevision(this.tenantId, freshRun.id);
        if (committedRevision !== nextRevision) {
          throw new PostboxError('CONFLICT', 'unexpected crew revision mismatch during recheck');
        }

        this.activity(
          freshRun,
          'guidance',
          `Verification recheck scheduled for ${safe(freshTask.id)} (attempt ${freshTask.attempt})`,
          freshCredential,
          safe(correlation),
          freshTask.id,
          `recheck ${recheckId} checks=${verificationJobIds.length} by ${safe(freshCredential.id)}`,
        );

        return { committed: true as const, response, auditEvent };
      });

      if (!txResult.committed) {
        rollbackBundleFile?.();
        return txResult.response;
      }

      // Phase (d): post-commit in-memory audit, structured log, telemetry invalidation & notify.
      this.audit.unshift(txResult.auditEvent);
      if (this.audit.length > MAX_AUDIT_EVENTS) this.audit.length = MAX_AUDIT_EVENTS;
      logger.info(
        {
          correlationId: txResult.auditEvent.correlationId,
          source: txResult.auditEvent.source,
          action: txResult.auditEvent.action,
          targetType: txResult.auditEvent.targetType,
          targetId: txResult.auditEvent.targetId,
          actorUserId: txResult.auditEvent.actorUserId,
          outcome: txResult.auditEvent.outcome,
          ...txResult.auditEvent.detail,
        },
        'factory operator audit',
      );
      this.services.missionControl?.invalidateStageTelemetry(this.tenantId);
      this.notify(scope.scopeId);
      return txResult.response;
    } catch (error) {
      rollbackBundleFile?.();
      throw error;
    }
  }

  private async poolCall<T>(
    context: FactoryAdapterContext,
    call: (pool: FactoryCredentialPoolAdapter) => MaybePromise<T>,
  ): Promise<T> {
    const pool = this.options.credentialPool;
    if (!pool)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'credential pool adapter is not configured');
    try {
      return await call(pool);
    } catch (error) {
      throw foreignError(
        error,
        'credential pool rejected the request',
        'credential pool unavailable',
        POOL_FAILURES,
      );
    }
  }
}
