import { validatePlan, amendTaskGraph } from '../domain/taskgraph';
import { classifyAttention, validateIssueSections } from '../domain/preflight';
import {
  SharedReconciler,
  AutomaticAdmissionConflict,
  AutomaticParentIneligible,
} from './shared-reconcile';
import type { GitHubIssue } from '../adapters/github';
import {
  SharedGitHubProjector,
  createGitHubQuestionIntent,
  escapeMarkdown,
  fenceGitHubReplyAsData,
  isAuthorizedQuestionResponder,
  isGitHubLogin,
  renderCapabilityStarvationNotice,
  type CapabilityStarvationNotice,
} from './shared-github';
import {
  buildSharedDecisionsDigest,
  deliverVerifiedPullRequest,
  sanitizeSubtaskClosureKeywords,
  validateQaSubmission,
} from './shared-qa-pr';
import { GitGuardError } from '../adapters/git-guards';
import { normalizeSharedRole } from '../domain/shared';
import type * as Coordination from '../domain/shared';
import type { PipelineStage, TaskDecisionRecord } from '../domain/wave1-types';
import type { Review, Task } from '../domain/types';
import type { BusService } from './bus';
import { Value } from '@sinclair/typebox/value';
import type { WakeupRegistry } from './wakeup';
import { logger } from '../obs/logger';
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { Clock } from '../domain/clock';
import type {
  BlackboardRunEntry,
  CrossCrewArbiter,
  CrossCrewArbiterMode,
  CrossCrewDeclarations,
  CrossCrewDependencyTerms,
} from '../domain/cross-crew';
import { wouldCreateCrossCrewCycle } from '../domain/cross-crew';
import { buildBlackboardSnapshot, HybridPeerArbiter, type BlackboardRunSource } from './cross-crew';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type {
  SharedBlackboardInput,
  SharedConfiguration,
  SharedEnvelope,
  SharedCredential,
  SharedGrantInput,
  SharedGrantRecord,
  SharedHeartbeatInput,
  SharedOperation,
  SharedPrincipal,
  SharedRegisterInput,
  SharedScopeInput,
  SharedScopeRecord,
  SharedSessionRecord,
  SharedStatusInput,
} from '../domain/shared';
import {
  parseSharedInput,
  sharedDefinition,
  validateSharedConfiguration,
} from '../contracts/shared';
import {
  canonicalCrewPayload,
  validateCrossCrewDependency,
  validateCrossCrewPact,
  type Store,
} from '../store/store';
import type { ActorService } from './actors';
import type { PresenceService } from './presence';
import { sharedServiceAccess } from './shared-access';
import { topologicalWaves } from './mission-control';
import {
  MAX_CAPABILITY_TAGS,
  evaluateCapabilityStarvation,
  evaluatePlacementCapabilities,
  extractPathsFromText,
  mergeRequiredCapabilities,
  validatePlacementConfig,
  type PlacementRule,
  type PlacementRunMetadata,
} from '../domain/placement-rules';
import { delimiter, isAbsolute } from 'node:path';
import { loadConfig } from '../config/config';
import { ProjectConfigService } from './project-config';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const subset = <T>(values: T[], ceiling: T[]) => values.every((value) => ceiling.includes(value));
const canonicalRoles = (roles: Coordination.SharedTeamRole[]) => roles.map(normalizeSharedRole);
const hasRole = (
  authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
  role: Coordination.CanonicalSharedRole,
) =>
  canonicalRoles(authority.roles).includes(role) ||
  (role === 'qa' && authority.capabilities.includes('qa'));
const assignmentRoles = {
  planning: 'planner',
  work: 'worker',
  review: 'reviewer',
  qa: 'qa',
} as const;
const gitSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const waitingOnAuthor = 'waiting_on_github_author';
const isCrossCrewDecision = (decision: TaskDecisionRecord) =>
  decision.decisionClass === 'B' &&
  (decision.decidedBy === 'cross-crew:hybrid' || decision.decidedBy === 'cross-crew:team_lead');

/** Preserve omitted declarations in legacy records without exposing internal metadata. */
function declarationView(declarations: CrossCrewDeclarations) {
  return {
    ...(declarations.territory !== undefined ? { territory: declarations.territory } : {}),
    ...(declarations.contracts !== undefined ? { contracts: declarations.contracts } : {}),
    ...(declarations.peerRelations !== undefined
      ? { peerRelations: declarations.peerRelations }
      : {}),
  };
}

type SharedIssueGate = { strictIssueSections?: boolean };
/** Run placement metadata (056 FR-003) rides on the shared record next to `taskLabels`. */
type SharedRunWithPlacement = Coordination.SharedRunRecord & PlacementRunMetadata;
/** Resolves a scope's declarative placement rules when none were set explicitly. */
export type PlacementRulesResolver = (
  scope: SharedScopeRecord,
) => readonly PlacementRule[] | undefined;

type CrossCrewScopeSettings = Pick<SharedScopeInput, 'coordinationMode' | 'pactTimeoutSeconds'>;
interface ResolvedCrossCrewCoordination {
  coordinationMode: CrossCrewArbiterMode;
  pactTimeoutSeconds: number;
  arbiter: CrossCrewArbiter;
}

/**
 * `POSTBOX_SHARED_REPO_PATHS` maps a shared scope's GitHub `owner/repository` to
 * a local checkout of that repository, so the coordinator reads the repository's
 * own `.postbox/crew.yaml` placement rules (056 FR-002/FR-003) exactly as a
 * legacy crew would — e.g. `owner/repo=/srv/checkouts/repo:owner/other=/srv/other`
 * (entries separated like `POSTBOX_REPO_ROOTS`, by the OS path-list delimiter).
 * A scope without an entry has no placement rules; the mapping is the operator's
 * statement of which checkout is authoritative for which repository, never the
 * coordinator's working directory. Parsed once when the coordinator is built, so
 * a malformed mapping fails at startup rather than at the first admission.
 */
export const SHARED_REPO_PATHS_ENV = 'POSTBOX_SHARED_REPO_PATHS';

/**
 * Parse {@link SHARED_REPO_PATHS_ENV} into `owner/repository` (lower-case, as
 * GitHub compares names) -> checkout. A malformed entry or a relative path is an
 * operator error that must never degrade into "no rules" for the scope it was
 * meant to pin, so the whole mapping is rejected with a typed error naming the
 * variable instead of skipping the entry; the first entry for a repository wins.
 * Values are never echoed: they are configuration, and the message reaches API
 * and webhook diagnostics.
 */
export function parseSharedRepoPaths(value: string | undefined): ReadonlyMap<string, string> {
  const mapped = new Map<string, string>();
  for (const entry of (value ?? '').split(delimiter)) {
    if (entry.trim() === '') continue;
    const separator = entry.indexOf('=');
    const key = separator > 0 ? entry.slice(0, separator).trim().toLowerCase() : '';
    const path = separator > 0 ? entry.slice(separator + 1).trim() : '';
    const [owner, repository, ...rest] = key.split('/');
    if (!owner || !repository || rest.length || !isAbsolute(path))
      throw new PostboxError(
        'INVALID_BODY',
        `${SHARED_REPO_PATHS_ENV} entries must be owner/repository=absolute-path`,
      );
    if (!mapped.has(key)) mapped.set(key, path);
  }
  return mapped;
}

/** Rules attached to a scope record by an older settings client or the operator. */
function attachedPlacementRules(scope: SharedScopeRecord): readonly PlacementRule[] {
  const holders: unknown[] = [
    (scope as { placement?: unknown }).placement,
    (scope as { config?: unknown }).config,
  ];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue;
    const placement = 'rules' in holder ? holder : (holder as { placement?: unknown }).placement;
    if (placement && typeof placement === 'object' && 'rules' in placement)
      return validatePlacementConfig(placement).rules;
  }
  return [];
}
const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

function sharedFields<T extends SharedEnvelope>(
  input: T,
): Omit<T, keyof SharedEnvelope | 'expectedRevision'> {
  const fields = { ...input };
  for (const key of ['contractVersion', 'requestId', 'correlationId', 'expectedRevision'])
    Reflect.deleteProperty(fields, key);
  return fields;
}

/** Dedicated credential, scope and grant checks precede persistence/replay. */
export class SharedService {
  readonly tenantId: string;
  readonly webhooks: SharedReconciler;
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: SharedConfiguration,
    private readonly actors: ActorService,
    private readonly presence: PresenceService,
    private readonly bus: BusService,
    private readonly wakeup: WakeupRegistry,
    private readonly missionControlUrl?: string,
    private readonly placementRulesResolver?: PlacementRulesResolver,
    crossCrewArbiters: readonly CrossCrewArbiter[] = [],
  ) {
    validateSharedConfiguration(config);
    for (const arbiter of [new HybridPeerArbiter(), ...crossCrewArbiters])
      this.crossCrewArbiters.set(arbiter.mode, arbiter);
    this.sharedRepoPaths = parseSharedRepoPaths(process.env[SHARED_REPO_PATHS_ENV]);
    this.tenantId = `shared:${config.collaborationId}`;
    this.webhooks = new SharedReconciler(store, clock, config, {
      observe: () => this.observeConnections(),
      authorize: (bearer, scopeId, permission) => {
        const { credential } = this.authenticate(bearer);
        reject(credential.permissions.some((p) => p === permission || p === 'operator'));
        return { credential, scope: this.scope(credential, scopeId) };
      },
      admit: (bearer, input, scopeRevision, fence) =>
        this.admit(
          bearer,
          parseSharedInput('admit', input) as Coordination.SharedAdmitInput,
          this.authenticate(bearer).principal,
          { scopeRevision, fence },
        ),
      project: (bearer, runId, fence) => this.projectAutomatically(bearer, runId, fence),
    });
  }

  private readonly telemetryInvalidationListeners = new Set<(tenantId: string) => void>();
  private readonly crossCrewArbiters = new Map<CrossCrewArbiterMode, CrossCrewArbiter>();
  /** Explicit per-scope placement rules; they take precedence over any resolver. */
  private readonly scopePlacementRules = new Map<string, readonly PlacementRule[]>();
  /** Checkouts the operator mapped to repositories, keyed by lower-case `owner/repository`. */
  private readonly sharedRepoPaths: ReadonlyMap<string, string>;
  /** Built on first mapped use from the process configuration, like every other crew-file reader. */
  private crewFileReader: ProjectConfigService | undefined;

  /** Resolve both new and persisted scope settings without writing or invoking policy. */
  resolveCrossCrewCoordination(scope: CrossCrewScopeSettings): ResolvedCrossCrewCoordination {
    const coordinationMode =
      scope.coordinationMode === undefined ? 'hybrid' : scope.coordinationMode;
    const pactTimeoutSeconds =
      scope.pactTimeoutSeconds === undefined ? 600 : scope.pactTimeoutSeconds;
    if (coordinationMode !== 'hybrid' && coordinationMode !== 'team_lead')
      throw new PostboxError('BAD_REQUEST', 'invalid cross-crew coordination mode');
    if (!Number.isSafeInteger(pactTimeoutSeconds) || pactTimeoutSeconds <= 0)
      throw new PostboxError('BAD_REQUEST', 'pact timeout must be a positive safe integer');
    const arbiter = this.crossCrewArbiters.get(coordinationMode);
    if (!arbiter)
      throw new PostboxError(
        'UNSUPPORTED_CAPABILITY',
        `no cross-crew arbiter registered for ${coordinationMode}`,
      );
    return { coordinationMode, pactTimeoutSeconds, arbiter };
  }

  /**
   * Pins the declarative placement rules for one scope (056 FR-003). Rules are
   * validated like `.postbox/crew.yaml`; invalid input names the offending rule.
   */
  setScopePlacementRules(scopeId: string, rules: readonly PlacementRule[]): void {
    this.scopePlacementRules.set(scopeId, validatePlacementConfig({ rules }).rules);
  }

  /**
   * Precedence: explicit rules -> resolver -> the mapped repository's own
   * `.postbox/crew.yaml` -> rules attached to the scope -> none.
   */
  private placementRules(scope: SharedScopeRecord): readonly PlacementRule[] {
    const explicit = this.scopePlacementRules.get(scope.scopeId);
    if (explicit) return explicit;
    const resolved = this.placementRulesResolver?.(scope);
    if (resolved) return resolved;
    return this.repositoryPlacementRules(scope) ?? attachedPlacementRules(scope);
  }

  /**
   * Placement rules from the repository's own `.postbox/crew.yaml` (056
   * FR-002/FR-003), read through the same confined reader a legacy crew uses —
   * `lstat` + `O_NOFOLLOW`, the size bound, full validation, and the
   * `POSTBOX_REPO_ROOTS` allowlist in multi-tenant mode — whenever the operator
   * mapped this scope to a local checkout through {@link SHARED_REPO_PATHS_ENV}.
   * A symlinked, oversized or malformed file therefore fails closed with its
   * typed error instead of silently routing specialist work to any host. The
   * file is read afresh at every admission, plan and amendment, so a coordinator
   * restart or an edited rule needs no cache to expire. `undefined` when the
   * operator mapped no checkout for the scope.
   */
  private repositoryPlacementRules(scope: SharedScopeRecord): readonly PlacementRule[] | undefined {
    const repoPath = this.sharedRepoPaths.get(`${scope.owner}/${scope.repository}`.toLowerCase());
    if (repoPath === undefined) return undefined;
    // Honors the engine's crew-file byte limit; the reader takes the repo-root
    // allowlist and auth mode from the environment itself, as every other
    // ProjectConfigService does.
    this.crewFileReader ??= new ProjectConfigService(loadConfig(process.env, this.config));
    return this.crewFileReader.read(repoPath).placement?.rules ?? [];
  }

  /**
   * Rule-derived tags first, then the planner's own, so a planner can only add
   * requirements. A planner tag the merge rejects (not a registrable capability
   * tag, e.g. `qa`) was honored by the plan contract before placement rules
   * existed; it is kept, because a rule may only ever add a requirement. The
   * result stays within the 31-tag ceiling every capability list shares.
   */
  private static unionCapabilities(derived: readonly string[], planner: readonly string[]) {
    if (!derived.length) return [...planner];
    const merged = mergeRequiredCapabilities(derived, planner);
    for (const tag of planner)
      if (!merged.includes(tag) && merged.length < MAX_CAPABILITY_TAGS) merged.push(tag);
    return merged;
  }

  /**
   * The capabilities a planned task requires: rule-derived tags for the task's
   * own paths and the run's issue labels, unioned with the planner's own tags so
   * a planner can only add requirements. Reviewer tags follow the same rule for
   * the `reviewer` role (unrestricted unless a rule names it). When no rule
   * matches, the planner's tags are kept exactly as submitted.
   */
  private placedTask(
    metadata: Coordination.SharedRunRecord,
    task: Coordination.SharedPlanTask,
    rules: readonly PlacementRule[],
  ): { capabilities: string[]; reviewCapabilities: string[]; paths: string[] } {
    const paths = extractPathsFromText(`${task.title}\n${task.description}`);
    const context = {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      paths,
    };
    const union = (role: 'dev' | 'reviewer', planner: string[]) =>
      SharedService.unionCapabilities(
        evaluatePlacementCapabilities(rules, { ...context, role }),
        planner,
      );
    return {
      paths,
      capabilities: union('dev', task.capabilities),
      reviewCapabilities: union('reviewer', task.reviewCapabilities),
    };
  }

  /** Rule-derived `pm` capabilities recorded at admission (056 FR-003); empty when no rule matched. */
  private planningCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).planningCapabilities ?? [];
  }

  private qaCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).qaCapabilities ?? [];
  }

  /**
   * 056 FR-004: every waiting item whose required capabilities no online,
   * non-draining, role-granted host advertises. Evaluated live against current
   * sessions, so a notice clears as soon as the item is claimed or an eligible
   * host registers, without any stored state to expire.
   */
  capabilityStarvation(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
  ): CapabilityStarvationNotice[] {
    const run = this.store.getCrewRun(this.tenantId, metadata.runId);
    if (!run || ['done', 'failed', 'stopped'].includes(run.state)) return [];
    if (metadata.reconciliation?.blocked) return [];
    const now = this.clock.now().getTime();
    // Sessions are listed once per role: a dashboard with many waiting items must
    // not clone the scope's session list for each of them.
    const hostsByRole = new Map<Coordination.CanonicalSharedRole, { capabilities: string[] }[]>();
    const hosts = (role: Coordination.CanonicalSharedRole) => {
      let eligible = hostsByRole.get(role);
      if (!eligible) {
        eligible = this.store
          .listSharedSessions(this.tenantId, scope.scopeId)
          .flatMap((session) =>
            session.status === 'active' &&
            Date.parse(session.expiresAt) > now &&
            session.activity !== 'draining' &&
            hasRole(session, role)
              ? [{ capabilities: session.capabilities }]
              : [],
          );
        hostsByRole.set(role, eligible);
      }
      return eligible;
    };
    const live = (assignment: Coordination.SharedAssignmentRecord) =>
      this.held(assignment) && !this.leaseExpired(assignment);
    const assignments = metadata.coordination?.assignments ?? [];
    const notices: CapabilityStarvationNotice[] = [];
    const record = (
      label: string,
      required: string[],
      candidates: readonly { capabilities?: readonly string[] }[],
    ) => {
      const diagnostic = evaluateCapabilityStarvation(required, candidates);
      if (diagnostic) notices.push({ label, diagnostic });
    };
    if (metadata.planningState === 'queued' && !this.questionBlocks(metadata))
      record('Planning', this.planningCapabilitiesOf(metadata), hosts('planner'));
    // One task list serves every readiness check below (prerequisites would
    // otherwise re-clone the whole run per task).
    const tasks = this.store.listTasks(metadata.runId);
    for (const task of tasks) {
      const label = metadata.taskLabels[task.id];
      if (!label) continue;
      const claimed = (kind: Coordination.SharedAssignmentKind) =>
        assignments.some(
          (a) => a.kind === kind && a.taskId === task.id && a.attempt === task.attempt && live(a),
        );
      if (
        (task.state === 'ready' || task.state === 'blocked') &&
        this.prerequisites(metadata, scope, task, tasks) &&
        !claimed('work')
      )
        record(label.title, label.capabilities, hosts('worker'));
      else if (
        task.state === 'completed' &&
        !this.accepted(metadata, scope, task) &&
        !this.questionBlocks(metadata, task.id) &&
        this.outcomeFor(metadata, task)?.sourceDigest &&
        !claimed('review')
      )
        record(`${label.title} (review)`, label.reviewCapabilities, hosts('reviewer'));
    }
    if (
      metadata.qaState === 'in_qa' &&
      !this.questionBlocks(metadata) &&
      !assignments.some(
        (a) =>
          a.kind === 'qa' &&
          a.attempt === metadata.qaAttempt &&
          a.reviewedIntegrationSha === metadata.reviewedIntegrationSha &&
          live(a),
      )
    )
      record('QA', this.qaCapabilitiesOf(metadata), hosts('qa'));
    return notices;
  }

  /**
   * Run-level QA capabilities: issue labels plus every planned task's paths,
   * unioned across amendments so rule-derived tags are never weakened.
   */
  private unionQaCapabilities(
    metadata: Coordination.SharedRunRecord,
    rules: readonly PlacementRule[],
    paths: readonly string[],
  ): void {
    const derived = evaluatePlacementCapabilities(rules, {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      paths,
      role: 'qa',
    });
    const qaCapabilities = mergeRequiredCapabilities(this.qaCapabilitiesOf(metadata), derived);
    if (qaCapabilities.length) (metadata as SharedRunWithPlacement).qaCapabilities = qaCapabilities;
  }

  onTelemetryInvalidated(listener: (tenantId: string) => void): void {
    this.telemetryInvalidationListeners.add(listener);
  }

  private notifyTelemetryInvalidated(): void {
    this.store.afterCommit(() => {
      for (const listener of this.telemetryInvalidationListeners) listener(this.tenantId);
    });
  }

  missionControlAccess(bearer: string | undefined): {
    tenantId: string;
    scopes: ReadonlySet<string>;
  } {
    const { credential } = this.authenticate(bearer);
    reject(
      credential.permissions.some(
        (permission) =>
          permission === 'watch' || permission === 'audit' || permission === 'operator',
      ),
    );
    const scopes = new Set<string>();
    for (const scopeId of credential.scopeIds) {
      try {
        this.scope(credential, scopeId);
        scopes.add(scopeId);
      } catch (error) {
        if (!(error instanceof PostboxError) || !['NOT_FOUND', 'FORBIDDEN'].includes(error.code))
          throw error;
      }
    }
    return { tenantId: this.tenantId, scopes };
  }

  missionControlAccepted(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    reviews?: readonly Review[],
  ): boolean {
    return this.accepted(metadata, scope, task, reviews);
  }

  private missionControlDashboard(
    runId: string,
    stage: string,
    tasks: Task[],
    openTaskIds: string[],
    contributors: number,
  ): string[] {
    if (!this.missionControlUrl) return [];
    let url: URL;
    try {
      url = new URL(this.missionControlUrl);
    } catch {
      return [];
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = basePath.endsWith('/mission-control') ? basePath : `${basePath}/mission-control`;
    url.search = '';
    url.hash = '';
    url.searchParams.set('run', runId);
    const waves = topologicalWaves(tasks);
    const total = Math.max(0, ...waves.values());
    const current = openTaskIds.length
      ? Math.min(...openTaskIds.map((id) => waves.get(id) ?? 1))
      : total;
    const completed = tasks.length - openTaskIds.length;
    return [
      `[Mission Control](<${url.href.replace(/[<>`]/g, (character) => encodeURIComponent(character))}>)`,
      '',
      '| Stage | Wave | Shipped | Contributors |',
      '| --- | --- | --- | --- |',
      `| ${stage} | ${current} / ${total} | ${completed} / ${tasks.length} | ${contributors} |`,
      '',
    ];
  }

  private authenticate(bearer: string | undefined): {
    principal: SharedPrincipal;
    credential: SharedCredential;
  } {
    const credential =
      bearer && this.config.credentials.find((c) => c.tokenHash === sha256(bearer));
    if (
      !credential ||
      credential.audience !== 'shared-v1' ||
      credential.revokedAt !== null ||
      !Number.isFinite(Date.parse(credential.expiresAt)) ||
      Date.parse(credential.expiresAt) <= this.clock.now().getTime()
    ) {
      throw new PostboxError('UNAUTHENTICATED', 'valid shared bearer credential required');
    }
    const principal = Object.freeze({
      credentialId: credential.id,
      userId: credential.userId,
      poolId: credential.poolId,
      tenantId: this.tenantId,
    });
    return { principal, credential };
  }

  async execute(
    operation: SharedOperation,
    bearer: string | undefined,
    raw: unknown,
  ): Promise<unknown> {
    const { principal, credential } = this.authenticate(bearer);
    const input = parseSharedInput(operation, raw);
    // Repository identity I/O is outside the store transaction; all authority and
    // revisions are checked again after I/O, inside the committing transaction.
    if (operation === 'scope_put') {
      const scope = input as SharedScopeInput;
      this.authorizeScope(credential, scope);
      let verified;
      try {
        verified = await this.config.verifyRepository(scope);
      } catch (error) {
        if (error instanceof PostboxError) throw error;
        throw new PostboxError(
          'EXTERNAL_UNAVAILABLE',
          'repository identity verification unavailable',
        );
      }
      reject(
        verified.installationId === scope.installationId &&
          verified.repositoryId === scope.repositoryId &&
          verified.owner === scope.owner &&
          verified.repository === scope.repository,
        'repository identity mismatch',
      );
    }
    if (operation === 'inbox') return this.inbox(bearer, input as Coordination.SharedInboxInput);
    if (operation === 'admit')
      return this.admit(bearer, input as Coordination.SharedAdmitInput, principal);
    if (operation === 'change_amend')
      return this.changeAmend(bearer, input as Coordination.SharedChangeAmendInput, principal);
    if (operation === 'plan')
      return this.plan(bearer, input as Coordination.SharedPlanInput, principal);
    if (operation === 'reconcile')
      return this.reconcile(bearer, input as Coordination.SharedReconcileInput, principal);
    if (operation === 'question_ask')
      return this.askQuestion(bearer, input as Coordination.SharedQuestionAskInput, principal);
    if (operation === 'question_sync')
      return this.syncQuestions(bearer, input as Coordination.SharedQuestionSyncInput, principal);
    if (operation === 'qa_submit')
      return this.submitQa(bearer, input as Coordination.SharedQaSubmitInput, principal);
    return this.store.transaction(() => {
      const current = this.authenticate(bearer);
      reject(
        current.principal.userId === principal.userId &&
          current.principal.poolId === principal.poolId,
      );
      switch (operation) {
        case 'scope_put':
          return this.scopePut(current.credential, input as SharedScopeInput);
        case 'grant_put':
          return this.grantPut(current.credential, input as SharedGrantInput);
        case 'host_register':
          return this.register(current.credential, input as SharedRegisterInput);
        case 'heartbeat':
          return this.heartbeat(current.credential, input as SharedHeartbeatInput);
        case 'status':
          return this.status(current.credential, input as SharedStatusInput);
        case 'blackboard':
          return this.blackboard(current.credential, input as SharedBlackboardInput);
        case 'claim':
          return this.claim(current.credential, input as Coordination.SharedClaimInput);
        case 'lease_renew':
          return this.renewLease(current.credential, input as Coordination.SharedLeaseRenewInput);
        case 'outcome':
          return this.outcome(current.credential, input as Coordination.SharedOutcomeInput);
        case 'review':
          return this.review(current.credential, input as Coordination.SharedReviewInput);
        case 'recover':
          return this.recover(current.credential, input as Coordination.SharedRecoverInput);
        case 'change_decide':
          return this.changeDecide(
            current.credential,
            input as Coordination.SharedChangeDecideInput,
          );
        case 'change_request':
          return this.changeRequest(
            current.credential,
            input as Coordination.SharedChangeRequestInput,
          );
        case 'inbox_ack':
          return this.ackInbox(current.credential, input as Coordination.SharedInboxAckInput);
      }
    });
  }

  private authorized<T>(
    credential: SharedCredential,
    scopeId: string,
    operation: SharedOperation,
    action: () => T,
  ): T {
    const principal: SharedPrincipal = Object.freeze({
      credentialId: credential.id,
      userId: credential.userId,
      poolId: credential.poolId,
      tenantId: this.tenantId,
    });
    return sharedServiceAccess(principal, scopeId, operation)(action);
  }

  private authorizeScope(
    credential: SharedCredential,
    input: SharedScopeInput,
  ): ResolvedCrossCrewCoordination {
    reject(
      credential.permissions.includes('operator') &&
        credential.scopeIds.includes(input.scopeId) &&
        credential.repositories.some(
          (r) => r.installationId === input.installationId && r.repositoryId === input.repositoryId,
        ),
    );
    reject(
      subset(input.plannerPoolIds, input.allowedPoolIds),
      'planner pools must be explicitly allowed',
    );
    const existing = this.store.getSharedScope(this.tenantId, input.scopeId);
    reject(
      !existing ||
        (existing.installationId === input.installationId &&
          existing.repositoryId === input.repositoryId),
      'scope repository identity is immutable',
    );
    return this.resolveCrossCrewCoordination({
      coordinationMode:
        input.coordinationMode === undefined ? existing?.coordinationMode : input.coordinationMode,
      pactTimeoutSeconds:
        input.pactTimeoutSeconds === undefined
          ? existing?.pactTimeoutSeconds
          : input.pactTimeoutSeconds,
    });
  }
  private scope(
    credential: SharedCredential,
    scopeId: string,
  ): SharedScopeRecord & SharedIssueGate {
    reject(credential.scopeIds.includes(scopeId));
    const scope = this.store.getSharedScope(this.tenantId, scopeId);
    if (!scope) throw new PostboxError('NOT_FOUND', 'scope not found');
    reject(scope.enabled, 'scope is disabled');
    reject(
      credential.repositories.some(
        (repository) =>
          repository.installationId === scope.installationId &&
          repository.repositoryId === scope.repositoryId,
      ),
      'current repository authority required',
    );
    const { coordinationMode, pactTimeoutSeconds } = this.resolveCrossCrewCoordination(scope);
    return { ...scope, coordinationMode, pactTimeoutSeconds };
  }
  private grant(credential: SharedCredential, scope: SharedScopeRecord): SharedGrantRecord {
    reject(
      credential.poolId &&
        credential.permissions.includes('contribute') &&
        scope.allowedPoolIds.includes(credential.poolId),
    );
    const grant = this.store.getSharedGrant(this.tenantId, scope.scopeId, credential.poolId!);
    reject(
      grant?.enabled && grant.ownerUserId === credential.userId,
      'current pool grant required',
    );
    return grant!;
  }
  private replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T {
    const fingerprint = sha256(
      canonicalCrewPayload({ userId: credential.userId, poolId: credential.poolId, input }),
    );
    const previous = this.store.getSharedRequest(
      this.tenantId,
      credential.id,
      operation,
      input.requestId,
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new PostboxError('CONFLICT', 'request ID reused with changed payload');
      return operation === 'claim'
        ? this.openReplay<T>(previous.response)
        : (structuredClone(previous.response) as T);
    }
    const response = action();
    this.store.putSharedRequest({
      tenantId: this.tenantId,
      credentialId: credential.id,
      operation,
      requestId: input.requestId,
      scopeId: input.scopeId,
      correlationId: input.correlationId,
      userId: credential.userId,
      poolId: credential.poolId,
      createdAt: this.clock.now().toISOString(),
      fingerprint,
      response: operation === 'claim' ? this.sealReplay(response) : response,
    });
    this.store.afterCommit(() =>
      logger.info(
        {
          operation,
          correlationId: input.correlationId,
          requestId: input.requestId,
          scopeId: input.scopeId,
          userId: credential.userId,
          poolId: credential.poolId,
          fingerprint,
        },
        'shared operation committed',
      ),
    );
    return response;
  }
  private scopePut(credential: SharedCredential, input: SharedScopeInput & SharedIssueGate) {
    const { coordinationMode, pactTimeoutSeconds } = this.authorizeScope(credential, input);
    return this.replay(credential, 'scope_put', input, () => {
      const existing = this.store.getSharedScope(this.tenantId, input.scopeId);
      if ((existing?.revision ?? 0) !== input.expectedRevision)
        throw new PostboxError('STALE_REVISION', 'scope revision changed');
      const fields = sharedFields(input);
      const now = this.clock.now().toISOString();
      const record: SharedScopeRecord & SharedIssueGate = {
        ...fields,
        coordinationMode,
        pactTimeoutSeconds,
        ...(existing?.mailboxes ? { mailboxes: existing.mailboxes } : {}),
        tenantId: this.tenantId,
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      this.store.putSharedScope(record);
      if (!this.store.getTenant(this.tenantId))
        this.store.insertTenant({ id: this.tenantId, name: this.tenantId, createdAt: now });
      const {
        scopeId,
        revision,
        enabled,
        installationId,
        repositoryId,
        allowedPoolIds,
        requiredChecks,
        plannerPoolIds,
        maxConcurrent,
        acceptedDesignReceiptId,
        qaStage,
        baseBranch,
        strictIssueSections,
      } = record;
      return {
        scopeId,
        revision,
        enabled,
        installationId,
        repositoryId,
        allowedPoolIds,
        requiredChecks,
        plannerPoolIds,
        maxConcurrent,
        acceptedDesignReceiptId,
        coordinationMode,
        pactTimeoutSeconds,
        ...(qaStage === undefined ? {} : { qaStage }),
        ...(baseBranch === undefined ? {} : { baseBranch }),
        ...(strictIssueSections === undefined ? {} : { strictIssueSections }),
      };
    });
  }
  private grantPut(credential: SharedCredential, input: SharedGrantInput) {
    const scope = this.scope(credential, input.scopeId);
    reject(
      credential.permissions.includes('contribute') &&
        credential.poolId === input.poolId &&
        scope.allowedPoolIds.includes(input.poolId),
    );
    reject(
      subset(canonicalRoles(input.roles), canonicalRoles(credential.roles)) &&
        subset(input.capabilities, credential.capabilities) &&
        input.maxConcurrent <= credential.maxConcurrent,
    );
    reject(
      input.workspaces.every(
        (w) =>
          w.repositoryId === scope.repositoryId &&
          credential.workspaces.some((c) => canonicalCrewPayload(c) === canonicalCrewPayload(w)),
      ),
    );
    reject(new Set(input.workspaces.map((w) => w.id)).size === input.workspaces.length);
    const previous = this.store.getSharedGrant(this.tenantId, input.scopeId, input.poolId);
    reject(!previous || previous.ownerUserId === credential.userId);
    for (const grant of this.store.listSharedGrants(this.tenantId, input.scopeId)) {
      reject(
        grant.poolId === input.poolId ||
          !grant.workspaces.some((w) => input.workspaces.some((next) => next.id === w.id)),
        'workspace is owned by another pool',
      );
    }
    return this.replay(credential, 'grant_put', input, () => {
      if ((previous?.revision ?? 0) !== input.expectedRevision)
        throw new PostboxError('STALE_REVISION', 'grant revision changed');
      const fields = sharedFields(input);
      const now = this.clock.now().toISOString();
      const record: SharedGrantRecord = {
        ...fields,
        tenantId: this.tenantId,
        ownerUserId: credential.userId,
        revision: (previous?.revision ?? 0) + 1,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      this.store.putSharedGrant(record);
      const {
        scopeId,
        poolId,
        ownerUserId,
        revision,
        enabled,
        roles,
        capabilities,
        maxConcurrent,
      } = record;
      return {
        scopeId,
        poolId,
        ownerUserId,
        revision,
        enabled,
        roles,
        capabilities,
        workspaceIds: record.workspaces.map((w) => w.id),
        maxConcurrent,
      };
    });
  }
  private profile(
    credential: SharedCredential,
    scope: SharedScopeRecord,
    roles: SharedRegisterInput['roles'],
    capabilities: string[],
    workspaceIds: string[],
    maxConcurrent: number,
  ): SharedGrantRecord {
    const grant = this.grant(credential, scope);
    reject(
      subset(canonicalRoles(roles), canonicalRoles(grant.roles)) &&
        subset(canonicalRoles(roles), canonicalRoles(credential.roles)) &&
        subset(capabilities, grant.capabilities) &&
        subset(capabilities, credential.capabilities),
    );
    reject(
      maxConcurrent <= grant.maxConcurrent &&
        maxConcurrent <= credential.maxConcurrent &&
        workspaceIds.every((id) =>
          grant.workspaces.some(
            (w) =>
              w.id === id &&
              w.repositoryId === scope.repositoryId &&
              credential.workspaces.some(
                (c) => canonicalCrewPayload(c) === canonicalCrewPayload(w),
              ),
          ),
        ),
    );
    if (canonicalRoles(roles).includes('planner'))
      reject(
        credential.permissions.includes('plan') && scope.plannerPoolIds.includes(grant.poolId),
        'planner requires credential, pool and scope consent',
      );
    return grant;
  }
  private sessionView(session: SharedSessionRecord) {
    const {
      sessionId,
      scopeId,
      userId,
      poolId,
      hostId,
      agentId,
      generation,
      expiresAt,
      status,
      roles,
    } = session;
    return {
      sessionId,
      scopeId,
      userId,
      poolId,
      hostId,
      agentId,
      generation,
      expiresAt,
      status,
      roles,
    };
  }
  private github() {
    if (!this.config.github)
      throw new PostboxError('UNSUPPORTED_CAPABILITY', 'GitHub integration is not configured');
    return this.config.github;
  }
  private asyncCredential(bearer: string | undefined, principal: SharedPrincipal) {
    const { credential } = this.authenticate(bearer);
    reject(
      credential.id === principal.credentialId &&
        credential.userId === principal.userId &&
        credential.poolId === principal.poolId,
      'request identity changed',
    );
    return credential;
  }
  private admissionAuthority(
    bearer: string | undefined,
    scopeId: string,
    principal: SharedPrincipal,
  ) {
    const credential = this.asyncCredential(bearer, principal);
    reject(credential.permissions.some((p) => p === 'operator' || p === 'watch'));
    return { credential, scope: this.scope(credential, scopeId) };
  }
  private async admit(
    bearer: string | undefined,
    input: Coordination.SharedAdmitInput,
    principal: SharedPrincipal,
    automatic?: { scopeRevision: number; fence: () => void },
  ) {
    automatic?.fence();
    const initial = this.admissionAuthority(bearer, input.scopeId, principal);
    if (automatic)
      reject(
        initial.scope.revision === automatic.scopeRevision,
        'automatic scope revision changed',
      );
    await this.github().verifyRepository(initial.scope);
    automatic?.fence();
    const parent = await this.github().getIssue(initial.scope, input.parentIssueNumber);
    automatic?.fence();
    if (
      parent.id !== input.parentIssueId ||
      parent.number !== input.parentIssueNumber ||
      parent.pullRequest ||
      parent.state !== 'open' ||
      !parent.labels.includes(initial.scope.eligibleLabel)
    )
      throw automatic
        ? new AutomaticParentIneligible()
        : new PostboxError('FORBIDDEN', 'eligible parent issue required');
    const result = this.store.transaction(() => {
      automatic?.fence();
      const { credential, scope } = this.admissionAuthority(bearer, input.scopeId, principal);
      reject(scope.revision === initial.scope.revision, 'scope changed during admission');
      return this.replay(credential, 'admit', input, () => {
        const existing = this.store.listSharedRuns(this.tenantId).find((row) => {
          const policy = this.store.getSharedScope(this.tenantId, row.scopeId);
          return (
            row.parentIssueId === input.parentIssueId &&
            policy?.installationId === scope.installationId &&
            policy.repositoryId === scope.repositoryId
          );
        });
        if (existing) {
          reject(existing.scopeId === scope.scopeId, 'parent belongs to another scope');
          return this.status(
            credential,
            { contractVersion: '1.0', correlationId: input.correlationId, runId: existing.runId },
            true,
          );
        }
        // Only new automatic admission needs unambiguous ownership. Use the final App
        // observation and current local policies inside this same atomic commit boundary.
        if (
          automatic &&
          this.store
            .listSharedScopes(this.tenantId)
            .filter(
              (policy) =>
                policy.enabled &&
                policy.installationId === scope.installationId &&
                policy.repositoryId === scope.repositoryId &&
                parent.labels.includes(policy.eligibleLabel),
            ).length > 1
        )
          throw new AutomaticAdmissionConflict();
        const now = this.clock.now().toISOString();
        const runId = newId();
        // 056 FR-003: decide placement once, at admission, from the issue's own
        // labels and body. `pm` capabilities gate planning; `issueLabels` stay on
        // the run so later tasks evaluate against the same admission context.
        const placement = this.placementRules(scope);
        const issueLabels = [
          ...new Set(parent.labels.map((label) => label.trim().toLowerCase()).filter(Boolean)),
        ];
        const issuePaths = extractPathsFromText(`${parent.title}\n${parent.body}`);
        const planningCapabilities = evaluatePlacementCapabilities(placement, {
          issueLabels,
          paths: issuePaths,
          role: 'pm',
        });
        this.store.insertCrewRun({
          id: runId,
          tenantId: this.tenantId,
          brief: (parent.title + '\n' + parent.body).slice(0, 8192),
          workingContext: { repoPath: 'shared:' + scope.repositoryId, isolation: 'shared' },
          config: {
            mode: 'autonomous',
            workerConcurrency: scope.maxConcurrent,
            reviewIterationCap: 3,
            models: {},
          },
          state: 'planning',
          summary: null,
          createdAt: now,
          updatedAt: now,
        });
        const coordinator = this.authorized(credential, scope.scopeId, 'admit', () =>
          this.actors.register(this.tenantId, {
            displayName: 'shared coordinator mailbox',
            kind: 'agent',
          }),
        );
        const metadata: SharedRunWithPlacement = {
          tenantId: this.tenantId,
          runId,
          scopeId: scope.scopeId,
          parentIssueId: parent.id,
          ...(issueLabels.length ? { issueLabels } : {}),
          ...(planningCapabilities.length ? { planningCapabilities } : {}),
          reconciliation: {
            parentHash: sha256(canonicalCrewPayload({ title: parent.title, body: parent.body })),
            parentState: parent.state,
            decisions: {},
          },
          planningAttempt: 0,
          planningState: 'queued',
          stage: 'clarifying',
          qaStage:
            scope.qaStage ??
            (parent.labels.some((label) => label.toLowerCase() === 'postbox')
              ? 'required'
              : undefined),
          baseBranch: scope.baseBranch,
          projectionState: 'pending',
          taskLabels: {},
          memberIdentities: [],
          coordination: {
            coordinatorActorId: coordinator.id,
            invitations: [],
            assignments: [],
            outcomes: [],
            reviewBindings: [],
            quarantines: [],
            recoveries: [],
            invitationGeneration: 0,
          },
          projection: {
            parentIssueNumber: parent.number,
            tasks: {},
            intents: [
              {
                key: 'dashboard',
                kind: 'dashboard',
                marker: `<!-- postbox:${this.tenantId}:${runId}:dashboard -->`,
                state: 'pending',
                generation: 0,
                retries: 0,
                desiredRevision: 0,
                payloadHash: sha256(''),
              },
            ],
          },
        };
        const dashboard = metadata.projection!.intents[0]!;
        dashboard.body = this.dashboard(metadata, scope);
        dashboard.payloadHash = sha256(
          canonicalCrewPayload({ body: dashboard.marker + '\n' + dashboard.body }),
        );
        this.store.putSharedRun(metadata);
        const context = this.boundRun(credential, runId);
        const findings = scope.strictIssueSections
          ? validateIssueSections(parent.body, true).filter(
              (check) => check.severity === 'blocking' && classifyAttention(check.code).ownerNeeded,
            )
          : [];
        if (findings.length)
          this.openQuestion(context, {
            question: 'What product behavior and acceptance criteria should this issue specify?',
            numberedQuestions: findings.map(
              ({ section }) => `What should the ${section} section specify?`,
            ),
            reasonCategory: 'user_behavior_scope',
            impactedBoundary: 'Product scope and acceptance criteria',
          });
        else this.publishInvitation(credential, context, 'planning', input.correlationId, 'admit');
        this.store.putSharedRun(context.metadata);
        return this.status(
          credential,
          { contractVersion: '1.0', correlationId: input.correlationId, runId },
          true,
        );
      });
    });
    if (!automatic && result.ownerNeeded === true) {
      await this.projectQuestion(
        result.runId,
        initial.scope.integrationId,
        input.correlationId,
        () => {
          const current = this.admissionAuthority(bearer, input.scopeId, principal);
          reject(
            current.scope.revision === initial.scope.revision,
            'scope changed during admission',
          );
        },
      );
    }
    return result;
  }
  private planAuthority(
    bearer: string | undefined,
    input: Coordination.SharedPlanInput,
    principal: SharedPrincipal,
  ) {
    const credential = this.asyncCredential(bearer, principal);
    reject(credential.permissions.includes('plan'));
    const context = this.currentAssignment(credential, input, 'planning');
    const design = this.designAuthorization(
      context.scope,
      input.runId,
      input.designReviewReceiptId,
    );
    if (
      design.manifestDigest !== input.designManifestDigest ||
      design.registryRevision !== input.expectedDesignRegistryRevision ||
      canonicalCrewPayload(design) !== canonicalCrewPayload(context.assignment.designAuthorization)
    )
      throw new PostboxError('DESIGN_NOT_ACCEPTED', 'current pinned design authorization required');
    return { ...context, credential };
  }
  private validateSharedPlan(tasks: Coordination.SharedPlanTask[]) {
    validatePlan(
      tasks.map((t) => ({ id: t.key, description: t.description, dependsOn: t.dependsOn })),
    );
    const integration = tasks.filter((t) => t.integration);
    if (integration.length !== 1)
      throw new PostboxError('INVALID_PLAN', 'exactly one integration task required');
    const byKey = new Map(tasks.map((t) => [t.key, t]));
    const ancestors = new Set<string>();
    const walk = (key: string) => {
      for (const dependency of byKey.get(key)!.dependsOn)
        if (!ancestors.has(dependency)) {
          ancestors.add(dependency);
          walk(dependency);
        }
    };
    walk(integration[0]!.key);
    if (ancestors.size !== tasks.length - 1)
      throw new PostboxError('INVALID_PLAN', 'integration must depend on all tasks');
    if (tasks.some((t) => t.existingIssueId && !t.substantial))
      throw new PostboxError('INVALID_PLAN', 'small tasks remain checklists');
  }
  /** Called only within the final authorized plan/amendment transaction, before its first write. */
  private arbitratePlan(
    context: ReturnType<SharedService['boundRun']>,
    plan: Coordination.SharedPlannerProposal,
    ids: ReadonlyMap<string, string>,
    now: string,
  ) {
    const { scope, run } = context;
    const { arbiter, coordinationMode, pactTimeoutSeconds } =
      this.resolveCrossCrewCoordination(scope);
    const sources = this.crossCrewRunSources(scope.scopeId, true);
    const local = sources.find((source) => source.runId === run.id);
    const localTasks = new Map(local?.tasks?.map((task) => [task.taskId, task]));
    const entries: BlackboardRunEntry[] = sources
      .filter((source) => source.runId !== run.id)
      .map((source) => ({
        ...source,
        title: source.brief,
        territory: [...(source.territory ?? [])],
        contracts: [...(source.contracts ?? [])],
        tasks: [...(source.tasks ?? [])],
        decisions: [...(source.decisions ?? [])],
      }));
    const peers = new Map(entries.map((entry) => [entry.runId, entry]));
    const peer = (runId: string) => {
      const entry = peers.get(runId);
      if (!entry) throw new PostboxError('BAD_REQUEST', 'Unknown cross-crew peer run');
      return entry;
    };
    const upstream = (runId: string, taskId?: string) => {
      const entry = peer(runId);
      if (taskId !== undefined && !entry.tasks.some((task) => task.taskId === taskId))
        throw new PostboxError('BAD_REQUEST', 'Unknown cross-crew upstream task ID');
    };
    // Validate declarations even if the selected policy would simply allow the plan.
    for (const relation of [
      ...(plan.peerRelations ?? []),
      ...plan.tasks.flatMap((task) => task.peerRelations ?? []),
    ]) {
      upstream(relation.targetRunId, relation.upstreamTaskId);
      if (
        relation.taskKeys !== undefined &&
        (!relation.taskKeys.length || relation.taskKeys.some((key) => !ids.has(key)))
      )
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew task selection');
    }
    // The local entry maps proposal keys to the IDs that this transaction will persist.
    entries.push({
      runId: run.id,
      title: run.brief,
      state: run.state,
      territory: plan.territory ?? [],
      contracts: plan.contracts ?? [],
      tasks: plan.tasks.map((task) => ({
        taskId: ids.get(task.key)!,
        key: task.key,
        title: task.title,
        description: task.description,
        state: localTasks.get(ids.get(task.key)!)?.state ?? 'blocked',
        territory: task.territory ?? [],
        contracts: task.contracts ?? [],
        dependsOn: task.dependsOn.map((key) => ids.get(key)!),
      })),
      decisions: [...(local?.decisions ?? [])],
      createdAt: run.createdAt,
      updatedAt: now,
    });
    const existingPacts = this.store.listCrossCrewPacts(this.tenantId, scope.scopeId);
    const existingDependencies = this.store.listCrossCrewDependencies(this.tenantId, scope.scopeId);
    // A policy must not mutate the plan or the ledger used for independent validation.
    const directive = arbiter.evaluatePlan(
      structuredClone({
        tenantId: this.tenantId,
        scopeId: scope.scopeId,
        runId: run.id,
        runCreatedAt: run.createdAt,
        now,
        pactTimeoutSeconds,
        blackboard: { scopeId: scope.scopeId, generatedAt: now, entries },
        pacts: existingPacts,
        dependencies: existingDependencies,
        plan,
        previousTasks: local?.tasks,
      }),
    );
    if (!directive) throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew plan directive');
    if (directive.kind === 'negotiate_pact')
      throw new PostboxError('UNSUPPORTED_CAPABILITY', 'Cross-crew negotiation is not implemented');
    if (directive.kind !== 'allow' && directive.kind !== 'apply_pact')
      throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew plan directive');
    const pacts = directive.kind === 'apply_pact' ? directive.pacts : [];
    const dependencies = directive.kind === 'apply_pact' ? directive.dependencies : [];
    if (!Array.isArray(pacts) || !Array.isArray(dependencies))
      throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew plan records');
    const nativeIds = new Set(ids.values());
    const validateTerms = (terms: CrossCrewDependencyTerms, targetRunId?: string) => {
      if (
        !terms ||
        typeof terms !== 'object' ||
        Array.isArray(terms) ||
        terms.dependentRunId !== run.id ||
        (terms.dependentTaskId !== undefined && !nativeIds.has(terms.dependentTaskId)) ||
        (targetRunId !== undefined && terms.upstreamRunId !== targetRunId) ||
        !['wait_only', 'rebase_onto_peer'].includes(terms.gitMode)
      )
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew dependency target');
      upstream(terms.upstreamRunId, terms.upstreamTaskId);
    };
    const termsKey = (terms: CrossCrewDependencyTerms) =>
      canonicalCrewPayload([
        terms.dependentRunId,
        terms.dependentTaskId,
        terms.upstreamRunId,
        terms.upstreamTaskId,
        terms.gitMode,
      ]);
    const persistedTerms = new Set(
      existingDependencies
        .filter(
          (dependency) =>
            dependency.tenantId === this.tenantId &&
            dependency.scopeId === scope.scopeId &&
            dependency.state !== 'cancelled',
        )
        .map(termsKey),
    );
    const deduplicationKey = (taskId: string, terms: CrossCrewDependencyTerms) =>
      canonicalCrewPayload([taskId, termsKey(terms)]);
    const existingDeduplications = new Set<string>();
    for (const pact of existingPacts) {
      if (
        pact.tenantId !== this.tenantId ||
        pact.scopeId !== scope.scopeId ||
        pact.proposerRunId !== run.id ||
        pact.state !== 'accepted' ||
        pact.kind !== 'deduplicate' ||
        !pact.terms.dependencies?.length ||
        !pact.terms.dependencies.every(
          (terms) =>
            terms.dependentRunId === run.id &&
            terms.upstreamRunId === pact.targetRunId &&
            persistedTerms.has(termsKey(terms)),
        )
      )
        continue;
      for (const id of pact.terms.taskIds)
        for (const terms of pact.terms.dependencies)
          if (terms.dependentTaskId === undefined || terms.dependentTaskId === id)
            existingDeduplications.add(deduplicationKey(id, terms));
    }
    const coordinationTargets = new Set<string>();
    const pactIds = new Set<string>();
    const acceptedTerms = new Set<string>();
    for (const pact of pacts) {
      try {
        validateCrossCrewPact(pact);
      } catch {
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew pact record');
      }
      if (
        pact.tenantId !== this.tenantId ||
        pact.scopeId !== scope.scopeId ||
        pact.proposerRunId !== run.id ||
        pact.arbiterMode !== coordinationMode ||
        pact.state !== 'accepted'
      )
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew pact target or state');
      peer(pact.targetRunId);
      if (pactIds.has(pact.pactId) || existingPacts.some((row) => row.pactId === pact.pactId))
        throw new PostboxError('CONFLICT', 'Cross-crew pact ID already exists');
      pactIds.add(pact.pactId);
      if (pact.kind !== 'sequence' && pact.kind !== 'deduplicate')
        throw new PostboxError(
          'UNSUPPORTED_CAPABILITY',
          `Cross-crew ${pact.kind} is not implemented`,
        );
      if (
        typeof pact.terms.reason !== 'string' ||
        !Array.isArray(pact.terms.dependencies) ||
        !pact.terms.dependencies.length ||
        (pact.kind === 'deduplicate' &&
          (!Array.isArray(pact.terms.taskIds) ||
            !pact.terms.taskIds.length ||
            pact.terms.taskIds.some((id) => !nativeIds.has(id))))
      )
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew pact terms');
      for (const terms of pact.terms.dependencies) {
        validateTerms(terms, pact.targetRunId);
        acceptedTerms.add(termsKey(terms));
      }
      if (
        pact.kind === 'deduplicate' &&
        pact.terms.taskIds.some(
          (id) =>
            !pact.terms.dependencies!.some(
              (dependency) =>
                dependency.dependentTaskId === undefined || dependency.dependentTaskId === id,
            ),
        )
      )
        throw new PostboxError('BAD_REQUEST', 'Deduplicated tasks require peer dependencies');
      if (pact.kind === 'deduplicate')
        for (const id of pact.terms.taskIds)
          if (
            pact.terms.dependencies.some(
              (terms) =>
                (terms.dependentTaskId === undefined || terms.dependentTaskId === id) &&
                !existingDeduplications.has(deduplicationKey(id, terms)),
            )
          )
            coordinationTargets.add(id);
    }
    const depIds = new Set<string>();
    const returnedTerms = new Set<string>();
    for (const dependency of dependencies) {
      try {
        validateCrossCrewDependency(dependency);
      } catch {
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew dependency record');
      }
      if (
        dependency.tenantId !== this.tenantId ||
        dependency.scopeId !== scope.scopeId ||
        dependency.state !== 'waiting' ||
        dependency.satisfiedBranch !== undefined ||
        dependency.satisfiedSha !== undefined
      )
        throw new PostboxError('BAD_REQUEST', 'Invalid cross-crew dependency scope or state');
      validateTerms(dependency);
      if (
        depIds.has(dependency.depId) ||
        existingDependencies.some((row) => row.depId === dependency.depId)
      )
        throw new PostboxError('CONFLICT', 'Cross-crew dependency ID already exists');
      const key = termsKey(dependency);
      if (persistedTerms.has(key) || returnedTerms.has(key))
        throw new PostboxError('CONFLICT', 'Cross-crew dependency terms already exist');
      depIds.add(dependency.depId);
      returnedTerms.add(key);
      // A new whole-run obligation also targets existing tasks outside the affected graph.
      if (dependency.dependentTaskId === undefined)
        for (const id of localTasks.keys()) coordinationTargets.add(id);
      else coordinationTargets.add(dependency.dependentTaskId);
    }
    if (
      [...returnedTerms].some((terms) => !acceptedTerms.has(terms)) ||
      [...acceptedTerms].some((terms) => !returnedTerms.has(terms) && !persistedTerms.has(terms))
    )
      throw new PostboxError(
        'BAD_REQUEST',
        'Cross-crew dependencies must match accepted pact terms',
      );
    // Reused obligations leave work unchanged; newly coordinated existing work must be mutable.
    for (const id of coordinationTargets) {
      const task = localTasks.get(id);
      if (
        task &&
        (['claimed', 'in_progress', 'completed'].includes(task.state) ||
          context.coordination.assignments.some(
            (assignment) => assignment.taskId === id && this.held(assignment),
          ))
      )
        throw new PostboxError('CONFLICT', 'claimed or accepted work is immutable');
    }
    // Check all scope edges, including disconnected/pre-existing cycles and terminal peers.
    if (
      wouldCreateCrossCrewCycle({
        tenantId: this.tenantId,
        scopeId: scope.scopeId,
        existing: existingDependencies,
        proposed: dependencies,
      })
    )
      throw new PostboxError('CONFLICT', 'Cross-crew dependency cycle');
    return { pacts, dependencies, coordinationMode };
  }
  private persistPlanCoordination(
    runId: string,
    arbitration: ReturnType<SharedService['arbitratePlan']>,
    now: string,
  ) {
    const decidedBy = `cross-crew:${arbitration.coordinationMode}`;
    for (const pact of arbitration.pacts) {
      this.store.putCrossCrewPact({ ...pact, decidedBy });
      const taskIds =
        pact.kind === 'deduplicate'
          ? pact.terms.taskIds
          : pact.kind === 'sequence'
            ? pact.terms.dependencies.map((dependency) => dependency.dependentTaskId ?? null)
            : [];
      for (const taskId of new Set(taskIds))
        this.store.insertTaskDecision({
          id: newId(),
          tenantId: this.tenantId,
          crewRunId: runId,
          taskId,
          decisionClass: 'B',
          question: `How should this plan coordinate with peer ${pact.targetRunId}?`,
          choice: `${pact.kind}: ${pact.targetRunId}`,
          rationale: pact.terms.reason,
          alternativesRejected: ['Execute the work independently of the peer'],
          decidedBy,
          createdAt: now,
        });
    }
    for (const dependency of arbitration.dependencies)
      this.store.putCrossCrewDependency(dependency);
  }
  private async plan(
    bearer: string | undefined,
    input: Coordination.SharedPlanInput,
    principal: SharedPrincipal,
  ) {
    const initial = this.store.transaction(() => this.planAuthority(bearer, input, principal));
    const tasks = input.tasks.map((task) =>
      input.tasks.length === 1
        ? {
            ...task,
            integration: true,
            substantial: task.substantial && Boolean(task.existingIssueId),
          }
        : task,
    );
    try {
      this.validateSharedPlan(tasks);
    } catch (error) {
      if (error instanceof PostboxError && error.code === 'INVALID_PLAN')
        throw new PostboxError('BAD_REQUEST', 'invalid shared initial task graph');
      throw error;
    }
    const previous = this.store.getSharedRequest(
      this.tenantId,
      initial.credential.id,
      'plan',
      input.requestId,
    );
    const existing = new Map<string, GitHubIssue>();
    if (!previous) {
      for (const task of tasks.filter((t) => t.existingIssueId)) {
        const issue = await this.github().findIssue(initial.scope, task.existingIssueId!);
        if (issue.pullRequest || issue.state !== 'open')
          throw new PostboxError('FORBIDDEN', 'existing task issue is not eligible');
        const parent = await this.github().parent(initial.scope, issue.number);
        if (parent && parent.id !== initial.metadata.parentIssueId)
          throw new PostboxError('CONFLICT', 'existing issue has another parent');
        existing.set(task.key, issue);
      }
    }
    return this.store.transaction(() => {
      const context = this.planAuthority(bearer, input, principal);
      return this.replay(
        context.credential,
        'plan',
        { ...input, scopeId: context.scope.scopeId },
        () => {
          if (this.questionBlocks(context.metadata))
            throw new PostboxError('CONFLICT', 'waiting on GitHub issue author');
          if (this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision)
            throw new PostboxError('STALE_REVISION', 'graph revision changed');
          if (
            context.metadata.planningState === 'planned' ||
            this.store.listTasks(input.runId).length
          )
            throw new PostboxError('CONFLICT', 'initial graph already committed');
          if (!context.metadata.projection)
            throw new PostboxError('CONFLICT', 'admitted GitHub mapping required');
          // 056 FR-003: every planned task gets the rule-derived capabilities for
          // its own paths (plus the run's issue labels) before anything else
          // reads them, so the planner can only ever add requirements.
          const placement = this.placementRules(context.scope);
          const placed = new Map(
            tasks.map((task) => [task.key, this.placedTask(context.metadata, task, placement)]),
          );
          const attached = new Set<string>();
          for (const task of tasks) {
            if (task.selectedMemberId) {
              const identity = context.metadata.memberIdentities.find(
                (m) => m.memberId === task.selectedMemberId && m.role === 'worker',
              );
              const session =
                identity && this.store.getSharedSession(this.tenantId, identity.sessionId);
              reject(
                session &&
                  session.status === 'active' &&
                  hasRole(session, 'worker') &&
                  subset(placed.get(task.key)!.capabilities, session.capabilities),
                'selected member must be eligible',
              );
            }
            if (task.existingIssueId) {
              if (
                attached.has(task.existingIssueId) ||
                task.existingIssueId === context.metadata.parentIssueId
              )
                throw new PostboxError('CONFLICT', 'issue reused in graph');
              attached.add(task.existingIssueId);
              if (
                this.store
                  .listSharedRuns(this.tenantId)
                  .some(
                    (row) =>
                      row.projection &&
                      Object.values(row.projection.tasks).some(
                        (t) => t.issueId === task.existingIssueId,
                      ),
                  )
              )
                throw new PostboxError('CONFLICT', 'issue already mapped to another task');
            }
          }
          const ids = new Map(tasks.map((t) => [t.key, newId()]));
          const now = this.clock.now().toISOString();
          const arbitration = this.arbitratePlan(
            context,
            {
              tasks,
              territory: input.territory,
              contracts: input.contracts,
              peerRelations: input.peerRelations,
            },
            ids,
            now,
          );
          const declarations = context.metadata as Coordination.SharedRunRecord &
            CrossCrewDeclarations;
          if (input.territory !== undefined) declarations.territory = input.territory;
          if (input.contracts !== undefined) declarations.contracts = input.contracts;
          context.metadata.requiredChecks = [...context.scope.requiredChecks];
          const projection = context.metadata.projection;
          // Issues first; relationships follow all durable issue intents.
          const intents: Coordination.SharedProjectionIntent[] = [];
          for (const task of tasks) {
            const id = ids.get(task.key)!;
            const issue = existing.get(task.key);
            const marker = `<!-- postbox:${this.tenantId}:${input.runId}:task:${id} -->`;
            this.store.insertTask({
              id,
              tenantId: this.tenantId,
              crewRunId: input.runId,
              description: task.description,
              dependsOn: task.dependsOn.map((k) => ids.get(k)!),
              role: 'worker',
              state: 'blocked',
              claimedBy: null,
              attempt: 0,
              createdAt: now,
              updatedAt: now,
            });
            context.metadata.taskLabels[id] = {
              key: task.key,
              title: task.title,
              capabilities: placed.get(task.key)!.capabilities,
              reviewCapabilities: placed.get(task.key)!.reviewCapabilities,
              integration: task.integration,
              ...(task.selectedMemberId ? { selectedMemberId: task.selectedMemberId } : {}),
              ...(task.territory !== undefined ? { territory: task.territory } : {}),
              ...(task.contracts !== undefined ? { contracts: task.contracts } : {}),
            };
            projection.tasks[id] = {
              substantial: task.substantial,
              marker,
              ...(issue ? { issueId: issue.id, issueNumber: issue.number } : {}),
            };
            if (task.substantial) {
              const body = marker + '\n' + escapeMarkdown(task.description);
              intents.push({
                key: 'issue:' + id,
                kind: 'issue',
                taskId: id,
                marker,
                state: 'pending',
                generation: 0,
                retries: 0,
                desiredRevision: 0,
                title: task.title,
                body,
                payloadHash: sha256(canonicalCrewPayload({ title: task.title, body })),
              });
            }
          }
          this.unionQaCapabilities(
            context.metadata,
            placement,
            [...placed.values()].flatMap(({ paths }) => paths),
          );
          for (const task of tasks.filter((t) => t.substantial)) {
            const id = ids.get(task.key)!;
            intents.push({
              key: 'child:' + id,
              kind: 'child',
              taskId: id,
              marker: '',
              state: 'pending',
              generation: 0,
              retries: 0,
              desiredRevision: 0,
              payloadHash: sha256(
                canonicalCrewPayload({ parentIssueId: context.metadata.parentIssueId, taskId: id }),
              ),
            });
            for (const dep of task.dependsOn.filter(
              (k) => tasks.find((t) => t.key === k)!.substantial,
            ))
              intents.push({
                key: 'dependency:' + id + ':' + ids.get(dep),
                kind: 'dependency',
                taskId: id,
                dependencyId: ids.get(dep)!,
                marker: '',
                state: 'pending',
                generation: 0,
                retries: 0,
                desiredRevision: 0,
                payloadHash: sha256(
                  canonicalCrewPayload({ taskId: id, dependencyId: ids.get(dep)! }),
                ),
              });
          }
          projection.intents = [
            ...intents,
            ...projection.intents.filter((i) => i.kind === 'dashboard' || i.kind === 'question'),
          ];
          context.metadata.planningState = 'planned';
          context.metadata.stage = 'in_dev';
          context.metadata.projectionState = 'pending';
          this.store.updateCrewRun({
            ...context.run,
            ...(input.territory !== undefined ? { territory: input.territory } : {}),
            state: 'executing',
            updatedAt: now,
          });
          this.persistPlanCoordination(input.runId, arbitration, now);
          this.refreshReady(context.credential, context, input.correlationId, 'plan');
          const revision = this.store.getCrewRevision(this.tenantId, input.runId);
          for (const intent of intents) intent.desiredRevision = revision;
          const dashboard = projection.intents.find((i) => i.kind === 'dashboard')!;
          if (!['sending', 'uncertain', 'blocked'].includes(dashboard.state)) {
            dashboard.body = this.dashboard(context.metadata, context.scope);
            dashboard.payloadHash = sha256(
              canonicalCrewPayload({ body: dashboard.marker + '\n' + dashboard.body }),
            );
            dashboard.desiredRevision = revision;
            dashboard.state = 'pending';
          }
          this.store.putSharedRun(context.metadata);
          return this.status(context.credential, {
            contractVersion: '1.0',
            correlationId: input.correlationId,
            runId: input.runId,
            sessionId: input.sessionId,
            generation: input.generation,
          });
        },
      );
    });
  }
  private dashboard(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): string {
    const run = this.store.getCrewRun(this.tenantId, metadata.runId)!;
    const updated = [run.updatedAt];
    const assignments = metadata.coordination?.assignments ?? [];
    for (const assignment of assignments) updated.push(assignment.updatedAt);
    const tasks = this.store.listTasks(run.id);
    const openTaskIds: string[] = [];
    const rows = tasks.map((task) => {
      updated.push(task.updatedAt);
      const view = this.taskView(metadata, scope, task);
      if (view.state !== 'accepted') openTaskIds.push(task.id);
      const issue = metadata.projection!.tasks[task.id];
      const outcome = metadata.coordination?.outcomes.find(
        (o) => o.taskId === task.id && o.attempt === task.attempt,
      );
      if (outcome) updated.push(outcome.completedAt);
      const references = (outcome?.artifacts ?? []).flatMap((artifact) => {
        if (!artifact.shareWithTaskIds.includes(task.id) || !this.artifactAllowed(artifact))
          return [];
        const uri = new URL(artifact.uri);
        // Public projection carries explicit reference metadata only. Private
        // query/fragment credentials, notes and artifact bytes stay private.
        if (!['http:', 'https:'].includes(uri.protocol) || uri.search || uri.hash) return [];
        const link = uri.href.replace(/[`<>\s]/g, (c) => encodeURIComponent(c));
        return [`  ${artifact.kind}: <${link}> SHA256 ${artifact.digest}`];
      });
      return [
        `- [${view.state === 'accepted' ? 'x' : ' '}] ${escapeMarkdown(view.title)} — ${view.state} (attempt ${task.attempt})${issue?.issueNumber ? ' #' + issue.issueNumber : ''}`,
        ...references,
      ].join('\n');
    });
    const stage =
      metadata.ownerNeeded && metadata.waitReason === 'waiting_on_github_author'
        ? 'Needs Author'
        : run.state === 'done' && !metadata.deliveryPr
          ? 'Complete'
          : (
              {
                clarifying: 'Clarifying',
                queued: 'Queued',
                in_dev: 'In Dev',
                in_review: 'Code Review',
                in_qa: 'In QA',
                delivered: 'Delivered',
              } satisfies Record<PipelineStage, string>
            )[metadata.stage ?? (tasks.length ? 'in_dev' : 'clarifying')];
    const members = metadata.memberIdentities.flatMap((identity) => {
      const session = this.store.getSharedSession(this.tenantId, identity.sessionId);
      if (!session) return [];
      const member = this.store.getCrewMember(this.tenantId, identity.memberId);
      updated.push(session.updatedAt);
      const memberTime = assignments
        .filter((a) => a.memberId === identity.memberId)
        // Renewal changes a lease timestamp, not the member's activity. A
        // completed/reviewed/fenced assignment does carry a newer state.
        .map((a) => (a.state === 'active' ? a.createdAt : a.updatedAt))
        .concat(member?.lastHeartbeatAt ?? [])
        .sort()
        .at(-1);
      if (memberTime) updated.push(memberTime);
      const activity =
        !memberTime || session.updatedAt > memberTime
          ? session.activity
          : (member?.currentActivity ?? session.activity);
      return [
        `- ${identity.role} #${identity.number}: ${escapeMarkdown(session.userId)} / ${escapeMarkdown(session.poolId)} / ${escapeMarkdown(session.hostId)} — ${escapeMarkdown(activity)}`,
      ];
    });
    const blockers = metadata
      .projection!.intents.filter(
        (i) => i.kind !== 'dashboard' && ['uncertain', 'blocked'].includes(i.state),
      )
      .map((i) => `- ${i.kind}: ${i.state} (${i.lastError ?? 'awaiting verification'})`);
    const notices = this.capabilityStarvation(metadata, scope);
    return [
      `Shared crew ${metadata.runId}`,
      `State: ${run.state}; planning: ${metadata.planningState}; revision: ${this.store.getCrewRevision(this.tenantId, run.id)}`,
      `Stage: ${stage}`,
      ...(notices.length ? ['Specialist host waits'] : []),
      ...renderCapabilityStarvationNotice(notices),
      ...(metadata.waitReason === 'waiting_on_operator_triage' &&
      this.deliveryEnabled(metadata, scope)
        ? ['Delivery is waiting on GitHub integration verification or PR support.']
        : []),
      ...(metadata.deliveryPr ? [`Delivery PR: #${metadata.deliveryPr.prNumber}`] : []),
      ...this.missionControlDashboard(run.id, stage, tasks, openTaskIds, members.length),
      rows.length ? 'Tasks' : 'Awaiting planner',
      ...rows,
      'Contributors',
      ...members,
      ...this.changes(run.id)
        .filter((c) => c.view.state !== 'applied')
        .map(
          (c) =>
            `- Change ${c.view.requestId}: ${c.view.state}; ${escapeMarkdown(c.blocker.classification)} — ${escapeMarkdown(c.blocker.reason)}${c.decisionReason ? ' — ' + escapeMarkdown(c.decisionReason) : ''}`,
        ),
      ...blockers,
      ...Object.values(metadata.reconciliation?.decisions ?? {}).map(
        (note) => `- Owner decision: ${escapeMarkdown(note)}`,
      ),
      `Updated: ${updated.sort().at(-1)}`,
    ].join('\n');
  }
  private questionBlocks(metadata: Coordination.SharedRunRecord, taskId?: string): boolean {
    return (metadata.questions ?? []).some(
      (question) => question.status === 'open' && (!question.taskId || question.taskId === taskId),
    );
  }

  private questionAuthority(
    credential: SharedCredential,
    input: Coordination.SharedQuestionAskInput,
  ): string | undefined {
    const context = this.boundRun(credential, input.runId);
    reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
    if (input.taskId) {
      const task = this.store.getTask(this.tenantId, input.taskId);
      if (task?.crewRunId !== input.runId)
        throw new PostboxError('NOT_FOUND', 'affected task not found');
      if (this.accepted(context.metadata, context.scope, task))
        throw new PostboxError('CONFLICT', 'accepted work cannot be parked for a question');
    }
    if (credential.permissions.includes('operator')) return undefined;
    reject(input.sessionId !== undefined && input.generation !== undefined);
    const session = this.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId!,
      input.generation!,
    );
    const owned = context.coordination.assignments.filter(
      (assignment) =>
        assignment.credentialId === credential.id &&
        assignment.sessionId === session.sessionId &&
        assignment.generation === session.generation &&
        assignment.state === 'active' &&
        session.workspaceIds.includes(assignment.workspaceId) &&
        !this.leaseExpired(assignment),
    );
    const worker =
      input.taskId &&
      hasRole(session, 'worker') &&
      owned.find(
        (assignment) =>
          assignment.kind === 'work' &&
          assignment.taskId === input.taskId &&
          this.store.getTask(this.tenantId, input.taskId!)?.attempt === assignment.attempt,
      );
    const planner =
      hasRole(session, 'planner') &&
      credential.permissions.includes('plan') &&
      owned.find(
        (assignment) =>
          assignment.kind === 'planning' &&
          assignment.planningAttempt === context.metadata.planningAttempt,
      );
    const assignment = worker || planner;
    if (!assignment)
      throw new PostboxError(
        'FORBIDDEN',
        'an active PM or Dev assignment is required to ask GitHub',
      );
    return assignment.assignmentId;
  }

  private openQuestion(
    context: ReturnType<SharedService['boundRun']>,
    input: Pick<
      Coordination.SharedQuestionAskInput,
      'taskId' | 'question' | 'numberedQuestions' | 'reasonCategory' | 'impactedBoundary'
    >,
    relinquishedAssignmentId?: string,
  ) {
    const { metadata, run, coordination } = context;
    if (!metadata.projection || ['done', 'failed', 'stopped'].includes(run.state))
      throw new PostboxError('CONFLICT', 'run cannot accept a GitHub question');
    if (
      metadata.questions?.some(
        (thread) => thread.status === 'open' && thread.taskId === input.taskId,
      )
    )
      throw new PostboxError('CONFLICT', 'a GitHub question is already open for this work');
    const now = this.clock.now().toISOString();
    const question: Coordination.GitHubQuestionThread = {
      questionId: newId(),
      runId: run.id,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      githubIssueNumber: metadata.projection.parentIssueNumber,
      question: input.question.trim(),
      ...(input.numberedQuestions
        ? { numberedQuestions: input.numberedQuestions.map((text) => text.trim()) }
        : {}),
      reasonCategory: input.reasonCategory,
      impactedBoundary: input.impactedBoundary.trim(),
      askedAt: now,
      status: 'open',
    };
    (metadata.questions ??= []).push(question);
    metadata.projection.intents.push(
      createGitHubQuestionIntent(question, this.store.getCrewRevision(this.tenantId, run.id)),
    );
    if (metadata.projectionState === 'confirmed') metadata.projectionState = 'pending';
    metadata.waitReason = waitingOnAuthor;
    metadata.ownerNeeded = true;
    const held = coordination.assignments.filter(
      (assignment) =>
        this.held(assignment) &&
        (input.taskId ? assignment.taskId === input.taskId : assignment.kind === 'planning'),
    );
    // A live owner's ask hands back their lease. It cannot release a different assignment.
    for (const assignment of held)
      this.fenceAssignment(
        context,
        assignment,
        waitingOnAuthor,
        now,
        assignment.assignmentId === relinquishedAssignmentId ? 'released' : 'unconfirmed',
      );
    if (held.some((assignment) => assignment.kind === 'planning')) {
      metadata.planningAttempt++;
      metadata.planningState = 'queued';
    }
    if (input.taskId) {
      const task = this.store.getTask(this.tenantId, input.taskId)!;
      if (
        held.some((assignment) => assignment.kind === 'work' && assignment.attempt === task.attempt)
      )
        this.store.updateTask({ ...task, state: 'blocked', claimedBy: null, updatedAt: now });
    } else this.store.updateCrewRun({ ...run, state: 'paused', updatedAt: now });
    this.store.putSharedRun(metadata);
    this.notify(context.scope.scopeId);
    return question;
  }

  private async askQuestion(
    bearer: string | undefined,
    input: Coordination.SharedQuestionAskInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => {
      const credential = this.asyncCredential(bearer, principal);
      const context = this.boundRun(credential, input.runId);
      reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
      if (!credential.permissions.includes('operator')) {
        reject(input.sessionId !== undefined && input.generation !== undefined);
        this.currentSession(credential, context.scope.scopeId, input.sessionId!, input.generation!);
      }
      return { ...context, credential };
    };
    const { question, scope } = this.store.transaction(() => {
      const context = authorize();
      const { credential, scope } = context;
      const question = this.replay(
        credential,
        'question_ask',
        { ...input, scopeId: scope.scopeId },
        () => {
          const relinquishedAssignmentId = this.questionAuthority(credential, input);
          return this.openQuestion(context, input, relinquishedAssignmentId);
        },
      );
      return { question, scope };
    });
    await this.projectQuestion(input.runId, scope.integrationId, input.correlationId, () => {
      reject(
        authorize().scope.revision === scope.revision,
        'scope changed during question projection',
      );
    });
    return (
      this.store
        .getSharedRun(this.tenantId, input.runId)
        ?.questions?.find((thread) => thread.questionId === question.questionId) ?? question
    );
  }

  private async projectQuestion(
    runId: string,
    integrationId: string,
    correlationId: string,
    authorize: () => void,
  ) {
    if (!this.config.github) return;
    try {
      await this.webhooks.withLease(integrationId, async (fence) => {
        const current = () => {
          fence();
          authorize();
        };
        await this.projector().reconcile(runId, current, (metadata, scope) =>
          this.dashboard(metadata, scope),
        );
      });
    } catch (error) {
      logger.warn(
        {
          correlationId,
          runId,
          code: error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE',
        },
        'GitHub question projection deferred',
      );
    }
  }

  private projector() {
    return new SharedGitHubProjector(this.store, this.clock, this.github(), this.tenantId);
  }

  private questionView(metadata: Coordination.SharedRunRecord) {
    return {
      runId: metadata.runId,
      questions: metadata.questions ?? [],
      ...(metadata.waitReason ? { waitReason: metadata.waitReason } : {}),
      ...(metadata.ownerNeeded !== undefined ? { ownerNeeded: metadata.ownerNeeded } : {}),
    };
  }

  private async syncQuestions(
    bearer: string | undefined,
    input: Coordination.SharedQuestionSyncInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => this.reconcileAuthority(bearer, principal, input.runId);
    const initial = authorize();
    const envelope = { ...input, scopeId: initial.scope.scopeId };
    const previous = this.store.getSharedRequest(
      this.tenantId,
      initial.credential.id,
      'question_sync',
      input.requestId,
    );
    const result = () => {
      const { credential, metadata } = authorize();
      return this.replay(credential, 'question_sync', envelope, () => this.questionView(metadata));
    };
    if (previous) return this.store.transaction(result);
    await this.webhooks.withLease(initial.scope.integrationId, async (fence) => {
      const current = () => {
        fence();
        return authorize();
      };
      if (await this.observeRemote(input.runId, current)) {
        await this.ingestQuestionAnswers(current, input.correlationId, 'question_sync');
        await this.projector().reconcile(input.runId, current, (metadata, scope) =>
          this.dashboard(metadata, scope),
        );
      }
    });
    return this.store.transaction(result);
  }

  private reconcileAuthority(
    bearer: string | undefined,
    principal: SharedPrincipal,
    runId: string,
  ) {
    const credential = this.asyncCredential(bearer, principal);
    reject(
      credential.permissions.some(
        (permission) => permission === 'operator' || permission === 'reconcile',
      ),
    );
    return { credential, ...this.boundRun(credential, runId) };
  }

  private async ingestQuestionAnswers(
    authorize: () => ReturnType<SharedService['reconcileAuthority']>,
    correlationId: string,
    operation: 'reconcile' | 'question_sync',
  ) {
    const { scope, metadata } = authorize();
    const questions = metadata.questions?.filter(
      (question) => question.status === 'open' && question.questionCommentId,
    );
    if (!questions?.length || !metadata.projection) return;
    const github = this.github();
    const number = metadata.projection.parentIssueNumber;
    const currentAuthority = () => {
      const current = authorize();
      if (
        current.scope.revision !== scope.revision ||
        current.metadata.parentIssueId !== metadata.parentIssueId ||
        current.metadata.projection?.parentIssueNumber !== number
      )
        throw new PostboxError('STALE_REVISION', 'GitHub question authority changed');
      return current;
    };
    const details = await github.getIssueDetails?.(scope, number);
    currentAuthority();
    if (
      details &&
      (details.id !== metadata.parentIssueId ||
        details.pullRequest ||
        !details.labels.includes(scope.eligibleLabel))
    )
      throw new PostboxError('FORBIDDEN', 'GitHub question parent changed');
    const hints = this.store
      .listSharedWebhooks(this.tenantId, scope.integrationId)
      .filter(
        (delivery) =>
          delivery.state !== 'blocked' &&
          delivery.installationId === scope.installationId &&
          delivery.repositoryIds.includes(scope.repositoryId) &&
          delivery.issue?.id === metadata.parentIssueId &&
          delivery.issue.number === number,
      );
    const comments = (await github.listIssueCommentsDetailed?.(scope, number)) ?? [];
    currentAuthority();
    type Candidate = {
      comment: Coordination.SharedGitHubComment;
      standing?: { authorLogin?: string; assigneeLogins?: string[] };
      editedParentHash?: string;
      observedAt?: string;
    };
    const candidates = new Map<string, Candidate>();
    for (const comment of comments) candidates.set(comment.id, { comment, standing: details });
    for (const hint of hints) {
      if (hint.event !== 'issue_comment' || !hint.comment || !hint.issueActor) continue;
      candidates.set(hint.comment.id, {
        comment: hint.comment,
        standing: { authorLogin: hint.issueAuthorLogin, assigneeLogins: hint.issueAssigneeLogins },
        observedAt: hint.receivedAt,
      });
    }
    // A removed label alone carries no answer. Require a changed issue and an
    // authenticated actor who removed the label or edited the issue after removing it.
    if (
      hints.some(
        (hint) =>
          hint.event === 'issues' &&
          hint.issueBodySha256 &&
          hint.issueLabels &&
          !hint.issueLabels.includes('needs-author'),
      )
    ) {
      const parent = details ?? (await github.getIssue(scope, number));
      currentAuthority();
      const hash = sha256(canonicalCrewPayload({ title: parent.title, body: parent.body }));
      if (
        parent.id === metadata.parentIssueId &&
        !parent.labels.includes('needs-author') &&
        hash !== metadata.reconciliation?.parentHash
      ) {
        const bodyDigest = sha256(parent.body);
        for (const hint of hints) {
          if (
            hint.event !== 'issues' ||
            !hint.issueActor ||
            hint.issueBodySha256 !== bodyDigest ||
            !hint.issueLabels ||
            hint.issueLabels.includes('needs-author')
          )
            continue;
          candidates.set('issue:' + hint.deliveryId, {
            comment: {
              id: 'issue:' + hint.deliveryId,
              ...hint.issueActor,
              body: parent.body,
              authorAssociation: 'NONE',
            },
            standing: {
              authorLogin: hint.issueAuthorLogin,
              assigneeLogins: hint.issueAssigneeLogins,
            },
            observedAt: hint.receivedAt,
            editedParentHash: hash,
          });
        }
      }
    }
    for (const question of questions) {
      for (const candidate of candidates.values()) {
        const { comment, editedParentHash } = candidate;
        const time = Date.parse(comment.createdAt ?? candidate.observedAt ?? '');
        if (
          (Number.isFinite(time) &&
            Math.floor(time / 1000) < Math.floor(Date.parse(question.askedAt) / 1000)) ||
          (editedParentHash && !Number.isFinite(time)) ||
          !comment.body.trim() ||
          (!editedParentHash &&
            (!/^[1-9][0-9]{0,29}$/.test(comment.id) ||
              BigInt(comment.id) <= BigInt(question.questionCommentId!)))
        )
          continue;
        let granted = isAuthorizedQuestionResponder(comment, candidate.standing);
        if (
          !granted &&
          editedParentHash &&
          isGitHubLogin(comment.userLogin) &&
          github.checkCollaboratorStanding
        ) {
          const collaborator = await github.checkCollaboratorStanding(scope, comment.userLogin);
          currentAuthority();
          granted = isAuthorizedQuestionResponder(comment, candidate.standing, collaborator);
        }
        if (!granted) continue;
        if (
          this.store.transaction(() =>
            this.recordQuestionAnswer(
              currentAuthority(),
              question,
              candidate,
              correlationId,
              operation,
            ),
          )
        )
          break;
      }
    }
  }

  private recordQuestionAnswer(
    context: ReturnType<SharedService['reconcileAuthority']>,
    question: Coordination.GitHubQuestionThread,
    answer: { comment: Coordination.SharedGitHubComment; editedParentHash?: string },
    correlationId: string,
    operation: 'reconcile' | 'question_sync',
  ): boolean {
    const { metadata, run, credential, scope } = context;
    const current = metadata.questions?.find((thread) => thread.questionId === question.questionId);
    if (
      !current ||
      current.status !== 'open' ||
      current.questionCommentId !== question.questionCommentId ||
      metadata.reconciliation?.blocked
    )
      return false;
    const { comment, editedParentHash } = answer;
    if (editedParentHash && metadata.reconciliation?.parentHash === editedParentHash) return false;
    const source = editedParentHash ? { editedParentHash } : { commentId: comment.id };
    const decisionId = sha256(canonicalCrewPayload({ runId: run.id, ...source }));
    if (
      this.store.listTaskDecisions(this.tenantId, run.id).some((entry) => entry.id === decisionId)
    )
      return false;
    const login = comment.userLogin.toLowerCase();
    const now = this.clock.now().toISOString();
    this.store.appendTaskDecisions(this.tenantId, [
      {
        id: decisionId,
        tenantId: this.tenantId,
        crewRunId: run.id,
        taskId: current.taskId ?? null,
        decisionClass: 'C',
        question: current.question,
        choice: fenceGitHubReplyAsData(login, comment.id, comment.body),
        rationale: editedParentHash
          ? 'Verified GitHub issue clarification'
          : 'Verified GitHub issue reply',
        alternativesRejected: [],
        decidedBy: 'github:@' + login,
        createdAt: now,
      },
    ]);
    current.status = 'answered';
    current.answeredByLogin = login;
    if (!editedParentHash) current.answerCommentId = comment.id;
    if (editedParentHash && metadata.reconciliation) {
      metadata.reconciliation.parentHash = editedParentHash;
      delete metadata.reconciliation.decisions.scope;
    }
    if (!metadata.questions?.some((thread) => thread.status === 'open')) {
      metadata.ownerNeeded = false;
      metadata.waitReason = 'none';
    }
    if (!current.taskId && run.state === 'paused' && !this.questionBlocks(metadata)) {
      this.store.updateCrewRun({
        ...run,
        state: this.store.listTasks(run.id).length ? 'executing' : 'planning',
        updatedAt: now,
      });
      if (metadata.planningState === 'queued')
        this.resumePlanning(
          credential,
          context,
          correlationId,
          operation,
          'GitHub clarification received',
        );
    }
    this.refreshReady(credential, context, correlationId, operation);
    this.store.putSharedRun(metadata);
    this.notify(scope.scopeId);
    return true;
  }

  private async observeRemote(runId: string, authorize: () => void): Promise<boolean> {
    const initial = this.store.getSharedRun(this.tenantId, runId)!;
    const scope = this.store.getSharedScope(this.tenantId, initial.scopeId)!;
    const block = (reason: 'opted_out' | 'repository_revoked') =>
      this.store.transaction(() => {
        authorize();
        const metadata = this.store.getSharedRun(this.tenantId, runId)!;
        const state = (metadata.reconciliation ??= { decisions: {} });
        state.blocked = reason;
        state.decisions.authority = `${reason}; execution quarantined, explicit operator decision and safe recovery required`;
        metadata.projectionState = 'blocked';
        for (const assignment of metadata.coordination?.assignments ?? []) {
          if (!['active', 'suspect'].includes(assignment.state)) continue;
          assignment.state = 'suspect';
          assignment.updatedAt = this.clock.now().toISOString();
          if (
            !metadata.coordination!.quarantines.some(
              (q) => q.assignmentId === assignment.assignmentId,
            )
          )
            metadata.coordination!.quarantines.push({
              assignmentId: assignment.assignmentId,
              scopeId: assignment.scopeId,
              poolId: assignment.poolId,
              hostId: assignment.hostId,
              workspaceId: assignment.workspaceId,
              reason: 'repository policy revoked; explicit recovery required',
            });
        }
        this.store.putSharedRun(metadata);
        this.notify(scope.scopeId);
        return false;
      });
    let parent: GitHubIssue;
    try {
      authorize();
      const verified = await this.config.verifyRepository(scope);
      authorize();
      if (
        verified.installationId !== scope.installationId ||
        verified.repositoryId !== scope.repositoryId ||
        verified.owner !== scope.owner ||
        verified.repository !== scope.repository
      )
        return block('repository_revoked');
      parent = await this.github().getIssue(scope, initial.projection!.parentIssueNumber);
      authorize();
    } catch (error) {
      if (error instanceof PostboxError && ['FORBIDDEN', 'NOT_FOUND'].includes(error.code))
        return block('repository_revoked');
      throw error;
    }
    if (parent.id !== initial.parentIssueId || parent.pullRequest)
      return block('repository_revoked');
    if (!parent.labels.includes(scope.eligibleLabel)) return block('opted_out');
    const permitted = this.store.transaction(() => {
      authorize();
      const metadata = this.store.getSharedRun(this.tenantId, runId)!;
      const state = (metadata.reconciliation ??= { decisions: {} });
      const hash = sha256(canonicalCrewPayload({ title: parent.title, body: parent.body }));
      const original = this.store.getCrewRun(this.tenantId, runId)!;
      if (
        (state.parentHash && state.parentHash !== hash) ||
        (!state.parentHash && original.brief !== (parent.title + '\n' + parent.body).slice(0, 8192))
      )
        state.decisions.scope =
          'human parent title/body changed; scope proposal requires an operator decision';
      if ((state.parentState && state.parentState !== parent.state) || parent.state !== 'open')
        state.decisions.state =
          'human close/reopen does not accept or reopen a native attempt; decision required';
      state.parentHash ??= hash;
      state.parentState ??= parent.state;
      this.store.putSharedRun(metadata);
      return !state.blocked;
    });
    if (!permitted) return false;
    const snapshot = this.store.getSharedRun(this.tenantId, runId)!;
    for (const intent of snapshot.projection!.intents.filter(
      (i) => i.state === 'confirmed' && ['child', 'dependency'].includes(i.kind),
    )) {
      const task = snapshot.projection!.tasks[intent.taskId!];
      if (!task?.issueNumber) continue;
      authorize();
      let changed: boolean;
      try {
        if (intent.kind === 'child') {
          const parent = await this.github().parent(scope, task.issueNumber);
          changed = parent?.id !== snapshot.parentIssueId;
        } else {
          const siblings = snapshot.projection!.intents.filter(
            (i) => i.kind === 'dependency' && i.taskId === intent.taskId,
          );
          if (siblings.some((i) => i.state !== 'confirmed')) continue;
          const expected = siblings
            .map((i) => snapshot.projection!.tasks[i.dependencyId!]?.issueId)
            .filter((id): id is string => !!id)
            .sort();
          const listed = (
            await this.github().relation(scope, task.issueNumber, 'dependency')
          ).sort();
          changed = canonicalCrewPayload(expected) !== canonicalCrewPayload(listed);
        }
      } catch (error) {
        if (error instanceof PostboxError && error.code === 'NOT_FOUND') changed = true;
        else throw error;
      }
      authorize();
      if (!changed) continue;
      this.store.transaction(() => {
        authorize();
        const metadata = this.store.getSharedRun(this.tenantId, runId)!;
        const current = metadata.projection!.intents.find((i) => i.key === intent.key);
        if (
          !current ||
          current.state !== 'confirmed' ||
          current.generation !== intent.generation ||
          current.payloadHash !== intent.payloadHash
        )
          return;
        current.state = 'blocked';
        current.lastError = 'CONFLICT';
        (metadata.reconciliation ??= { decisions: {} }).decisions[intent.key] =
          `human native ${intent.kind === 'child' ? 'parent' : 'dependency'} changed; operator decision required`;
        metadata.projectionState = 'blocked';
        this.store.putSharedRun(metadata);
      });
    }
    return true;
  }
  private async projectAutomatically(
    bearer: string,
    runId: string,
    fence: () => void,
  ): Promise<void> {
    const { principal } = this.authenticate(bearer);
    const authorize = () => {
      fence();
      return this.reconcileAuthority(bearer, principal, runId);
    };
    await this.runProjectionPass(authorize, 'automatic-reconcile');
  }

  private async runProjectionPass(
    authorize: () => ReturnType<SharedService['reconcileAuthority']>,
    correlationId: string,
  ) {
    const runId = authorize().run.id;
    if (!(await this.observeRemote(runId, authorize))) {
      return {
        runId,
        revision: this.store.getCrewRevision(this.tenantId, runId),
        confirmed: 0,
        pending: 0,
        uncertain: 0,
        blocked: 1,
      };
    }
    await this.ingestQuestionAnswers(authorize, correlationId, 'reconcile');
    const project = () =>
      this.projector().reconcile(runId, authorize, (metadata, scope) =>
        this.dashboard(metadata, scope),
      );
    const result = await project();
    const before = authorize().metadata;
    this.store.transaction(() => {
      const context = authorize();
      this.refreshReady(context.credential, context, correlationId, 'reconcile');
      this.store.putSharedRun(context.metadata);
    });
    await this.advanceDelivery(authorize, correlationId, 'reconcile');
    const after = authorize().metadata;
    return before.stage !== after.stage ||
      before.qaState !== after.qaState ||
      before.deliveryPr?.prNumber !== after.deliveryPr?.prNumber
      ? project()
      : result;
  }
  private async reconcile(
    bearer: string | undefined,
    input: Coordination.SharedReconcileInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => this.reconcileAuthority(bearer, principal, input.runId);
    const initial = authorize();
    const envelope = { ...input, scopeId: initial.scope.scopeId };
    const cached = this.store.transaction(() => {
      const current = authorize();
      if (
        this.store.getSharedRequest(
          this.tenantId,
          current.credential.id,
          'reconcile',
          input.requestId,
        )
      )
        return this.replay(current.credential, 'reconcile', envelope, () => {
          throw new PostboxError('INTERNAL', 'missing replay');
        });
      return undefined;
    });
    if (cached !== undefined) return cached;
    const rate = this.store.getSharedReconcileLease(this.tenantId, initial.scope.integrationId);
    if (
      rate?.lastError === 'RATE_LIMITED' &&
      rate.nextAttemptAt &&
      Date.parse(rate.nextAttemptAt) > this.clock.now().getTime()
    ) {
      return this.store.transaction(() => {
        const current = authorize();
        const intents = current.metadata.projection!.intents;
        const count = (state: Coordination.SharedProjectionIntent['state']) =>
          intents.filter((i) => i.state === state).length;
        return this.replay(current.credential, 'reconcile', envelope, () => ({
          runId: input.runId,
          revision: this.store.getCrewRevision(this.tenantId, input.runId),
          confirmed: count('confirmed'),
          pending: count('pending'),
          uncertain: count('uncertain') + count('sending'),
          blocked:
            count('blocked') + Object.keys(current.metadata.reconciliation?.decisions ?? {}).length,
        }));
      });
    }
    const result = await this.webhooks.withLease(initial.scope.integrationId, async (fence) => {
      const current = () => {
        fence();
        return authorize();
      };
      return this.runProjectionPass(current, input.correlationId);
    });
    return this.store.transaction(() => {
      const context = authorize();
      return this.replay(context.credential, 'reconcile', envelope, () => result);
    });
  }
  private register(credential: SharedCredential, input: SharedRegisterInput) {
    const scope = this.scope(credential, input.scopeId);
    this.profile(
      credential,
      scope,
      input.roles,
      input.capabilities,
      input.workspaceIds,
      input.maxConcurrent,
    );
    const result = this.replay(credential, 'host_register', input, () => {
      const previous = this.store
        .listSharedSessions(this.tenantId)
        .filter(
          (s) =>
            s.userId === credential.userId &&
            s.poolId === credential.poolId &&
            s.hostId === input.hostId &&
            s.agentId === input.agentId,
        );
      const generation = previous.length ? Math.max(...previous.map((s) => s.generation)) + 1 : 0;
      const now = this.clock.now().toISOString();
      for (const session of previous)
        this.store.putSharedSession({ ...session, status: 'fenced', updatedAt: now });
      for (const metadata of this.store.listSharedRuns(this.tenantId)) this.observeLeases(metadata);
      const fields = sharedFields(input);
      const actor = this.authorized(credential, scope.scopeId, 'host_register', () =>
        this.actors.register(this.tenantId, { displayName: 'shared session', kind: 'agent' }),
      );
      const session: SharedSessionRecord = {
        ...fields,
        actorId: actor.id,
        tenantId: this.tenantId,
        sessionId: newId(),
        credentialId: credential.id,
        userId: credential.userId,
        poolId: credential.poolId!,
        generation,
        expiresAt: new Date(this.clock.now().getTime() + 60_000).toISOString(),
        status: 'active',
        activity: 'registered',
        createdAt: now,
        updatedAt: now,
      };
      this.store.putSharedSession(session);
      this.authorized(credential, scope.scopeId, 'host_register', () =>
        this.presence.heartbeat({ tenantId: this.tenantId, actorId: actor.id }, 'registered'),
      );
      return this.sessionView(session);
    });
    this.currentSession(credential, input.scopeId, result.sessionId, result.generation);
    return result;
  }
  private currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord {
    const scope = this.scope(credential, scopeId);
    const session = this.store.getSharedSession(this.tenantId, sessionId);
    if (
      !session ||
      session.credentialId !== credential.id ||
      session.userId !== credential.userId ||
      session.poolId !== credential.poolId ||
      session.scopeId !== scopeId ||
      session.generation !== generation ||
      session.status !== 'active' ||
      Date.parse(session.expiresAt) <= this.clock.now().getTime()
    ) {
      throw new PostboxError('STALE_ASSIGNMENT', 'session is not current');
    }
    this.profile(
      credential,
      scope,
      session.roles,
      session.capabilities,
      session.workspaceIds,
      session.maxConcurrent,
    );
    return session;
  }
  private heartbeat(credential: SharedCredential, input: SharedHeartbeatInput) {
    const session = this.currentSession(
      credential,
      input.scopeId,
      input.sessionId,
      input.generation,
    );
    return this.replay(credential, 'heartbeat', input, () => {
      const now = this.clock.now().toISOString();
      const updated: SharedSessionRecord = {
        ...session,
        activity: input.activity,
        updatedAt: now,
        expiresAt: new Date(this.clock.now().getTime() + 60_000).toISOString(),
      };
      this.store.putSharedSession(updated);
      this.authorized(credential, input.scopeId, 'heartbeat', () =>
        this.presence.heartbeat(
          { tenantId: this.tenantId, actorId: updated.actorId },
          input.activity,
        ),
      );
      return this.sessionView(updated);
    });
  }
  /** Complete scoped store state; presentation limits belong only to the blackboard API. */
  private crossCrewRunSources(
    scopeId: string,
    inheritTaskDeclarations = false,
  ): BlackboardRunSource[] {
    return this.store.listSharedRuns(this.tenantId).flatMap((metadata): BlackboardRunSource[] => {
      if (metadata.tenantId !== this.tenantId || metadata.scopeId !== scopeId) return [];
      const run = this.store.getCrewRun(this.tenantId, metadata.runId);
      if (!run) return [];
      const declarations = metadata as Coordination.SharedRunRecord & CrossCrewDeclarations;
      const pin = this.store.getRunGitState(this.tenantId, run.id);
      return [
        {
          tenantId: this.tenantId,
          scopeId,
          runId: run.id,
          brief: run.brief,
          state: run.state,
          stage: metadata.stage,
          territory: declarations.territory ?? run.territory,
          contracts: declarations.contracts,
          tasks: this.store
            .listTasks(run.id)
            .filter((task) => task.tenantId === this.tenantId && task.crewRunId === run.id)
            .map((task) => {
              const label = metadata.taskLabels[task.id] as
                (Coordination.SharedTaskDefinition & CrossCrewDeclarations) | undefined;
              return {
                taskId: task.id,
                key: label?.key ?? task.id,
                title: label?.title ?? task.description,
                description: task.description,
                state: task.state,
                // Arbitration needs effective task scope; the awareness view retains declarations.
                territory:
                  label?.territory ??
                  (inheritTaskDeclarations ? (declarations.territory ?? run.territory ?? []) : []),
                contracts:
                  label?.contracts ??
                  (inheritTaskDeclarations ? (declarations.contracts ?? []) : []),
                dependsOn: task.dependsOn,
              };
            }),
          decisions: this.store.listTaskDecisions(this.tenantId, run.id),
          integrationBranch: pin?.integrationBranch,
          integrationSha: pin?.integrationSha,
          deliveryPr: metadata.deliveryPr,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        },
      ];
    });
  }
  private blackboard(credential: SharedCredential, input: SharedBlackboardInput) {
    const scope = this.scope(credential, input.scopeId);
    const observer = credential.permissions.some((p) => p === 'operator' || p === 'audit');
    let session: SharedSessionRecord | undefined;
    if (!observer || input.sessionId !== undefined) {
      reject(input.sessionId !== undefined && input.generation !== undefined);
      session = this.currentSession(credential, scope.scopeId, input.sessionId!, input.generation!);
    }
    if (input.runId !== undefined) {
      const metadata = this.store.getSharedRun(this.tenantId, input.runId);
      if (
        !metadata ||
        metadata.tenantId !== this.tenantId ||
        metadata.scopeId !== scope.scopeId ||
        !this.store.getCrewRun(this.tenantId, input.runId)
      )
        throw new PostboxError('NOT_FOUND', 'run not found');
      if (!observer)
        reject(
          metadata.memberIdentities.some((member) => member.sessionId === session!.sessionId),
          'run participation required',
        );
    }
    // Revalidate scope and session authority even when returning a saved snapshot.
    return this.replay(credential, 'blackboard', input, () => {
      return buildBlackboardSnapshot({
        tenantId: this.tenantId,
        scopeId: scope.scopeId,
        runId: input.runId ?? '',
        now: this.clock.now().toISOString(),
        runs: this.crossCrewRunSources(scope.scopeId),
      });
    });
  }
  private status(credential: SharedCredential, input: SharedStatusInput, admission = false) {
    const metadata = this.store.getSharedRun(this.tenantId, input.runId);
    if (!metadata || !credential.scopeIds.includes(metadata.scopeId))
      throw new PostboxError('NOT_FOUND', 'run not found');
    const scope = this.scope(credential, metadata.scopeId);
    const observer =
      admission || credential.permissions.some((p) => p === 'operator' || p === 'audit');
    let ownSession: SharedSessionRecord | undefined;
    if (!observer) {
      reject(input.sessionId !== undefined && input.generation !== undefined);
      ownSession = this.currentSession(
        credential,
        scope.scopeId,
        input.sessionId!,
        input.generation!,
      );
      reject(
        metadata.memberIdentities.some((m) => m.sessionId === ownSession!.sessionId),
        'run participation required',
      );
    }
    const run = this.store.getCrewRun(this.tenantId, input.runId);
    if (!run) throw new PostboxError('NOT_FOUND', 'run not found');
    this.observeLeases(metadata);
    const members = this.store.listCrewMembers(run.id).flatMap((member) => {
      const identity = metadata.memberIdentities.find((m) => m.memberId === member.id);
      if (!identity || (ownSession && ownSession.sessionId !== identity.sessionId)) return [];
      const session = this.store.getSharedSession(this.tenantId, identity.sessionId);
      if (!session) throw new PostboxError('INTERNAL', 'member session missing');
      return [
        {
          memberId: member.id,
          userId: session.userId,
          poolId: session.poolId,
          hostId: session.hostId,
          agentId: session.agentId,
          role: identity.role,
          number: identity.number,
          activity: member.currentActivity ?? session.activity,
          updatedAt: session.updatedAt,
          status:
            session.status === 'fenced'
              ? 'fenced'
              : session.status === 'suspect'
                ? 'suspect'
                : member.state === 'finished'
                  ? 'available'
                  : 'active',
        },
      ];
    });
    const tasks = this.store.listTasks(run.id).map((task) => this.taskView(metadata, scope, task));
    const decisionsDigest = this.decisionsDigest(metadata, { includeCoordination: true });
    const pacts = this.store.listCrossCrewPacts(this.tenantId, scope.scopeId, { runId: run.id });
    const dependencies = this.store
      .listCrossCrewDependencies(this.tenantId, scope.scopeId)
      .filter(
        (dependency) => dependency.dependentRunId === run.id || dependency.upstreamRunId === run.id,
      );
    return {
      runId: run.id,
      scopeId: scope.scopeId,
      coordinationMode: scope.coordinationMode,
      pactTimeoutSeconds: scope.pactTimeoutSeconds,
      ...declarationView(metadata as Coordination.SharedRunRecord & CrossCrewDeclarations),
      ...(pacts.length ? { pacts } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      revision: this.store.getCrewRevision(this.tenantId, run.id),
      state: run.state,
      parentIssueId: metadata.parentIssueId,
      tasks,
      members,
      projectionState: metadata.projectionState,
      updatedAt: run.updatedAt,
      planningAttempt: metadata.planningAttempt,
      planningState: metadata.planningState,
      ...(metadata.stage && this.deliveryEnabled(metadata, scope) ? { stage: metadata.stage } : {}),
      ...(metadata.questions?.length ? this.questionView(metadata) : {}),
      ...(metadata.waitReason ? { waitReason: metadata.waitReason } : {}),
      ...(metadata.ownerNeeded !== undefined ? { ownerNeeded: metadata.ownerNeeded } : {}),
      ...(metadata.qaState ? { qaState: metadata.qaState, qaAttempt: metadata.qaAttempt } : {}),
      ...(metadata.reviewedIntegrationSha
        ? { reviewedIntegrationSha: metadata.reviewedIntegrationSha }
        : {}),
      ...(metadata.qaReports?.length ? { qaReports: metadata.qaReports } : {}),
      ...(metadata.deliveryPr ? { deliveryPr: metadata.deliveryPr } : {}),
      ...(metadata.followUpIssues?.length ? { followUpIssues: metadata.followUpIssues } : {}),
      ...(decisionsDigest.length ? { decisionsDigest } : {}),
      leases: (metadata.coordination?.assignments ?? [])
        .filter((a) => !ownSession || a.sessionId === ownSession.sessionId)
        .map((a) => ({
          assignmentId: a.assignmentId,
          kind: a.kind,
          runId: a.runId,
          ...(a.kind === 'planning'
            ? { planningAttempt: a.planningAttempt }
            : a.kind === 'qa'
              ? { attempt: a.attempt, reviewedIntegrationSha: a.reviewedIntegrationSha }
              : { taskId: a.taskId, attempt: a.attempt }),
          leaseRevision: a.leaseRevision,
          sessionId: a.sessionId,
          generation: a.generation,
          memberId: a.memberId,
          processInstanceId: a.processInstanceId,
          workspaceId: a.workspaceId,
          leaseExpiresAt: a.leaseExpiresAt,
          state: a.state,
        })),
      ...(metadata.dashboardCommentId ? { dashboardCommentId: metadata.dashboardCommentId } : {}),
    };
  }

  private sealReplay(value: unknown) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.config.replayKey, iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(value), 'utf8'),
      cipher.final(),
    ]);
    return {
      encrypted: true,
      keyId: this.config.keyId,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }
  private openReplay<T>(value: unknown): T {
    try {
      const sealed = value as {
        encrypted: boolean;
        keyId: string;
        iv: string;
        tag: string;
        ciphertext: string;
      };
      if (!sealed.encrypted || sealed.keyId !== this.config.keyId)
        throw new Error('key unavailable');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.config.replayKey,
        Buffer.from(sealed.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
      return JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
          decipher.final(),
        ]).toString('utf8'),
      ) as T;
    } catch {
      throw new PostboxError(
        'UNCERTAIN',
        'claim replay key or ciphertext unavailable; explicit recovery required',
      );
    }
  }
  private boundRun(credential: SharedCredential, runId: string) {
    const metadata = this.store.getSharedRun(this.tenantId, runId);
    if (!metadata) throw new PostboxError('NOT_FOUND', 'run not found');
    const scope = this.scope(credential, metadata.scopeId);
    const run = this.store.getCrewRun(this.tenantId, runId);
    if (!run) throw new PostboxError('NOT_FOUND', 'run not found');
    if (!metadata.coordination)
      throw new PostboxError('CONFLICT', 'run coordination is not initialized');
    return { metadata, scope, run, coordination: metadata.coordination };
  }
  private role(kind: Coordination.SharedAssignmentKind): Coordination.CanonicalSharedRole {
    return assignmentRoles[kind];
  }
  /** Server-owned observation only; neither timeout nor reboot establishes process cessation. */
  private observeConnections() {
    this.store.transaction(() => {
      const now = this.clock.now().toISOString();
      for (const session of this.store.listSharedSessions(this.tenantId))
        if (
          session.status === 'active' &&
          Date.parse(session.expiresAt) <= this.clock.now().getTime()
        )
          this.store.putSharedSession({ ...session, status: 'suspect', updatedAt: now });
      for (const metadata of this.store.listSharedRuns(this.tenantId)) this.observeLeases(metadata);
    });
  }
  private held(assignment: Coordination.SharedAssignmentRecord) {
    return assignment.state === 'active' || assignment.state === 'suspect';
  }
  /** Observation fences unsafe authority; it never requeues native work or releases capacity. */
  private observeLeases(metadata: Coordination.SharedRunRecord) {
    if (!metadata.coordination) return;
    let changed = false;
    for (const assignment of metadata.coordination.assignments) {
      if (assignment.state !== 'active') continue;
      const session = this.store.getSharedSession(this.tenantId, assignment.sessionId);
      if (
        !this.leaseExpired(assignment) &&
        session?.status === 'active' &&
        session.generation === assignment.generation &&
        Date.parse(session.expiresAt) > this.clock.now().getTime()
      )
        continue;
      assignment.state = 'suspect';
      if (assignment.kind === 'planning') metadata.planningState = 'suspect';
      assignment.updatedAt = this.clock.now().toISOString();
      if (
        !metadata.coordination.quarantines.some((q) => q.assignmentId === assignment.assignmentId)
      )
        metadata.coordination.quarantines.push({
          assignmentId: assignment.assignmentId,
          scopeId: assignment.scopeId,
          poolId: assignment.poolId,
          hostId: assignment.hostId,
          workspaceId: assignment.workspaceId,
          reason: 'lease or host session no longer current; explicit recovery required',
        });
      changed = true;
    }
    if (changed) this.store.putSharedRun(metadata);
  }
  private leaseExpired(assignment: Coordination.SharedAssignmentRecord): boolean {
    const now = this.clock.now().getTime();
    return [
      assignment.leaseExpiresAt,
      assignment.noProgressDeadlineAt,
      assignment.continuousDeadlineAt,
    ].some((time) => now >= Date.parse(time));
  }
  private designAuthorization(
    scope: SharedScopeRecord,
    runId: string,
    selector: string,
  ): Coordination.SharedDesignAuthorization {
    const entry = this.config.acceptedDesigns?.find((entry) => entry.receiptId === selector);
    if (
      !entry ||
      !Value.Check(sharedDefinition('AcceptedDesignEntry'), entry) ||
      !entry.enabled ||
      selector !== scope.acceptedDesignReceiptId ||
      !entry.authorizedScopeIds.includes(scope.scopeId) ||
      entry.receipt.id !== selector ||
      entry.receipt.decision !== 'SHIP' ||
      entry.receipt.authorMemberId === entry.receipt.reviewerMemberId ||
      !entry.receipt.validatedByOperatorId ||
      !Number.isSafeInteger(entry.registryRevision) ||
      entry.registryRevision < 0
    ) {
      throw new PostboxError(
        'DESIGN_NOT_ACCEPTED',
        'current independent design authorization required',
      );
    }
    return {
      receiptId: selector,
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
  private requiredChecks(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
  ): string[] {
    return metadata.requiredChecks ?? scope.requiredChecks;
  }
  private outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined {
    return metadata.coordination?.outcomes.find(
      (outcome) =>
        outcome.taskId === task.id &&
        outcome.attempt === task.attempt &&
        outcome.outcome === 'completed',
    );
  }
  private checksPass(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    outcome: Coordination.SharedOutcomeRecord,
  ): boolean {
    return this.requiredChecks(metadata, scope).every((name) =>
      outcome.checks.some((check) => check.name === name && check.status === 'pass'),
    );
  }
  private reviewEvidenceShared(
    taskId: string,
    outcome: Pick<
      Coordination.SharedOutcomeRecord,
      'sourceDigest' | 'evidenceDigest' | 'checks' | 'artifacts'
    >,
  ): boolean {
    const shared = outcome.artifacts.filter((a) => a.shareWithTaskIds.includes(taskId));
    return (
      shared.some((a) => a.kind === 'source' && a.digest === outcome.sourceDigest) &&
      [outcome.evidenceDigest, ...outcome.checks.map((c) => c.evidenceDigest)].every((digest) =>
        shared.some((a) => a.kind === 'evidence' && a.digest === digest),
      )
    );
  }
  private accepted(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    reviews?: readonly Review[],
  ): boolean {
    if (task.state !== 'completed') return false;
    const outcome = this.outcomeFor(metadata, task);
    if (
      !outcome?.sourceDigest ||
      !this.checksPass(metadata, scope, outcome) ||
      !this.reviewEvidenceShared(task.id, outcome)
    )
      return false;
    const coordination = metadata.coordination!;
    const producer = coordination.assignments.find((a) => a.assignmentId === outcome.assignmentId);
    if (!producer || producer.kind !== 'work' || producer.state !== 'completed') return false;
    return (reviews ?? this.store.listReviewsForTask(task.id)).some(
      (review) =>
        review.attempt === task.attempt &&
        review.decision === 'SHIP' &&
        coordination.reviewBindings.some((binding) => {
          if (
            binding.reviewId !== review.id ||
            binding.taskId !== task.id ||
            binding.attempt !== task.attempt ||
            binding.sourceDigest !== outcome.sourceDigest ||
            binding.checksDigest !== outcome.checksDigest ||
            binding.reviewerUserId === producer.userId ||
            binding.reviewerMemberId === producer.memberId
          )
            return false;
          const assignment = coordination.assignments.find(
            (a) => a.assignmentId === binding.assignmentId,
          );
          return (
            assignment?.kind === 'review' &&
            assignment.state === 'reviewed' &&
            assignment.userId === binding.reviewerUserId &&
            assignment.memberId === binding.reviewerMemberId &&
            assignment.sourceDigest === outcome.sourceDigest
          );
        }),
    );
  }
  /** `tasks` may be supplied by a caller that already listed the run, avoiding a clone per task. */
  private prerequisites(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    tasks: Task[] = this.store.listTasks(task.crewRunId),
  ): boolean {
    if (this.questionBlocks(metadata, task.id)) return false;
    // Planning records waits here; fulfilling them and scheduling peers is separate.
    if (
      this.store
        .listCrossCrewDependencies(this.tenantId, scope.scopeId, {
          dependentRunId: metadata.runId,
        })
        .some(
          (dependency) =>
            (dependency.state === 'waiting' || dependency.state === 'upstream_failed') &&
            (dependency.dependentTaskId === undefined || dependency.dependentTaskId === task.id),
        )
    )
      return false;
    if (
      this.changes(task.crewRunId).some(
        (change) =>
          change.view.state !== 'applied' &&
          change.view.state !== 'declined' &&
          change.blocker.affectedTaskIds.includes(task.id),
      )
    )
      return false;
    const label = metadata.taskLabels[task.id];
    const dependencies = label?.integration
      ? tasks.filter((other) => other.id !== task.id).map((other) => other.id)
      : task.dependsOn;
    return dependencies.every((id) => {
      const dependency = tasks.find((t) => t.id === id);
      return dependency !== undefined && this.accepted(metadata, scope, dependency);
    });
  }
  private decisionsDigest(
    metadata: Coordination.SharedRunRecord,
    { includeCoordination = false } = {},
  ): TaskDecisionRecord[] {
    const records = this.store.listTaskDecisions(this.tenantId, metadata.runId);
    // Coordination is independent of worker attempts. Keep it out of worker winner
    // selection, including when a worker recorded the same choice. Delivery retains
    // its existing digest until its separate projection is extended.
    const coordination = new Set(includeCoordination ? records.filter(isCrossCrewDecision) : []);
    const digest = new Set(
      buildSharedDecisionsDigest(
        records.filter((decision) => !coordination.has(decision)),
        metadata.coordination?.outcomes ?? [],
      ),
    );
    return records.filter((decision) => coordination.has(decision) || digest.has(decision));
  }

  private taskDecisions(metadata: Coordination.SharedRunRecord, taskId?: string) {
    return this.store
      .listTaskDecisions(this.tenantId, metadata.runId)
      .filter(
        (decision) =>
          decision.taskId === taskId ||
          (decision.taskId === null &&
            (decision.decisionClass === 'C' || isCrossCrewDecision(decision))),
      );
  }

  private taskView(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    artifacts = false,
  ) {
    const label = metadata.taskLabels[task.id];
    if (!label) throw new PostboxError('INTERNAL', 'task metadata missing');
    const outcome =
      this.outcomeFor(metadata, task) ??
      metadata.coordination?.outcomes.find(
        (o) => o.taskId === task.id && o.attempt === task.attempt && o.outcome === 'failed',
      );
    const changes = this.changes(task.crewRunId).filter((change) =>
      change.blocker.affectedTaskIds.includes(task.id),
    );
    const blocker =
      changes.find((change) => change.view.state === 'pending' || change.view.state === 'approved')
        ?.blocker ??
      (task.state === 'needs_human'
        ? changes.filter((change) => change.view.state === 'declined').at(-1)?.blocker
        : undefined) ??
      (outcome?.outcome === 'failed' ? outcome.blocker : undefined);
    const state = this.accepted(metadata, scope, task)
      ? 'accepted'
      : metadata.questions?.some(
            (question) => question.taskId === task.id && question.status === 'open',
          )
        ? 'needs_decision'
        : task.state === 'completed'
          ? 'awaiting_review'
          : task.state === 'in_progress'
            ? 'claimed'
            : task.state === 'needs_human'
              ? 'needs_decision'
              : task.state;
    const decisions = this.store.listTaskDecisions(this.tenantId, metadata.runId, task.id);
    return {
      taskId: task.id,
      key: label.key,
      title: label.title,
      state,
      attempt: task.attempt,
      dependsOn: task.dependsOn,
      ...declarationView(label as Coordination.SharedTaskDefinition & CrossCrewDeclarations),
      ...(decisions.length ? { decisions } : {}),
      ...(blocker ? { blocker } : {}),
      ...(outcome
        ? {
            sourceDigest: outcome.sourceDigest,
            evidenceDigest: outcome.evidenceDigest,
            checks: outcome.checks,
            ...(artifacts
              ? { artifacts: outcome.artifacts.filter((a) => a.shareWithTaskIds.includes(task.id)) }
              : {}),
          }
        : {}),
    };
  }
  private eligible(
    credential: SharedCredential,
    session: SharedSessionRecord,
    metadata: Coordination.SharedRunRecord,
    invitation: Coordination.SharedInvitationRecord,
  ): boolean {
    if (metadata.reconciliation?.blocked) return false;
    if (
      !hasRole(session, this.role(invitation.kind)) ||
      this.questionBlocks(metadata, invitation.taskId)
    )
      return false;
    const pin =
      metadata.coordination?.replacementWorkspaces?.[
        this.workspaceKey(invitation.kind, invitation.taskId)
      ];
    if (pin && !session.workspaceIds.includes(pin)) return false;
    if (invitation.kind === 'planning')
      return (
        credential.permissions.includes('plan') &&
        subset(this.planningCapabilitiesOf(metadata), session.capabilities)
      );
    if (invitation.kind === 'qa')
      return (
        metadata.qaState === 'in_qa' &&
        invitation.attempt === metadata.qaAttempt &&
        invitation.reviewedIntegrationSha === metadata.reviewedIntegrationSha &&
        this.independentQa(metadata, credential.userId) &&
        subset(this.qaCapabilitiesOf(metadata), session.capabilities)
      );
    const task = invitation.taskId && this.store.getTask(this.tenantId, invitation.taskId);
    if (!task || task.crewRunId !== metadata.runId || task.attempt !== invitation.attempt)
      return false;
    const label = metadata.taskLabels[task.id];
    if (!label) return false;
    const caps = invitation.kind === 'review' ? label.reviewCapabilities : label.capabilities;
    if (!subset(caps, session.capabilities)) return false;
    if (
      invitation.kind === 'work' &&
      label.selectedMemberId &&
      !metadata.memberIdentities.some(
        (m) =>
          m.memberId === label.selectedMemberId &&
          m.sessionId === session.sessionId &&
          m.role === 'worker',
      )
    )
      return false;
    if (invitation.kind === 'review') {
      const outcome = this.outcomeFor(metadata, task);
      const producer = metadata.coordination!.assignments.find(
        (a) => a.assignmentId === outcome?.assignmentId,
      );
      if (
        !outcome?.sourceDigest ||
        !producer ||
        producer.userId === credential.userId ||
        outcome.sourceDigest !== invitation.sourceDigest ||
        outcome.checksDigest !== invitation.checksDigest
      )
        return false;
    }
    return true;
  }
  private independentQa(metadata: Coordination.SharedRunRecord, userId: string): boolean {
    const { outcomes = [], assignments = [] } = metadata.coordination ?? {};
    const tasks = this.store.listTasks(metadata.runId);
    const current = new Set(tasks.map((task) => this.outcomeFor(metadata, task)?.assignmentId));
    return !assignments.some(
      (assignment) =>
        assignment.kind === 'work' &&
        assignment.userId === userId &&
        (current.has(assignment.assignmentId) ||
          outcomes.some(
            (outcome) =>
              outcome.assignmentId === assignment.assignmentId &&
              outcome.outcome === 'completed' &&
              Boolean(
                this.store.getTaskAttemptGit(
                  this.tenantId,
                  metadata.runId,
                  outcome.taskId,
                  outcome.attempt,
                )?.integratedSha,
              ),
          )),
    );
  }
  private member(
    credential: SharedCredential,
    session: SharedSessionRecord,
    context: ReturnType<SharedService['boundRun']>,
    kind: Coordination.SharedAssignmentKind,
  ) {
    const role = this.role(kind);
    const identity = context.metadata.memberIdentities.find(
      (m) => m.sessionId === session.sessionId && m.role === role,
    );
    const now = this.clock.now().toISOString();
    if (identity) {
      const member = this.store.getCrewMember(this.tenantId, identity.memberId);
      if (!member) throw new PostboxError('INTERNAL', 'member missing');
      this.store.updateCrewMember({
        ...member,
        state: 'active',
        currentActivity: role,
        lastHeartbeatAt: now,
      });
      return identity;
    }
    const actor = this.authorized(credential, context.scope.scopeId, 'claim', () =>
      this.actors.register(this.tenantId, { displayName: 'shared ' + role, kind: 'agent' }),
    );
    const created = {
      memberId: actor.id,
      sessionId: session.sessionId,
      role,
      number: Math.max(0, ...context.metadata.memberIdentities.map((m) => m.number)) + 1,
    };
    context.metadata.memberIdentities.push(created);
    this.store.insertCrewMember({
      id: actor.id,
      tenantId: this.tenantId,
      crewRunId: context.run.id,
      role,
      bbThreadId: null,
      state: 'active',
      lastHeartbeatAt: now,
      currentActivity: role,
      createdAt: now,
    });
    return created;
  }
  private workspaceKey(kind: Coordination.SharedAssignmentKind, taskId?: string) {
    return kind + ':' + (taskId ?? 'control');
  }
  private chooseWorkspace(
    context: ReturnType<SharedService['boundRun']>,
    session: SharedSessionRecord,
    credential: SharedCredential,
    kind: Coordination.SharedAssignmentKind,
    taskId?: string,
  ): string {
    const grant = this.grant(credential, context.scope);
    const all = this.store
      .listSharedRuns(this.tenantId)
      .flatMap((run) => run.coordination?.assignments ?? [])
      .filter((a) => this.held(a));
    if (
      all.filter((a) => a.poolId === session.poolId).length >=
        Math.min(grant.maxConcurrent, credential.maxConcurrent) ||
      all.filter((a) => a.poolId === session.poolId && a.hostId === session.hostId).length >=
        session.maxConcurrent ||
      all.filter((a) => a.runId === context.run.id).length >= context.scope.maxConcurrent
    )
      throw new PostboxError('CAPACITY_EXCEEDED', 'pool, host or run capacity unavailable');
    const pinned = context.coordination.replacementWorkspaces?.[this.workspaceKey(kind, taskId)];
    const quarantines = this.store
      .listSharedRuns(this.tenantId)
      .flatMap((run) => run.coordination?.quarantines ?? []);
    const workspace = grant.workspaces.find(
      (w) =>
        session.workspaceIds.includes(w.id) &&
        w.repositoryId === context.scope.repositoryId &&
        (kind !== 'qa' || w.isolation === 'isolated') &&
        (!pinned || w.id === pinned) &&
        !all.some(
          (a) =>
            a.poolId === session.poolId && a.hostId === session.hostId && a.workspaceId === w.id,
        ) &&
        !quarantines.some(
          (q) =>
            q.poolId === session.poolId && q.hostId === session.hostId && q.workspaceId === w.id,
        ),
    );
    if (!workspace)
      throw new PostboxError('CAPACITY_EXCEEDED', 'no safe granted workspace available');
    return workspace.id;
  }
  private artifactAllowed(artifact: Coordination.SharedArtifact): boolean {
    try {
      const uri = new URL(artifact.uri);
      return (
        !uri.username &&
        !uri.password &&
        (this.config.artifactOrigins ?? []).includes(uri.origin) &&
        !decodeURIComponent(uri.pathname)
          .split('/')
          .some((part) => part === '..' || part === '.git')
      );
    } catch {
      return false;
    }
  }
  private assignmentArtifacts(
    context: ReturnType<SharedService['boundRun']>,
    assignment: Coordination.SharedAssignmentRecord,
  ): Coordination.SharedArtifact[] {
    if (assignment.kind === 'planning' || assignment.kind === 'qa') return [];
    const task = this.store.getTask(this.tenantId, assignment.taskId!)!;
    const outcomes =
      assignment.kind === 'review'
        ? [this.outcomeFor(context.metadata, task)]
        : task.dependsOn.map((id) => {
            const parent = this.store.getTask(this.tenantId, id);
            return parent && this.outcomeFor(context.metadata, parent);
          });
    if (assignment.kind === 'review')
      reject(
        outcomes[0] && this.reviewEvidenceShared(task.id, outcomes[0]),
        'required review evidence must be shared with the task',
      );
    const artifacts = outcomes.flatMap((outcome) =>
      outcome
        ? outcome.artifacts.filter((artifact) => artifact.shareWithTaskIds.includes(task.id))
        : [],
    );
    reject(
      artifacts.every((artifact) => this.artifactAllowed(artifact)),
      'artifact authority changed',
    );
    return artifacts;
  }
  private assignmentView(
    context: ReturnType<SharedService['boundRun']>,
    assignment: Coordination.SharedAssignmentRecord,
    token: string,
  ) {
    const {
      assignmentId,
      kind,
      runId,
      memberId,
      sessionId,
      generation,
      workspaceId,
      leaseExpiresAt,
      leaseRevision,
      processInstanceId,
      progressSequence,
      noProgressDeadlineAt,
      continuousDeadlineAt,
      renewBy,
    } = assignment;
    const common = {
      assignmentId,
      kind,
      runId,
      memberId,
      sessionId,
      generation,
      workspaceId,
      leaseExpiresAt,
      token,
      leaseRevision,
      processInstanceId,
      progressSequence,
      noProgressDeadlineAt,
      continuousDeadlineAt,
      renewBy,
      artifacts: this.assignmentArtifacts(context, assignment),
    };
    if (kind === 'planning')
      return {
        ...common,
        kind: 'planning',
        scopeId: context.scope.scopeId,
        planningAttempt: assignment.planningAttempt,
        context: context.run.brief.slice(0, 8192) || 'Scoped planning',
        designAuthorization: assignment.designAuthorization,
        projectBlackboard: buildBlackboardSnapshot({
          tenantId: this.tenantId,
          scopeId: context.scope.scopeId,
          runId,
          now: this.clock.now().toISOString(),
          runs: this.crossCrewRunSources(context.scope.scopeId),
        }),
        ...this.decisionContext(context.metadata),
      };
    if (kind === 'qa')
      return {
        ...common,
        kind,
        attempt: assignment.attempt,
        reviewedIntegrationSha: assignment.reviewedIntegrationSha,
        requiredChecks: assignment.requiredChecks,
        context: (
          'Verify each acceptance criterion with a fresh, read/test-only checkout of postbox/run-' +
          runId +
          '.\n\n' +
          context.run.brief
        ).slice(0, 8192),
      };
    const task = this.store.getTask(this.tenantId, assignment.taskId!)!;
    const qaFailure =
      kind === 'work' &&
      context.metadata.taskLabels[task.id]!.integration &&
      context.metadata.qaReports?.findLast((report) => report.verdict === 'QA_FAIL');
    const guidance =
      kind === 'review' &&
      this.taskDecisions(context.metadata, task.id).some((entry) => entry.decisionClass === 'B')
        ? 'Review documented Class B decisions against spec and charter constraints. Reopen them only for a requirement violation or a substantive defect.'
        : qaFailure
          ? 'Resolve the failed QA checks on the integrated revision.\n' +
            qaFailure.criteriaChecks
              .filter((check) => !check.passed)
              .map((check) => check.criterion)
              .concat(qaFailure.findings.map((finding) => finding.title + ': ' + finding.detail))
              .join('\n')
          : '';
    return {
      ...common,
      kind,
      taskId: task.id,
      attempt: task.attempt,
      requiredChecks: assignment.requiredChecks,
      context: [guidance, task.description || context.metadata.taskLabels[task.id]!.title]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 8192),
      ...this.decisionContext(context.metadata, task.id),
      ...(kind === 'review' ? { sourceDigest: assignment.sourceDigest } : {}),
    };
  }
  private decisionContext(metadata: Coordination.SharedRunRecord, taskId?: string) {
    const decisions = this.taskDecisions(metadata, taskId);
    return decisions.length ? { decisions } : {};
  }
  private claim(credential: SharedCredential, input: Coordination.SharedClaimInput) {
    const context = this.boundRun(credential, input.runId);
    reject(!context.metadata.reconciliation?.blocked, 'repository execution is quarantined');
    if (['done', 'stopped', 'failed'].includes(context.run.state))
      throw new PostboxError('STALE_ASSIGNMENT', 'run is closed');
    const session = this.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId,
      input.generation,
    );
    reject(hasRole(session, this.role(input.kind)));
    const invitation = context.coordination.invitations.find(
      (i) => i.messageId === input.invitationMessageId,
    );
    if (!invitation || invitation.kind !== input.kind || invitation.state === 'retired')
      throw new PostboxError('STALE_ASSIGNMENT', 'invitation is not current');
    reject(this.eligible(credential, session, context.metadata, invitation));
    if (input.kind === 'planning') {
      if (
        invitation.planningAttempt !== input.expectedPlanningAttempt ||
        context.metadata.planningAttempt !== input.expectedPlanningAttempt
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'planning attempt changed');
    } else if (input.kind === 'qa') {
      if (
        input.expectedAttempt !== invitation.attempt ||
        input.expectedIntegrationSha !== invitation.reviewedIntegrationSha
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'QA attempt or integration SHA changed');
    } else if (
      invitation.taskId !== input.taskId ||
      invitation.attempt !== input.expectedAttempt ||
      (input.kind === 'review' && invitation.sourceDigest !== input.expectedSourceDigest)
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'task/source attempt changed');
    const design =
      input.kind === 'planning'
        ? this.designAuthorization(context.scope, input.runId, input.designReviewReceiptId)
        : undefined;
    if (invitation.state === 'claimed') {
      const old = context.coordination.assignments.find(
        (a) => a.assignmentId === invitation.assignmentId,
      );
      if (!old || old.sessionId !== session.sessionId || old.generation !== session.generation)
        throw new PostboxError('CONFLICT', 'invitation already claimed');
      if (old.state !== 'active' || this.leaseExpired(old))
        throw new PostboxError('STALE_ASSIGNMENT', 'assignment is not active');
      if (design && canonicalCrewPayload(old.designAuthorization) !== canonicalCrewPayload(design))
        throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design registry changed');
      this.assignmentArtifacts(context, old);
    }
    return this.replay(credential, 'claim', { ...input, scopeId: context.scope.scopeId }, () => {
      if (invitation.state !== 'active')
        throw new PostboxError('CONFLICT', 'invitation already claimed');
      if (['done', 'stopped', 'failed'].includes(context.run.state))
        throw new PostboxError('STALE_ASSIGNMENT', 'run is closed');
      let task: Task | undefined;
      if (input.kind === 'work' || input.kind === 'review') {
        task = this.store.getTask(this.tenantId, input.taskId);
        if (!task || task.attempt !== input.expectedAttempt)
          throw new PostboxError('STALE_ASSIGNMENT', 'task attempt changed');
        if (
          input.kind === 'work' &&
          (task.state !== 'ready' || !this.prerequisites(context.metadata, context.scope, task))
        )
          throw new PostboxError('DEPENDENCY_BLOCKED', 'current accepted prerequisites required');
        if (
          input.kind === 'review' &&
          (task.state !== 'completed' || !this.outcomeFor(context.metadata, task))
        )
          throw new PostboxError('DEPENDENCY_BLOCKED', 'current immutable outcome required');
      }
      if (
        input.kind === 'qa' &&
        context.coordination.assignments.some(
          (prior) =>
            prior.userId === credential.userId &&
            prior.processInstanceId === input.processInstanceId,
        )
      )
        throw new PostboxError('CONFLICT', 'QA requires a fresh process for each assignment');
      const workspaceId = this.chooseWorkspace(context, session, credential, input.kind, task?.id);
      const member = this.member(credential, session, context, input.kind);
      const now = this.clock.now().getTime();
      const time = new Date(now).toISOString();
      const outcome = task && this.outcomeFor(context.metadata, task);
      const token = randomBytes(32).toString('base64url');
      context.metadata.requiredChecks ??= [...context.scope.requiredChecks];
      const assignment: Coordination.SharedAssignmentRecord = {
        assignmentId: newId(),
        kind: input.kind,
        runId: input.runId,
        scopeId: context.scope.scopeId,
        ...(input.kind === 'planning'
          ? { planningAttempt: input.expectedPlanningAttempt, designAuthorization: design }
          : input.kind === 'qa'
            ? {
                attempt: input.expectedAttempt,
                reviewedIntegrationSha: input.expectedIntegrationSha,
              }
            : { taskId: task!.id, attempt: task!.attempt }),
        credentialId: credential.id,
        userId: credential.userId,
        poolId: session.poolId,
        hostId: session.hostId,
        agentId: session.agentId,
        sessionId: session.sessionId,
        generation: session.generation,
        memberId: member.memberId,
        workspaceId,
        tokenHash: sha256(token),
        processInstanceId: input.processInstanceId,
        leaseRevision: 0,
        renewSequence: 0,
        progressSequence: 0,
        progressDigest: null,
        leaseExpiresAt: new Date(now + 60_000).toISOString(),
        renewBy: new Date(now + 20_000).toISOString(),
        noProgressDeadlineAt: new Date(
          now + (this.config.leasePolicy?.noProgressMs ?? 900_000),
        ).toISOString(),
        continuousDeadlineAt: new Date(
          now + (this.config.leasePolicy?.continuousMs ?? 14_400_000),
        ).toISOString(),
        state: 'active',
        requiredChecks: [...this.requiredChecks(context.metadata, context.scope)],
        ...(input.kind === 'review'
          ? { sourceDigest: outcome!.sourceDigest, checksDigest: outcome!.checksDigest }
          : {}),
        createdAt: time,
        updatedAt: time,
        invitationMessageId: invitation.messageId,
      };
      delete context.coordination.replacementWorkspaces?.[this.workspaceKey(input.kind, task?.id)];
      context.coordination.assignments.push(assignment);
      invitation.state = 'claimed';
      invitation.assignmentId = assignment.assignmentId;
      invitation.sessionId = session.sessionId;
      if (input.kind === 'planning')
        context.metadata.planningState = this.store.listTasks(input.runId).length
          ? 'planned'
          : 'claimed';
      else if (input.kind === 'qa') context.metadata.waitReason = 'none';
      else if (input.kind === 'work')
        this.store.updateTask({
          ...task!,
          state: 'claimed',
          claimedBy: member.memberId,
          updatedAt: time,
        });
      if (input.kind !== 'planning')
        assignment.confirmationMessageId = this.authorized(
          credential,
          context.scope.scopeId,
          'claim',
          () =>
            this.bus.send(
              { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
              {
                destKind: 'actor',
                dest: member.memberId,
                type: 'event',
                correlationId: input.correlationId,
                body: {
                  scopeId: context.scope.scopeId,
                  runId: input.runId,
                  kind:
                    input.kind === 'qa'
                      ? 'qa_assigned'
                      : input.kind === 'work'
                        ? 'assignment'
                        : 'review_assigned',
                  summary: 'Authoritative ' + input.kind + ' assignment',
                  ...(input.kind === 'qa'
                    ? {
                        attempt: input.expectedAttempt,
                        reviewedIntegrationSha: input.expectedIntegrationSha,
                      }
                    : { taskId: task!.id, attempt: task!.attempt }),
                  assignmentId: assignment.assignmentId,
                  generation: session.generation,
                  assignmentKind: input.kind,
                  createdAt: time,
                },
              },
            ),
        ).messageId;
      this.store.putSharedRun(context.metadata);
      this.notify(context.scope.scopeId);
      return this.assignmentView(context, assignment, token);
    });
  }
  private notify(scopeId: string) {
    this.store.afterCommit(() => {
      for (const session of this.store.listSharedSessions(this.tenantId, scopeId))
        this.wakeup.signal(session.actorId);
    });
  }
  private currentAssignment(
    credential: SharedCredential,
    input: Coordination.SharedExecutionIdentity & {
      assignmentId: string;
      token: string;
      taskId?: string;
      attempt?: number;
      planningAttempt?: number;
      expectedIntegrationSha?: string;
    },
    kind: Coordination.SharedAssignmentKind,
    terminal?: 'completed' | 'reviewed',
  ) {
    const context = this.boundRun(credential, input.runId);
    const session = this.currentSession(
      credential,
      context.scope.scopeId,
      input.sessionId,
      input.generation,
    );
    const assignment = context.coordination.assignments.find(
      (a) => a.assignmentId === input.assignmentId,
    );
    if (
      !assignment ||
      assignment.kind !== kind ||
      assignment.credentialId !== credential.id ||
      assignment.userId !== credential.userId ||
      assignment.poolId !== session.poolId ||
      assignment.hostId !== session.hostId ||
      assignment.agentId !== session.agentId ||
      assignment.sessionId !== session.sessionId ||
      assignment.generation !== session.generation ||
      assignment.processInstanceId !== input.processInstanceId ||
      !timingSafeEqual(
        Buffer.from(assignment.tokenHash, 'hex'),
        Buffer.from(sha256(input.token), 'hex'),
      )
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment owner/process/token is not current');
    if (assignment.state !== 'active' && assignment.state !== terminal)
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment is fenced or suspect');
    if (
      assignment.state === 'active' &&
      (this.leaseExpired(assignment) || ['done', 'stopped', 'failed'].includes(context.run.state))
    )
      throw new PostboxError('STALE_ASSIGNMENT', 'assignment lease or run expired');
    reject(
      hasRole(session, this.role(kind)) && session.workspaceIds.includes(assignment.workspaceId),
    );
    if (kind === 'planning') {
      if (
        assignment.planningAttempt !== context.metadata.planningAttempt ||
        input.planningAttempt !== assignment.planningAttempt
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'planning attempt changed');
      const design = this.designAuthorization(
        context.scope,
        input.runId,
        assignment.designAuthorization!.receiptId,
      );
      if (canonicalCrewPayload(design) !== canonicalCrewPayload(assignment.designAuthorization))
        throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design authorization changed');
    } else if (kind === 'qa') {
      if (
        input.attempt !== assignment.attempt ||
        input.expectedIntegrationSha !== assignment.reviewedIntegrationSha ||
        (assignment.state === 'active' &&
          (context.metadata.qaState !== 'in_qa' ||
            assignment.attempt !== context.metadata.qaAttempt ||
            assignment.reviewedIntegrationSha !== context.metadata.reviewedIntegrationSha ||
            !this.independentQa(context.metadata, credential.userId)))
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'QA attempt or integration SHA changed');
    } else {
      const task = this.store.getTask(this.tenantId, assignment.taskId!);
      if (
        !task ||
        task.attempt !== assignment.attempt ||
        input.taskId !== task.id ||
        input.attempt !== task.attempt
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'task attempt changed');
      if (kind === 'review') {
        const outcome = this.outcomeFor(context.metadata, task);
        if (
          !outcome ||
          outcome.sourceDigest !== assignment.sourceDigest ||
          outcome.checksDigest !== assignment.checksDigest
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'review source/checks changed');
      }
    }
    return { ...context, session, assignment };
  }
  private renewLease(credential: SharedCredential, input: Coordination.SharedLeaseRenewInput) {
    const context = this.currentAssignment(credential, input, input.kind);
    const assignment = context.assignment;
    return this.replay(
      credential,
      'lease_renew',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        if (
          input.expectedLeaseRevision !== assignment.leaseRevision ||
          input.renewSequence !== assignment.renewSequence + 1
        )
          throw new PostboxError('STALE_REVISION', 'lease revision/sequence changed');
        if (
          !Number.isSafeInteger(input.progressSequence) ||
          input.progressSequence < assignment.progressSequence ||
          (input.progressSequence === assignment.progressSequence &&
            (input.progressDigest ?? null) !== assignment.progressDigest) ||
          (input.progressSequence > assignment.progressSequence &&
            (!input.progressDigest || input.progressDigest === assignment.progressDigest))
        )
          throw new PostboxError('CONFLICT', 'progress sequence/digest mismatch');
        const progressAdvanced = input.progressSequence > assignment.progressSequence;
        const previous = assignment.progress;
        const { phase, summary, lastProgressAt } = input;
        const reportedAt = lastProgressAt === undefined ? undefined : Date.parse(lastProgressAt);
        if (
          !progressAdvanced &&
          ((phase !== undefined && phase !== previous?.phase) ||
            (summary !== undefined && summary !== previous?.summary) ||
            (reportedAt !== undefined && reportedAt !== Date.parse(previous?.lastProgressAt ?? '')))
        )
          throw new PostboxError('CONFLICT', 'new progress metadata requires a new checkpoint');
        const now = this.clock.now().getTime();
        if (progressAdvanced) {
          const window = this.config.leasePolicy?.noProgressMs ?? 900_000;
          const previousAt = Date.parse(previous?.lastProgressAt ?? assignment.createdAt);
          assignment.progress = {
            ...previous,
            ...(phase === undefined ? {} : { phase }),
            ...(summary === undefined ? {} : { summary }),
            lastProgressAt: new Date(
              Math.min(now, Math.max(previousAt, reportedAt ?? now)),
            ).toISOString(),
          };
          assignment.noProgressDeadlineAt = new Date(now + window).toISOString();
        }
        assignment.progressSequence = input.progressSequence;
        assignment.progressDigest = input.progressDigest ?? null;
        assignment.leaseRevision++;
        assignment.renewSequence = input.renewSequence;
        assignment.updatedAt = new Date(now).toISOString();
        assignment.leaseExpiresAt = new Date(
          Math.min(
            now + 60_000,
            Date.parse(assignment.noProgressDeadlineAt),
            Date.parse(assignment.continuousDeadlineAt),
          ),
        ).toISOString();
        assignment.renewBy = new Date(
          Math.min(now + 20_000, Date.parse(assignment.leaseExpiresAt)),
        ).toISOString();
        this.store.putSharedRun(context.metadata);
        return {
          assignmentId: assignment.assignmentId,
          kind: assignment.kind,
          leaseRevision: assignment.leaseRevision,
          leaseExpiresAt: assignment.leaseExpiresAt,
          sessionExpiresAt: context.session.expiresAt,
          processInstanceId: assignment.processInstanceId,
          renewSequence: assignment.renewSequence,
          progressSequence: assignment.progressSequence,
          state: 'active',
          noProgressDeadlineAt: assignment.noProgressDeadlineAt,
          continuousDeadlineAt: assignment.continuousDeadlineAt,
          renewBy: assignment.renewBy,
        };
      },
    );
  }

  private async inbox(bearer: string | undefined, input: Coordination.SharedInboxInput) {
    const role = normalizeSharedRole(input.role);
    const read = async () => {
      const pending = this.store.transaction(() => {
        const { credential } = this.authenticate(bearer);
        const session = this.currentSession(
          credential,
          input.scopeId,
          input.sessionId,
          input.generation,
        );
        reject(hasRole(session, role));
        this.scope(credential, input.scopeId);
        const selected = new Map<string, string[]>();
        const add = (actorId: string, messageId: string) => {
          const ids = selected.get(actorId) ?? [];
          ids.push(messageId);
          selected.set(actorId, ids);
        };
        for (const metadata of this.store
          .listSharedRuns(this.tenantId)
          .filter((run) => run.scopeId === input.scopeId)) {
          if (!metadata.coordination) continue;
          this.observeLeases(metadata);
          for (const invitation of metadata.coordination.invitations) {
            if (
              invitation.state === 'retired' ||
              this.role(invitation.kind) !== role ||
              !this.eligible(credential, session, metadata, invitation)
            )
              continue;
            if (invitation.state === 'claimed' && invitation.sessionId !== session.sessionId)
              continue;
            add(invitation.mailboxActorId, invitation.messageId);
          }
          if (role === 'planner') {
            const control = metadata.coordination.assignments.find(
              (a) =>
                a.kind === 'planning' &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.planningAttempt === metadata.planningAttempt &&
                a.state === 'active' &&
                !this.leaseExpired(a),
            );
            if (control) {
              const design = this.designAuthorization(
                this.scope(credential, metadata.scopeId),
                metadata.runId,
                control.designAuthorization!.receiptId,
              );
              if (
                canonicalCrewPayload(design) !== canonicalCrewPayload(control.designAuthorization)
              )
                throw new PostboxError(
                  'DESIGN_NOT_ACCEPTED',
                  'current coordinator design required',
                );
              for (const notice of this.controlNotices(metadata.runId)) {
                const change = this.changes(metadata.runId).find(
                  (c) => c.record.key === notice.changeRequestId,
                );
                if (
                  !change ||
                  !(
                    change.view.state === 'approved' ||
                    (change.view.state === 'pending' &&
                      change.blocker.classification === 'in_scope_prerequisite')
                  )
                )
                  continue;
                const body = this.store.getMessage(this.tenantId, notice.messageId)?.body as
                  Record<string, unknown> | undefined;
                if (body?.planningAttempt === metadata.planningAttempt)
                  add(metadata.coordination.coordinatorActorId, notice.messageId);
              }
            }
          }
          for (const assignment of metadata.coordination.assignments) {
            if (
              assignment.sessionId === session.sessionId &&
              assignment.generation === session.generation &&
              this.role(assignment.kind) === role &&
              assignment.confirmationMessageId
            )
              add(assignment.memberId, assignment.confirmationMessageId);
          }
        }
        const reads = [...selected].map(([actorId, messageIds]) =>
          this.authorized(credential, input.scopeId, 'inbox', () =>
            this.bus.fetchSelected({ tenantId: this.tenantId, actorId }, messageIds),
          ),
        );
        return { reads, actorId: session.actorId };
      });
      const items = (await Promise.all(pending.reads)).flat();
      const deliveries = this.store.transaction(() => {
        const { credential } = this.authenticate(bearer);
        const session = this.currentSession(
          credential,
          input.scopeId,
          input.sessionId,
          input.generation,
        );
        reject(hasRole(session, role));
        const runs = this.store
          .listSharedRuns(this.tenantId)
          .filter((run) => run.scopeId === input.scopeId);
        const result: Record<string, unknown>[] = [];
        for (const item of items) {
          const body = item.message.body as Record<string, unknown> | null;
          if (!body || typeof body.runId !== 'string') continue;
          const metadata = runs.find((run) => run.runId === body.runId);
          if (!metadata?.coordination) continue;
          const common = {
            messageId: item.message.id,
            correlationId: item.message.correlationId,
            scopeId: input.scopeId,
            runId: metadata.runId,
            summary:
              typeof body.summary === 'string'
                ? body.summary.slice(0, 2048) || 'Shared coordination'
                : 'Shared coordination',
            createdAt: item.message.createdAt,
          };
          const invitation = metadata.coordination.invitations.find(
            (i) => i.messageId === item.message.id,
          );
          if (
            invitation &&
            this.role(invitation.kind) === role &&
            invitation.state !== 'retired' &&
            this.eligible(credential, session, metadata, invitation)
          ) {
            if (invitation.state === 'claimed') {
              const assignment = metadata.coordination.assignments.find(
                (a) => a.assignmentId === invitation.assignmentId,
              );
              if (
                !assignment ||
                assignment.sessionId !== session.sessionId ||
                assignment.generation !== session.generation ||
                assignment.state === 'fenced' ||
                assignment.state === 'suspect'
              )
                continue;
            }
            if (invitation.kind === 'planning')
              result.push({
                ...common,
                kind: 'planning_request',
                planningAttempt: invitation.planningAttempt,
              });
            else if (invitation.kind === 'qa')
              result.push({
                ...common,
                kind: 'qa_available',
                attempt: invitation.attempt,
                reviewedIntegrationSha: invitation.reviewedIntegrationSha,
                capabilities: this.qaCapabilitiesOf(metadata),
              });
            else
              result.push({
                ...common,
                kind: invitation.kind === 'work' ? 'work_available' : 'review_available',
                taskId: invitation.taskId,
                attempt: invitation.attempt,
                capabilities:
                  invitation.kind === 'work'
                    ? metadata.taskLabels[invitation.taskId!]!.capabilities
                    : metadata.taskLabels[invitation.taskId!]!.reviewCapabilities,
                ...(invitation.kind === 'review'
                  ? { sourceDigest: invitation.sourceDigest, checksDigest: invitation.checksDigest }
                  : {}),
              });
            continue;
          }
          if (body.kind === 'change_request' && role === 'planner') {
            const control = metadata.coordination.assignments.find(
              (a) =>
                a.kind === 'planning' &&
                a.sessionId === session.sessionId &&
                a.generation === session.generation &&
                a.state === 'active' &&
                a.planningAttempt === metadata.planningAttempt &&
                !this.leaseExpired(a),
            );
            const notice = this.controlNotices(metadata.runId).find(
              (n) => n.messageId === item.message.id,
            );
            const change = this.changes(metadata.runId).find(
              (c) => c.record.key === notice?.changeRequestId,
            );
            if (
              control &&
              change &&
              body.planningAttempt === metadata.planningAttempt &&
              (change.view.state === 'approved' ||
                (change.view.state === 'pending' &&
                  change.blocker.classification === 'in_scope_prerequisite'))
            ) {
              const design = this.designAuthorization(
                this.scope(credential, metadata.scopeId),
                metadata.runId,
                control.designAuthorization!.receiptId,
              );
              if (
                canonicalCrewPayload(design) !== canonicalCrewPayload(control.designAuthorization)
              )
                throw new PostboxError(
                  'DESIGN_NOT_ACCEPTED',
                  'current coordinator design required',
                );
              result.push({
                ...common,
                kind: 'change_request',
                planningAttempt: metadata.planningAttempt,
                changeRequestId: change.record.key,
                blocker: structuredClone(change.blocker),
              });
            }
            continue;
          }
          if (
            body.kind === 'assignment' ||
            body.kind === 'review_assigned' ||
            body.kind === 'qa_assigned' ||
            body.kind === 'assignment_fenced'
          ) {
            const assignment = metadata.coordination.assignments.find(
              (a) => a.assignmentId === body.assignmentId,
            );
            if (
              !assignment ||
              assignment.sessionId !== session.sessionId ||
              assignment.generation !== session.generation ||
              assignment.kind === 'planning' ||
              this.role(assignment.kind) !== role
            )
              continue;
            if (assignment.state === 'fenced' && body.kind !== 'assignment_fenced') continue;
            const task = assignment.taskId && this.store.getTask(this.tenantId, assignment.taskId);
            if (assignment.kind !== 'qa' && (!task || task.attempt !== assignment.attempt))
              continue;
            result.push({
              ...common,
              kind: body.kind,
              ...(task
                ? { taskId: task.id }
                : { reviewedIntegrationSha: assignment.reviewedIntegrationSha }),
              attempt: assignment.attempt,
              assignmentId: assignment.assignmentId,
              generation: assignment.generation,
              assignmentKind: assignment.kind,
            });
          }
        }
        const batch: Record<string, unknown>[] = [];
        const seen = new Set<unknown>();
        let bytes = Buffer.byteLength(JSON.stringify({ deliveries: [] }), 'utf8');
        for (const item of result) {
          if (seen.has(item.messageId)) continue;
          if (batch.length >= input.limit) break;
          if (!Value.Check(sharedDefinition('InboxView'), { deliveries: [item] }))
            throw new PostboxError('INTERNAL', 'invalid shared inbox notice');
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + (batch.length ? 1 : 0);
          if (bytes + size > 512 * 1024) {
            if (!batch.length)
              throw new PostboxError('INTERNAL', 'shared inbox notice exceeds response budget');
            break;
          }
          batch.push(item);
          seen.add(item.messageId);
          bytes += size;
        }
        return batch;
      });
      return { deliveries, actorId: pending.actorId };
    };
    let result = await read();
    if (result.deliveries.length === 0 && input.waitMs > 0) {
      const controller = new AbortController();
      const waiting = this.wakeup.wait(result.actorId, input.waitMs, controller.signal);
      try {
        result = await read();
        if (!result.deliveries.length) {
          await waiting;
          result = await read();
        }
      } finally {
        controller.abort();
      }
    }
    return { deliveries: result.deliveries };
  }
  private ackInbox(credential: SharedCredential, input: Coordination.SharedInboxAckInput) {
    const role = normalizeSharedRole(input.role);
    const session = this.currentSession(
      credential,
      input.scopeId,
      input.sessionId,
      input.generation,
    );
    reject(hasRole(session, role));
    const scope = this.scope(credential, input.scopeId);
    const runs = this.store
      .listSharedRuns(this.tenantId)
      .filter((run) => run.scopeId === scope.scopeId);
    const recipients: Array<{ messageId: string; actorId: string }> = [];
    for (const messageId of input.messageIds) {
      let assignment: Coordination.SharedAssignmentRecord | undefined;
      let actorId: string | undefined;
      let metadata: Coordination.SharedRunRecord | undefined;
      for (const run of runs) {
        const notice = this.controlNotices(run.runId).find((n) => n.messageId === messageId);
        if (notice && role === 'planner') {
          const body = this.store.getMessage(this.tenantId, messageId)?.body as
            Record<string, unknown> | undefined;
          const change = this.changes(run.runId).find(
            (c) => c.record.key === notice.changeRequestId,
          );
          assignment = run.coordination?.assignments.find(
            (a) =>
              a.kind === 'planning' &&
              a.sessionId === session.sessionId &&
              a.generation === session.generation &&
              a.planningAttempt === run.planningAttempt,
          );
          if (
            !change ||
            !['applied', 'declined'].includes(change.view.state) ||
            body?.planningAttempt !== run.planningAttempt
          )
            throw new PostboxError('CONFLICT', 'durable change result required before ack');
          metadata = run;
          actorId = run.coordination!.coordinatorActorId;
          break;
        }
        const invitation = run.coordination?.invitations.find(
          (invite) => invite.messageId === messageId,
        );
        if (invitation) {
          if (invitation.state !== 'claimed')
            throw new PostboxError(
              'STALE_ASSIGNMENT',
              'only current invitation winner may acknowledge',
            );
          assignment = run.coordination!.assignments.find(
            (a) => a.assignmentId === invitation.assignmentId,
          );
          actorId = invitation.mailboxActorId;
          metadata = run;
          break;
        }
        for (const member of run.memberIdentities.filter(
          (m) => m.sessionId === session.sessionId && m.role === role,
        )) {
          if (
            !this.store.getDeliveryForMessageAndRecipient(this.tenantId, messageId, member.memberId)
          )
            continue;
          const message = this.store.getMessage(this.tenantId, messageId);
          const body = message?.body as Record<string, unknown> | undefined;
          if (
            !body ||
            !['assignment', 'review_assigned', 'qa_assigned', 'assignment_fenced'].includes(
              String(body.kind),
            )
          )
            continue;
          assignment = run.coordination?.assignments.find(
            (a) => a.assignmentId === body.assignmentId,
          );
          actorId = member.memberId;
          metadata = run;
          break;
        }
        if (assignment) break;
      }
      if (!assignment || !actorId || !metadata)
        throw new PostboxError('FORBIDDEN', 'message not owned by this session');
      if (
        assignment.sessionId !== session.sessionId ||
        assignment.generation !== session.generation ||
        assignment.userId !== credential.userId ||
        this.role(assignment.kind) !== role ||
        assignment.state === 'fenced' ||
        assignment.state === 'suspect'
      )
        throw new PostboxError('STALE_ASSIGNMENT', 'message assignment is not current');
      if (assignment.kind === 'planning') {
        if (
          metadata.planningAttempt !== assignment.planningAttempt ||
          metadata.planningState !== 'planned' ||
          this.leaseExpired(assignment)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'planning result is not durably current');
        const design = this.designAuthorization(
          scope,
          metadata.runId,
          assignment.designAuthorization!.receiptId,
        );
        if (canonicalCrewPayload(design) !== canonicalCrewPayload(assignment.designAuthorization))
          throw new PostboxError('DESIGN_NOT_ACCEPTED', 'design authorization changed');
      } else if (assignment.kind === 'qa') {
        if (
          assignment.state !== 'reviewed' ||
          !metadata.qaReports?.some(
            (report) =>
              report.attempt === assignment.attempt &&
              report.reviewedIntegrationSha === assignment.reviewedIntegrationSha,
          )
        )
          throw new PostboxError('CONFLICT', 'durable QA report required before acknowledgement');
      } else {
        const task = this.store.getTask(this.tenantId, assignment.taskId!);
        if (!task || task.attempt !== assignment.attempt)
          throw new PostboxError('STALE_ASSIGNMENT', 'message attempt changed');
        if (assignment.state !== 'completed' && assignment.state !== 'reviewed')
          throw new PostboxError('CONFLICT', 'durable result required before acknowledgement');
        if (
          assignment.kind === 'review' &&
          this.outcomeFor(metadata, task)?.sourceDigest !== assignment.sourceDigest
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'message source changed');
      }
      recipients.push({ messageId, actorId });
    }
    return this.replay(credential, 'inbox_ack', input, () => ({
      acknowledged: recipients.flatMap((recipient) =>
        this.authorized(credential, input.scopeId, 'inbox_ack', () =>
          this.bus.ack({ tenantId: this.tenantId, actorId: recipient.actorId }, [
            recipient.messageId,
          ]),
        ),
      ),
    }));
  }
  private retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string) {
    invitation.state = 'retired';
    invitation.retirementReason = reason;
    const delivery = this.store.getDeliveryForMessageAndRecipient(
      this.tenantId,
      invitation.messageId,
      invitation.mailboxActorId,
    );
    if (delivery?.state === 'pending') this.store.setDeliveryState(delivery.id, 'aged_out', null);
  }
  private fenceAssignment(
    context: ReturnType<SharedService['boundRun']>,
    assignment: Coordination.SharedAssignmentRecord,
    reason: string,
    at: string,
    workspace: 'released' | 'unconfirmed' = 'unconfirmed',
  ) {
    assignment.state = 'fenced';
    assignment.updatedAt = at;
    const { coordination } = context;
    const member = this.store.getCrewMember(this.tenantId, assignment.memberId)!;
    this.store.updateCrewMember({ ...member, state: 'dead', currentActivity: reason });
    const invitation = coordination.invitations.find(
      ({ messageId }) => messageId === assignment.invitationMessageId,
    );
    if (invitation && invitation.state !== 'retired') this.retireInvitation(invitation, reason);
    const quarantine = coordination.quarantines.find(
      (row) => row.assignmentId === assignment.assignmentId,
    );
    if (quarantine) quarantine.reason = reason;
    else if (workspace === 'unconfirmed')
      coordination.quarantines.push({
        assignmentId: assignment.assignmentId,
        scopeId: assignment.scopeId,
        poolId: assignment.poolId,
        hostId: assignment.hostId,
        workspaceId: assignment.workspaceId,
        reason,
      });
  }
  private publishInvitation(
    credential: SharedCredential,
    context: ReturnType<SharedService['boundRun']>,
    kind: Coordination.SharedAssignmentKind,
    correlationId: string,
    operation: SharedOperation,
    task?: Task,
  ) {
    const role = this.role(kind);
    const outcome = task && this.outcomeFor(context.metadata, task);
    const target =
      kind === 'planning'
        ? { planningAttempt: context.metadata.planningAttempt }
        : kind === 'qa'
          ? {
              attempt: context.metadata.qaAttempt,
              reviewedIntegrationSha: context.metadata.reviewedIntegrationSha,
            }
          : {
              taskId: task!.id,
              attempt: task!.attempt,
              ...(kind === 'review'
                ? { sourceDigest: outcome!.sourceDigest, checksDigest: outcome!.checksDigest }
                : {}),
            };
    if (
      context.coordination.invitations.some(
        (invitation) =>
          invitation.kind === kind &&
          invitation.state !== 'retired' &&
          Object.entries(target).every(
            ([key, value]) => invitation[key as keyof typeof target] === value,
          ),
      )
    )
      return;
    const mailbox = (role: string) =>
      this.authorized(credential, context.scope.scopeId, operation, () =>
        this.actors.register(this.tenantId, {
          displayName: 'shared ' + role + ' discovery',
          kind: 'agent',
        }),
      ).id;
    if (role !== 'planner' && !context.scope.mailboxes?.[role]) {
      context.scope.mailboxes ??= { worker: mailbox('worker'), reviewer: mailbox('reviewer') };
      if (role === 'qa') context.scope.mailboxes.qa = mailbox('qa');
      this.store.putSharedScope(context.scope);
    }
    const actorId =
      role === 'planner'
        ? context.coordination.coordinatorActorId
        : context.scope.mailboxes![role]!;
    const label = task && context.metadata.taskLabels[task.id];
    const names = {
      planning: 'planning_request',
      work: 'work_available',
      review: 'review_available',
      qa: 'qa_available',
    };
    const body = {
      scopeId: context.scope.scopeId,
      runId: context.run.id,
      kind: names[kind],
      summary: label?.title ?? (kind === 'qa' ? 'Verify integrated run' : 'Scoped planning'),
      createdAt: this.clock.now().toISOString(),
      ...target,
      ...(kind === 'planning'
        ? {}
        : {
            capabilities:
              kind === 'qa'
                ? this.qaCapabilitiesOf(context.metadata)
                : kind === 'review'
                  ? label!.reviewCapabilities
                  : (label?.capabilities ?? []),
          }),
    };
    const sent = this.authorized(credential, context.scope.scopeId, operation, () =>
      this.bus.send(
        { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
        { destKind: 'actor', dest: actorId, body, type: 'event', correlationId },
      ),
    );
    context.coordination.invitations.push({
      messageId: sent.messageId,
      mailboxActorId: actorId,
      kind,
      state: 'active',
      eligibilityGeneration: ++context.coordination.invitationGeneration,
      ...target,
    });
    this.notify(context.scope.scopeId);
  }
  private refreshReady(
    credential: SharedCredential,
    context: ReturnType<SharedService['boundRun']>,
    correlationId: string,
    operation: SharedOperation,
  ) {
    const { metadata, scope, run } = context;
    if (
      ['done', 'failed', 'stopped', 'paused'].includes(run.state) ||
      metadata.reconciliation?.blocked ||
      this.questionBlocks(metadata)
    )
      return;
    const now = this.clock.now().toISOString();
    for (const task of this.store.listTasks(context.run.id)) {
      for (const invitation of context.coordination.invitations.filter(
        (invite) => invite.taskId === task.id && invite.state !== 'retired',
      ))
        if (invitation.attempt !== task.attempt)
          this.retireInvitation(invitation, 'task attempt superseded');
      if (
        (task.state === 'blocked' || task.state === 'ready') &&
        this.prerequisites(context.metadata, context.scope, task)
      ) {
        if (task.state !== 'ready')
          this.store.updateTask({ ...task, state: 'ready', updatedAt: now });
        this.publishInvitation(credential, context, 'work', correlationId, operation, {
          ...task,
          state: 'ready',
        });
      } else if (
        task.state === 'completed' &&
        !this.questionBlocks(metadata, task.id) &&
        this.outcomeFor(metadata, task)?.sourceDigest &&
        !this.accepted(metadata, scope, task)
      ) {
        this.publishInvitation(credential, context, 'review', correlationId, operation, task);
      }
    }
    const tasks = this.store.listTasks(run.id);
    if (!tasks.length) return;
    const integration = tasks.find((task) => metadata.taskLabels[task.id]?.integration);
    const accepted = tasks.every((task) => this.accepted(metadata, scope, task));
    if (!accepted || !integration) {
      metadata.stage = tasks.some(
        (task) => task.state === 'completed' && !this.accepted(metadata, scope, task),
      )
        ? 'in_review'
        : 'in_dev';
      return;
    }
    if (['uncertain', 'blocked'].includes(metadata.projectionState)) return;
    if (this.deliveryEnabled(metadata, scope)) {
      metadata.qaStage ??= scope.qaStage ?? 'required';
      metadata.qaAttempt ??= 0;
      metadata.qaState ??= 'idle';
      if (metadata.qaState === 'idle' || metadata.qaState === 'failed')
        metadata.stage = 'in_review';
      if (
        !this.config.github?.getIntegrationRevision ||
        ((metadata.qaStage === 'off' || metadata.qaState === 'passed') &&
          (!this.config.github.listPullRequests || !this.config.github.upsertPullRequest))
      ) {
        metadata.waitReason = 'waiting_on_operator_triage';
        metadata.ownerNeeded = false;
      }
      if (metadata.qaState === 'in_qa')
        this.publishInvitation(credential, context, 'qa', correlationId, operation);
      return;
    }
    this.completeRun(context);
  }

  private deliveryEnabled(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord) {
    return Boolean(
      metadata.qaStage ||
      scope.qaStage ||
      scope.eligibleLabel.toLowerCase() === 'postbox' ||
      metadata.baseBranch ||
      scope.baseBranch ||
      this.config.github?.upsertPullRequest,
    );
  }

  private completeRun(context: ReturnType<SharedService['boundRun']>) {
    const now = this.clock.now().toISOString();
    const { metadata, coordination, run } = context;
    this.store.updateCrewRun({ ...run, state: 'done', updatedAt: now });
    this.notifyTelemetryInvalidated();
    if (metadata.deliveryPr) metadata.stage = 'delivered';
    else delete metadata.stage;
    metadata.planningState = 'complete';
    for (const assignment of coordination.assignments)
      if (assignment.kind === 'planning' && assignment.state === 'active')
        assignment.state = 'completed';
  }

  private publishedRun(context: ReturnType<SharedService['boundRun']>) {
    const { metadata, scope, run } = context;
    const pin = this.store.getRunGitState(this.tenantId, run.id);
    const tasks = this.store.listTasks(run.id);
    if (
      !pin ||
      !gitSha.test(pin.integrationSha) ||
      pin.integrationSha === pin.baseSha ||
      pin.integrationBranch !== 'postbox/run-' + run.id ||
      !tasks.length ||
      tasks.some(
        (task) =>
          !this.accepted(metadata, scope, task) ||
          !this.store.getTaskAttemptGit(this.tenantId, run.id, task.id, task.attempt)
            ?.integratedSha,
      )
    )
      return undefined;
    return pin;
  }

  private async advanceDelivery(
    authorize: () => ReturnType<SharedService['reconcileAuthority']>,
    correlationId: string,
    operation: SharedOperation,
  ) {
    const context = authorize();
    const { metadata, scope, run } = context;
    if (
      !this.deliveryEnabled(metadata, scope) ||
      !metadata.projection ||
      metadata.deliveryPr ||
      metadata.reconciliation?.blocked ||
      metadata.ownerNeeded ||
      ['uncertain', 'blocked'].includes(metadata.projectionState) ||
      ['done', 'failed', 'stopped'].includes(run.state)
    )
      return;
    const pin = this.publishedRun(context);
    if (!pin) return;
    const github = this.github();
    if (!github.getIntegrationRevision)
      throw new PostboxError(
        'UNSUPPORTED_CAPABILITY',
        'GitHub integration commit and tree readback is unavailable',
      );
    const observed = await github.getIntegrationRevision(scope, pin.integrationBranch);
    const assertReady = () => {
      const current = authorize();
      if (
        current.scope.revision !== scope.revision ||
        current.metadata.reconciliation?.blocked ||
        current.metadata.ownerNeeded ||
        current.metadata.deliveryPr ||
        ['uncertain', 'blocked'].includes(current.metadata.projectionState) ||
        ['done', 'failed', 'stopped'].includes(current.run.state) ||
        this.publishedRun(current)?.integrationSha !== pin.integrationSha
      )
        throw new PostboxError('STALE_REVISION', 'integrated run changed during delivery');
      const { qaState, reviewedIntegrationSha, reviewedIntegrationTreeSha } = current.metadata;
      if (
        (qaState === 'in_qa' || qaState === 'passed') &&
        (reviewedIntegrationSha !== observed.headSha ||
          reviewedIntegrationTreeSha !== observed.treeSha)
      )
        throw new PostboxError(
          'STALE_REVISION',
          'verified QA revision or tree changed during delivery',
        );
      return current;
    };
    assertReady();
    if (observed.headSha !== pin.integrationSha || !gitSha.test(observed.treeSha))
      throw new PostboxError(
        'STALE_REVISION',
        'remote integration branch differs from confirmed publication',
      );
    const stage = metadata.qaStage ?? scope.qaStage ?? 'required';
    const baseBranch = metadata.baseBranch ?? scope.baseBranch ?? pin.baseBranch;
    if (baseBranch !== pin.baseBranch)
      throw new PostboxError('CONFLICT', 'configured base branch differs from published run base');
    if (stage === 'required' && metadata.qaState !== 'passed') {
      this.store.transaction(() => {
        const current = assertReady();
        const fresh = current.metadata;
        if (fresh.qaState === 'passed') return;
        fresh.stage = 'in_qa';
        fresh.qaState = 'in_qa';
        fresh.qaAttempt ??= 0;
        fresh.reviewedIntegrationSha = observed.headSha;
        fresh.reviewedIntegrationTreeSha = observed.treeSha;
        if (
          !current.coordination.assignments.some(
            (assignment) =>
              assignment.kind === 'qa' &&
              assignment.attempt === fresh.qaAttempt &&
              this.held(assignment),
          )
        )
          fresh.waitReason = 'waiting_on_qa_slot';
        this.publishInvitation(current.credential, current, 'qa', correlationId, operation);
        this.store.putSharedRun(fresh);
      });
      return;
    }
    const qaReport = metadata.qaReports?.findLast(
      (report) => report.attempt === metadata.qaAttempt && report.verdict === 'QA_PASS',
    );
    const assertDelivery = () => {
      const current = assertReady();
      if (
        (current.metadata.qaStage ?? current.scope.qaStage ?? 'required') !== stage ||
        (stage === 'required' &&
          (current.metadata.qaState !== 'passed' ||
            current.metadata.qaAttempt !== qaReport?.attempt ||
            current.metadata.reviewedIntegrationSha !== pin.integrationSha))
      )
        throw new PostboxError('STALE_REVISION', 'verified QA attempt changed during delivery');
      return current;
    };
    const parent = await github.getIssue(scope, metadata.projection.parentIssueNumber);
    assertDelivery();
    if (
      parent.id !== metadata.parentIssueId ||
      parent.pullRequest ||
      !parent.labels.includes(scope.eligibleLabel)
    )
      throw new PostboxError('FORBIDDEN', 'delivery parent no longer opted in');
    const tasks = this.store.listTasks(run.id);
    const reviews = tasks.flatMap((task) => this.store.listReviewsForTask(task.id));
    const checks = tasks.flatMap((task) => this.outcomeFor(metadata, task)?.checks ?? []);
    const result = await deliverVerifiedPullRequest(github, {
      tenantId: this.tenantId,
      store: this.store,
      runId: run.id,
      scope,
      title: parent.title,
      summary: tasks.map((task) => metadata.taskLabels[task.id]!.title).join(', '),
      baseBranch,
      headSha: pin.integrationSha,
      parentIssueNumber: parent.number,
      findings: [
        ...reviews.flatMap((review) => review.findings ?? []),
        ...(metadata.qaReports ?? []).flatMap((report) => report.findings),
      ],
      decisions: this.decisionsDigest(metadata),
      checks,
      qaStage: stage,
      qaReport,
      clock: this.clock,
      authorize: assertDelivery,
    });
    this.store.transaction(() => {
      const current = assertDelivery();
      Object.assign(current.metadata, result);
      current.metadata.waitReason = 'none';
      this.completeRun(current);
      this.store.putSharedRun(current.metadata);
      this.notify(scope.scopeId);
    });
  }

  private async submitQa(
    bearer: string | undefined,
    input: Coordination.SharedQaSubmitInput,
    principal: SharedPrincipal,
  ) {
    const authorize = () => {
      const credential = this.asyncCredential(bearer, principal);
      return {
        credential,
        ...this.currentAssignment(
          credential,
          { ...input, expectedIntegrationSha: input.reviewedIntegrationSha },
          'qa',
          'reviewed',
        ),
      };
    };
    const result = this.store.transaction(() => {
      const context = authorize();
      const { credential, metadata, scope, assignment } = context;
      return this.replay(credential, 'qa_submit', { ...input, scopeId: scope.scopeId }, () => {
        if (
          assignment.state !== 'active' ||
          metadata.reconciliation?.blocked ||
          this.questionBlocks(metadata)
        )
          throw new PostboxError('STALE_ASSIGNMENT', 'QA assignment is not current');
        const tree = metadata.reviewedIntegrationTreeSha;
        if (!tree) throw new PostboxError('CONFLICT', 'verified integration tree is missing');
        let report;
        const now = this.clock.now().toISOString();
        const member = this.store.getCrewMember(this.tenantId, assignment.memberId)!;
        try {
          report = validateQaSubmission(input, tree);
        } catch (error) {
          if (!(error instanceof GitGuardError) || error.code !== 'REVIEWER_MODIFIED_TREE')
            throw error;
          this.fenceAssignment(context, assignment, error.code, now);
          metadata.waitReason = 'waiting_on_qa_slot';
          metadata.qaAttempt = input.attempt + 1;
          this.publishInvitation(credential, context, 'qa', input.correlationId, 'qa_submit');
          this.store.putSharedRun(metadata);
          return { guard: error.code } as const;
        }
        (metadata.qaReports ??= []).push(report);
        assignment.state = 'reviewed';
        assignment.updatedAt = now;
        this.store.updateCrewMember({
          ...member,
          state: 'finished',
          currentActivity: report.verdict,
        });
        metadata.waitReason = 'none';
        if (report.verdict === 'QA_PASS') {
          metadata.qaState = 'passed';
          if (!this.config.github?.listPullRequests || !this.config.github.upsertPullRequest) {
            metadata.waitReason = 'waiting_on_operator_triage';
            metadata.ownerNeeded = false;
          }
        } else {
          metadata.qaState = 'failed';
          metadata.qaAttempt = report.attempt + 1;
          delete metadata.reviewedIntegrationSha;
          delete metadata.reviewedIntegrationTreeSha;
          const integration = this.store
            .listTasks(context.run.id)
            .find((task) => metadata.taskLabels[task.id]?.integration);
          if (!integration)
            throw new PostboxError('CONFLICT', 'shared integration task is missing');
          const outcome = this.outcomeFor(metadata, integration);
          const producer = context.coordination.assignments.find(
            (row) => row.assignmentId === outcome?.assignmentId,
          );
          if (producer) {
            producer.state = 'fenced';
            producer.updatedAt = now;
          }
          this.store.updateTask({
            ...integration,
            attempt: integration.attempt + 1,
            state: 'blocked',
            claimedBy: null,
            updatedAt: now,
          });
          this.refreshReady(credential, context, input.correlationId, 'qa_submit');
        }
        this.store.putSharedRun(metadata);
        this.notify(scope.scopeId);
        return report;
      });
    });
    if ('guard' in result)
      throw new PostboxError('CONFLICT', result.guard + ': QA changed the pinned integration tree');
    const context = authorize();
    if (!context.metadata.deliveryPr) {
      try {
        await this.webhooks.withLease(context.scope.integrationId, async (fence) => {
          const current = () => {
            fence();
            return authorize();
          };
          if (result.verdict === 'QA_PASS')
            await this.advanceDelivery(current, input.correlationId, 'qa_submit');
          await this.projector().reconcile(input.runId, current, (metadata, scope) =>
            this.dashboard(metadata, scope),
          );
        });
      } catch (error) {
        logger.warn(
          {
            correlationId: input.correlationId,
            runId: input.runId,
            code: error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE',
          },
          'QA projection deferred',
        );
      }
    }
    const deliveryPr = authorize().metadata.deliveryPr;
    return { ...result, ...(result.verdict === 'QA_PASS' && deliveryPr ? { deliveryPr } : {}) };
  }

  private validateOutcome(
    context: ReturnType<SharedService['boundRun']>,
    input: Coordination.SharedOutcomeInput,
  ) {
    if (input.outcome !== 'completed') return;
    reject(
      new Set(input.checks.map((check) => check.name)).size === input.checks.length,
      'duplicate check names',
    );
    reject(
      this.requiredChecks(context.metadata, context.scope).every((name) =>
        input.checks.some((check) => check.name === name),
      ),
      'required check evidence missing',
    );
    const source = input.artifacts.filter((a) => a.kind === 'source');
    reject(
      source.length === 1 &&
        source[0]!.digest === input.sourceDigest &&
        source[0]!.shareWithTaskIds.includes(input.taskId),
      'canonical source artifact required',
    );
    reject(
      this.reviewEvidenceShared(input.taskId, input),
      'required review evidence must be shared with the task',
    );
    const ids = this.store.listTasks(context.run.id).map((task) => task.id);
    reject(
      input.artifacts.every(
        (artifact) =>
          this.artifactAllowed(artifact) &&
          artifact.shareWithTaskIds.every((id) => ids.includes(id)),
      ),
      'artifact URI/sharing not permitted',
    );
  }
  private outcome(credential: SharedCredential, input: Coordination.SharedOutcomeInput) {
    const context = this.currentAssignment(credential, input, 'work', 'completed');
    return this.replay(credential, 'outcome', { ...input, scopeId: context.scope.scopeId }, () => {
      if (context.assignment.state !== 'active')
        throw new PostboxError('STALE_ASSIGNMENT', 'outcome is immutable');
      if (this.questionBlocks(context.metadata, input.taskId))
        throw new PostboxError('CONFLICT', 'waiting on GitHub issue author');
      this.validateOutcome(context, input);
      const task = this.store.getTask(this.tenantId, input.taskId)!;
      const now = this.clock.now().toISOString();
      const record: Coordination.SharedOutcomeRecord = {
        taskId: task.id,
        attempt: task.attempt,
        assignmentId: context.assignment.assignmentId,
        outcome: input.outcome,
        ...(input.blocker ? { blocker: input.blocker } : {}),
        ...(input.sourceDigest ? { sourceDigest: input.sourceDigest } : {}),
        evidenceDigest: input.evidenceDigest,
        checks: input.checks ?? [],
        checksDigest: sha256(canonicalCrewPayload(input.checks ?? [])),
        artifacts: input.artifacts ?? [],
        ...(input.note
          ? {
              note: context.metadata.projection
                ? sanitizeSubtaskClosureKeywords(
                    input.note,
                    context.metadata.projection.parentIssueNumber,
                    context.scope,
                  )
                : input.note,
            }
          : {}),
        ...(input.decisions?.length ? { decisions: input.decisions } : {}),
        completedAt: now,
      };
      if (input.decisions?.length)
        this.store.appendTaskDecisions(
          this.tenantId,
          input.decisions.map(({ what, why, alternative }) => ({
            id: newId(),
            tenantId: this.tenantId,
            crewRunId: context.run.id,
            taskId: task.id,
            decisionClass: 'B',
            question: '',
            choice: what,
            rationale: why,
            alternativesRejected: [alternative],
            decidedBy: credential.userId,
            createdAt: now,
          })),
        );
      context.coordination.outcomes.push(record);
      context.assignment.state = 'completed';
      context.assignment.updatedAt = now;
      this.store.updateTask({
        ...task,
        state: input.outcome === 'completed' ? 'completed' : 'failed',
        updatedAt: now,
      });
      const member = this.store.getCrewMember(this.tenantId, context.assignment.memberId)!;
      this.store.updateCrewMember({ ...member, state: 'finished', currentActivity: input.outcome });
      if (input.outcome === 'completed') {
        context.metadata.stage = 'in_review';
        this.publishInvitation(credential, context, 'review', input.correlationId, 'outcome', {
          ...task,
          state: 'completed',
        });
      }
      this.store.putSharedRun(context.metadata);
      this.notifyTelemetryInvalidated();
      this.notify(context.scope.scopeId);
      return this.taskView(
        context.metadata,
        context.scope,
        this.store.getTask(this.tenantId, task.id)!,
        true,
      );
    });
  }
  private review(credential: SharedCredential, input: Coordination.SharedReviewInput) {
    const context = this.currentAssignment(credential, input, 'review', 'reviewed');
    const task = this.store.getTask(this.tenantId, input.taskId)!;
    const outcome = this.outcomeFor(context.metadata, task)!;
    if (input.sourceDigest !== outcome.sourceDigest)
      throw new PostboxError('STALE_ASSIGNMENT', 'review source changed');
    this.assignmentArtifacts(context, context.assignment);
    const producer = context.coordination.assignments.find(
      (a) => a.assignmentId === outcome.assignmentId,
    )!;
    reject(
      producer.userId !== credential.userId && producer.memberId !== context.assignment.memberId,
      'independent reviewer required',
    );
    return this.replay(credential, 'review', { ...input, scopeId: context.scope.scopeId }, () => {
      if (context.assignment.state !== 'active')
        throw new PostboxError('STALE_ASSIGNMENT', 'review result is immutable');
      if (this.questionBlocks(context.metadata, input.taskId))
        throw new PostboxError('CONFLICT', 'waiting on GitHub issue author');
      if (input.decision === 'SHIP' && !this.checksPass(context.metadata, context.scope, outcome))
        throw new PostboxError('DEPENDENCY_BLOCKED', 'all required checks must pass');
      const now = this.clock.now().toISOString();
      const reviewId = newId();
      this.store.insertReview({
        id: reviewId,
        tenantId: this.tenantId,
        crewRunId: context.run.id,
        taskId: task.id,
        attempt: task.attempt,
        decision: input.decision,
        feedback: input.feedback,
        ...(input.findings?.length ? { findings: input.findings } : {}),
        createdAt: now,
      });
      this.notifyTelemetryInvalidated();
      context.coordination.reviewBindings.push({
        reviewId,
        assignmentId: context.assignment.assignmentId,
        taskId: task.id,
        attempt: task.attempt,
        sourceDigest: input.sourceDigest,
        checksDigest: outcome.checksDigest,
        evidenceDigest: input.evidenceDigest,
        reviewerUserId: credential.userId,
        reviewerMemberId: context.assignment.memberId,
      });
      context.assignment.state = 'reviewed';
      context.assignment.updatedAt = now;
      const member = this.store.getCrewMember(this.tenantId, context.assignment.memberId)!;
      this.store.updateCrewMember({
        ...member,
        state: 'finished',
        currentActivity: input.decision,
      });
      if (input.decision !== 'SHIP') {
        producer.state = 'fenced';
        producer.updatedAt = now;
        this.store.updateTask({
          ...task,
          attempt: task.attempt + 1,
          state:
            input.decision === 'MAJOR_RETHINK' ||
            task.attempt + 1 >= context.run.config.reviewIterationCap
              ? 'needs_human'
              : 'blocked',
          claimedBy: null,
          updatedAt: now,
        });
      }
      this.refreshReady(credential, context, input.correlationId, 'review');
      this.store.putSharedRun(context.metadata);
      this.notify(context.scope.scopeId);
      return this.taskView(
        context.metadata,
        context.scope,
        this.store.getTask(this.tenantId, task.id)!,
        true,
      );
    });
  }
  private changes(runId: string) {
    const records = this.store.listCrewRecords(this.tenantId, runId);
    return records
      .filter((r) => r.kind === 'request' && r.payload.shared === true)
      .map((record) => {
        const blocker = record.payload.blocker as Coordination.SharedBlocker;
        const decision = records
          .filter((r) => r.kind === 'decision' && r.payload.changeRequestId === record.key)
          .at(-1);
        const applied = records.some(
          (r) => r.kind === 'amendment' && r.payload.changeRequestId === record.key,
        );
        const state: Coordination.SharedChangeView['state'] = applied
          ? 'applied'
          : decision
            ? decision.payload.decision === 'approved'
              ? 'approved'
              : 'declined'
            : 'pending';
        return {
          record,
          blocker,
          decisionReason:
            typeof decision?.payload.reason === 'string' ? decision.payload.reason : undefined,
          view: {
            requestId: record.key,
            state,
            revision: this.store.getCrewRevision(this.tenantId, runId),
            affectedTaskIds: blocker.affectedTaskIds,
          },
        };
      });
  }
  private changeNotice(
    credential: SharedCredential,
    context: ReturnType<SharedService['boundRun']>,
    requestId: string,
    summary: string,
    operation: SharedOperation,
  ) {
    return this.authorized(credential, context.scope.scopeId, operation, () =>
      this.bus.send(
        { tenantId: this.tenantId, actorId: context.coordination.coordinatorActorId },
        {
          destKind: 'actor',
          dest: context.coordination.coordinatorActorId,
          body: {
            kind: 'change_request',
            scopeId: context.scope.scopeId,
            runId: context.run.id,
            planningAttempt: context.metadata.planningAttempt,
            changeRequestId: requestId,
            summary: summary.slice(0, 2048),
          },
          type: 'event',
          correlationId: requestId,
        },
      ),
    ).messageId;
  }
  private controlNotices(runId: string) {
    return this.store
      .listCrewRecords(this.tenantId, runId)
      .filter(
        (r) =>
          r.payload.shared === true &&
          typeof r.payload.messageId === 'string' &&
          (r.kind === 'request' || r.payload.sharedControl === true),
      )
      .map((r) => ({
        messageId: r.payload.messageId as string,
        changeRequestId: r.kind === 'request' ? r.key : (r.payload.changeRequestId as string),
      }));
  }
  private changeRequest(
    credential: SharedCredential,
    input: Coordination.SharedChangeRequestInput,
  ) {
    const context = this.boundRun(credential, input.runId);
    reject(
      ['executing', 'reviewing', 'paused'].includes(context.run.state),
      'run is not accepting changes',
    );
    const operator = credential.permissions.includes('operator');
    const owned = context.coordination.assignments.filter(
      (a) =>
        a.credentialId === credential.id &&
        a.userId === credential.userId &&
        a.poolId === credential.poolId,
    );
    const planner =
      credential.permissions.includes('plan') &&
      owned.some(
        (a) =>
          a.kind === 'planning' &&
          a.state === 'active' &&
          !this.leaseExpired(a) &&
          a.planningAttempt === context.metadata.planningAttempt &&
          hasRole(
            this.currentSession(credential, context.scope.scopeId, a.sessionId, a.generation),
            'planner',
          ),
      );
    if (!operator && !planner) {
      reject(
        credential.permissions.includes('contribute') && input.blocker.affectedTaskIds.length > 0,
      );
      for (const id of input.blocker.affectedTaskIds) {
        const task = this.store.getTask(this.tenantId, id);
        const assignment = owned.find(
          (a) =>
            a.kind === 'work' &&
            a.taskId === id &&
            a.attempt === task?.attempt &&
            a.state === 'completed',
        );
        reject(
          task?.crewRunId === input.runId &&
            assignment &&
            context.coordination.outcomes.some(
              (o) =>
                o.assignmentId === assignment.assignmentId &&
                o.outcome === 'failed' &&
                o.evidenceDigest === input.blocker.evidenceDigest,
            ),
          'only the released affected worker can request this change',
        );
        this.currentSession(
          credential,
          context.scope.scopeId,
          assignment!.sessionId,
          assignment!.generation,
        );
      }
    }
    return this.replay(
      credential,
      'change_request',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        if (!input.blocker.affectedTaskIds.length)
          throw new PostboxError('BAD_REQUEST', 'affected tasks required');
        for (const id of input.blocker.affectedTaskIds) {
          const task = this.store.getTask(this.tenantId, id);
          if (!task || task.crewRunId !== input.runId)
            throw new PostboxError('NOT_FOUND', 'affected task not found');
          if (
            ['claimed', 'in_progress', 'completed'].includes(task.state) ||
            context.coordination.assignments.some((a) => a.taskId === id && this.held(a))
          )
            throw new PostboxError('CONFLICT', 'release current work before requesting a change');
          this.store.updateTask({
            ...task,
            state:
              input.blocker.classification === 'in_scope_prerequisite' ? 'blocked' : 'needs_human',
            updatedAt: this.clock.now().toISOString(),
          });
          for (const invitation of context.coordination.invitations.filter(
            (i) => i.taskId === id && i.state === 'active',
          ))
            this.retireInvitation(invitation, 'bounded change requested');
        }
        const requestId = newId();
        const messageId = this.changeNotice(
          credential,
          context,
          requestId,
          input.blocker.reason,
          'change_request',
        );
        const view: Coordination.SharedChangeView = {
          requestId,
          state: 'pending',
          revision: this.store.getCrewRevision(this.tenantId, input.runId) + 1,
          affectedTaskIds: input.blocker.affectedTaskIds,
        };
        this.store.putCrewRecord({
          tenantId: this.tenantId,
          crewRunId: input.runId,
          kind: 'request',
          key: requestId,
          payload: {
            shared: true,
            messageId,
            blocker: input.blocker,
            requesterUserId: credential.userId,
            requesterPoolId: credential.poolId,
            requesterCredentialId: credential.id,
            role: operator ? 'operator' : planner ? 'planner' : 'worker',
            correlationId: input.correlationId,
          },
          result: { ...view },
        });
        this.store.putSharedRun(context.metadata);
        this.notify(context.scope.scopeId);
        return view;
      },
    );
  }
  private changeDecide(credential: SharedCredential, input: Coordination.SharedChangeDecideInput) {
    reject(credential.permissions.includes('operator'));
    const context = this.boundRun(credential, input.runId);
    reject(
      ['executing', 'reviewing', 'paused'].includes(context.run.state),
      'run is not accepting decisions',
    );
    const change = this.changes(input.runId).find(
      (c) => c.view.requestId === input.changeRequestId,
    );
    if (!change) throw new PostboxError('NOT_FOUND', 'change request not found');
    return this.replay(
      credential,
      'change_decide',
      { ...input, scopeId: context.scope.scopeId },
      () => {
        if (this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision)
          throw new PostboxError('STALE_REVISION', 'graph revision changed');
        if (change.view.state !== 'pending')
          throw new PostboxError('CONFLICT', 'request already decided or applied');
        if (input.decision === 'declined') {
          for (const id of change.blocker.affectedTaskIds) {
            const task = this.store.getTask(this.tenantId, id);
            if (
              !task ||
              task.crewRunId !== input.runId ||
              ['claimed', 'in_progress', 'completed'].includes(task.state)
            )
              throw new PostboxError('CONFLICT', 'affected work became immutable');
            this.store.updateTask({
              ...task,
              state: 'needs_human',
              updatedAt: this.clock.now().toISOString(),
            });
          }
          for (const notice of this.controlNotices(input.runId).filter(
            (n) => n.changeRequestId === change.record.key,
          )) {
            const delivery = this.store.getDeliveryForMessageAndRecipient(
              this.tenantId,
              notice.messageId,
              context.coordination.coordinatorActorId,
            );
            if (delivery?.state === 'pending')
              this.store.setDeliveryState(delivery.id, 'aged_out', null);
          }
        }
        const view: Coordination.SharedChangeView = {
          ...change.view,
          state: input.decision,
          revision: this.store.getCrewRevision(this.tenantId, input.runId) + 1,
        };
        this.store.putCrewRecord({
          tenantId: this.tenantId,
          crewRunId: input.runId,
          kind: 'decision',
          key: newId(),
          payload: {
            shared: true,
            changeRequestId: change.record.key,
            decision: input.decision,
            reason: input.reason,
            deciderUserId: credential.userId,
            deciderCredentialId: credential.id,
            correlationId: input.correlationId,
          },
          result: { ...view },
        });
        if (input.decision === 'approved')
          this.store.appendTaskDecisions(this.tenantId, [
            {
              id: newId(),
              tenantId: this.tenantId,
              crewRunId: context.run.id,
              taskId: null,
              decisionClass: 'C',
              question: change.blocker.reason,
              choice: 'Authorize requested scope change',
              rationale: input.reason,
              alternativesRejected: [],
              decidedBy: credential.userId,
              createdAt: this.clock.now().toISOString(),
            },
          ]);
        this.notify(context.scope.scopeId);
        return view;
      },
    );
  }
  private async changeAmend(
    bearer: string | undefined,
    input: Coordination.SharedChangeAmendInput,
    principal: SharedPrincipal,
  ) {
    const control = { ...input, tasks: input.newTasks };
    const initial = this.planAuthority(bearer, control, principal);
    const previous = this.store.getSharedRequest(
      this.tenantId,
      initial.credential.id,
      'change_amend',
      input.requestId,
    );
    const existingIssues = new Map<string, GitHubIssue>();
    if (!previous)
      for (const task of input.newTasks.filter((t) => t.existingIssueId)) {
        if (!task.substantial) throw new PostboxError('BAD_REQUEST', 'small tasks stay checklists');
        const issue = await this.github().findIssue(initial.scope, task.existingIssueId!);
        if (issue.pullRequest || issue.state !== 'open')
          throw new PostboxError('FORBIDDEN', 'existing issue not eligible');
        const parent = await this.github().parent(initial.scope, issue.number);
        if (parent && parent.id !== initial.metadata.parentIssueId)
          throw new PostboxError('CONFLICT', 'existing issue has another parent');
        existingIssues.set(task.key, issue);
      }
    return this.store.transaction(() => {
      const context = this.planAuthority(bearer, control, principal);
      reject(
        ['executing', 'reviewing', 'paused'].includes(context.run.state),
        'run is not accepting amendments',
      );
      return this.replay(
        context.credential,
        'change_amend',
        { ...input, scopeId: context.scope.scopeId },
        () => {
          if (this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision)
            throw new PostboxError('STALE_REVISION', 'graph revision changed');
          const change = this.changes(input.runId).find(
            (c) => c.view.requestId === input.changeRequestId,
          );
          if (!change) throw new PostboxError('NOT_FOUND', 'change request not found');
          reject(
            change.view.state === 'approved' ||
              (change.view.state === 'pending' &&
                change.blocker.classification === 'in_scope_prerequisite'),
            'change needs an actual operator decision',
          );
          const affected = change.blocker.affectedTaskIds;
          if (!input.newTasks.length && !input.addDependencies.length)
            throw new PostboxError('BAD_REQUEST', 'empty amendment');
          const tasks = this.store.listTasks(input.runId),
            ids = new Map(input.newTasks.map((t) => [t.key, newId()]));
          if (
            tasks.length + input.newTasks.length > 100 ||
            ids.size !== input.newTasks.length ||
            input.newTasks.some(
              (t) =>
                t.integration ||
                tasks.some(
                  (existing) =>
                    existing.id === t.key ||
                    context.metadata.taskLabels[existing.id]!.key === t.key,
                ),
            )
          )
            throw new PostboxError('BAD_REQUEST', 'additive unique prerequisite tasks required');
          for (const id of affected) {
            const task = tasks.find((t) => t.id === id);
            if (!task) throw new PostboxError('NOT_FOUND', 'affected task not found');
            if (
              ['claimed', 'in_progress', 'completed'].includes(task.state) ||
              context.coordination.assignments.some((a) => a.taskId === id && this.held(a))
            )
              throw new PostboxError('CONFLICT', 'claimed or accepted work is immutable');
            reject(
              !this.changes(input.runId).some(
                (c) =>
                  c.record.key !== change.record.key &&
                  c.view.state !== 'applied' &&
                  c.view.state !== 'declined' &&
                  c.blocker.affectedTaskIds.includes(id),
              ),
              'another affected decision is unresolved',
            );
            if (!input.addDependencies.some((e) => e.taskId === id && e.dependsOn.length))
              throw new PostboxError(
                'BAD_REQUEST',
                'every affected task needs a prerequisite edge',
              );
          }
          if (input.addDependencies.some((e) => !affected.includes(e.taskId)))
            throw new PostboxError('FORBIDDEN', 'edge is outside the bounded affected tasks');
          const resolve = (id: string) => {
            const actual = ids.get(id) ?? id;
            if (!ids.has(id) && !tasks.some((t) => t.id === id))
              throw new PostboxError('NOT_FOUND', 'dependency is outside this run');
            return actual;
          };
          const ns = (id: string) => input.runId + ':' + id;
          let graph: Array<{ id: string; description: string; dependsOn: string[] }>;
          try {
            // PR9's pure additive graph invariant uses run-prefixed IDs. Shared native IDs stay
            // stable: validate through a reversible namespace after checking actual run membership.
            graph = amendTaskGraph({
              runId: input.runId,
              existing: tasks.map((t) => ({ ...t, id: ns(t.id), dependsOn: t.dependsOn.map(ns) })),
              affectedTaskIds: affected.map(ns),
              tasks: input.newTasks.map((t) => ({
                id: ns(ids.get(t.key)!),
                description: t.description,
                dependsOn: t.dependsOn.map((id) => ns(resolve(id))),
              })),
              edges: input.addDependencies.flatMap((e) =>
                e.dependsOn.map((id) => ({ taskId: ns(e.taskId), dependsOn: ns(resolve(id)) })),
              ),
            }).map((t) => ({
              ...t,
              id: t.id.slice(input.runId.length + 1),
              dependsOn: t.dependsOn.map((id) => id.slice(input.runId.length + 1)),
            }));
          } catch (error) {
            if (error instanceof PostboxError && error.code === 'INVALID_PLAN')
              throw new PostboxError('BAD_REQUEST', 'invalid additive prerequisite graph');
            throw error;
          }
          // 056 FR-003: amended tasks get the same rule-derived capabilities as
          // the initial plan, and the run's QA tags only ever grow.
          const placement = this.placementRules(context.scope);
          const placed = new Map(
            input.newTasks.map((task) => [
              task.key,
              this.placedTask(context.metadata, task, placement),
            ]),
          );
          for (const definition of input.newTasks)
            if (definition.selectedMemberId) {
              const identity = context.metadata.memberIdentities.find(
                (m) => m.memberId === definition.selectedMemberId && m.role === 'worker',
              );
              const session =
                identity && this.store.getSharedSession(this.tenantId, identity.sessionId);
              const selected =
                session &&
                this.config.credentials.find(
                  (c) =>
                    c.id === session.credentialId &&
                    c.revokedAt === null &&
                    Date.parse(c.expiresAt) > this.clock.now().getTime(),
                );
              reject(session && selected, 'selected member unavailable');
              const current = this.currentSession(
                selected!,
                context.scope.scopeId,
                session!.sessionId,
                session!.generation,
              );
              reject(
                hasRole(current, 'worker') &&
                  subset(placed.get(definition.key)!.capabilities, current.capabilities),
                'selected member not eligible',
              );
            }
          const mappedIssues = this.store
            .listSharedRuns(this.tenantId)
            .flatMap((r) =>
              Object.values(r.projection?.tasks ?? {}).flatMap((t) =>
                t.issueId ? [t.issueId] : [],
              ),
            );
          const attached = input.newTasks.flatMap((t) =>
            t.existingIssueId ? [t.existingIssueId] : [],
          );
          if (
            new Set(attached).size !== attached.length ||
            attached.some(
              (id) => id === context.metadata.parentIssueId || mappedIssues.includes(id),
            )
          )
            throw new PostboxError('CONFLICT', 'issue already mapped');
          const now = this.clock.now().toISOString(),
            projection = context.metadata.projection!;
          const declarations = context.metadata as Coordination.SharedRunRecord &
            CrossCrewDeclarations;
          // Arbitrate the complete amended graph. Existing task keys keep their native IDs;
          // graph edges use IDs, while the planning consumer expects proposal-local keys.
          const definitions = new Map<string, Coordination.SharedPlanTask>([
            ...tasks.map((task): [string, Coordination.SharedPlanTask] => [
              task.id,
              {
                ...context.metadata.taskLabels[task.id]!,
                description: task.description,
                dependsOn: task.dependsOn,
                role: 'worker',
                substantial: projection.tasks[task.id]?.substantial ?? false,
                // Accepted relations already live in the ledger; only arbitrate new declarations.
                peerRelations: undefined,
              },
            ]),
            ...input.newTasks.map((task): [string, Coordination.SharedPlanTask] => [
              ids.get(task.key)!,
              task,
            ]),
          ]);
          const arbitration = this.arbitratePlan(
            context,
            {
              tasks: graph.map((task) => ({
                ...definitions.get(task.id)!,
                dependsOn: task.dependsOn.map((id) => definitions.get(id)!.key),
              })),
              territory: input.territory ?? declarations.territory ?? context.run.territory,
              contracts: input.contracts ?? declarations.contracts,
              peerRelations: input.peerRelations,
            },
            new Map([...definitions].map(([id, task]) => [task.key, id])),
            now,
          );
          if (input.territory !== undefined) declarations.territory = input.territory;
          if (input.contracts !== undefined) declarations.contracts = input.contracts;
          const intents: Coordination.SharedProjectionIntent[] = [];
          for (const definition of input.newTasks) {
            const id = ids.get(definition.key)!,
              issue = existingIssues.get(definition.key),
              marker = `<!-- postbox:${this.tenantId}:${input.runId}:task:${id} -->`;
            this.store.insertTask({
              id,
              tenantId: this.tenantId,
              crewRunId: input.runId,
              description: definition.description,
              dependsOn: graph.find((t) => t.id === id)!.dependsOn,
              role: 'worker',
              state: 'blocked',
              claimedBy: null,
              attempt: 0,
              createdAt: now,
              updatedAt: now,
            });
            context.metadata.taskLabels[id] = {
              key: definition.key,
              title: definition.title,
              capabilities: placed.get(definition.key)!.capabilities,
              reviewCapabilities: placed.get(definition.key)!.reviewCapabilities,
              integration: false,
              ...(definition.selectedMemberId
                ? { selectedMemberId: definition.selectedMemberId }
                : {}),
              ...(definition.territory !== undefined ? { territory: definition.territory } : {}),
              ...(definition.contracts !== undefined ? { contracts: definition.contracts } : {}),
            };
            projection.tasks[id] = {
              substantial: definition.substantial,
              marker,
              ...(issue ? { issueId: issue.id, issueNumber: issue.number } : {}),
            };
            if (definition.substantial) {
              const body = marker + '\n' + escapeMarkdown(definition.description);
              intents.push({
                key: 'issue:' + id,
                kind: 'issue',
                taskId: id,
                marker,
                state: 'pending',
                generation: 0,
                retries: 0,
                desiredRevision: 0,
                title: definition.title,
                body,
                payloadHash: sha256(canonicalCrewPayload({ title: definition.title, body })),
              });
            }
          }
          this.unionQaCapabilities(
            context.metadata,
            placement,
            [...placed.values()].flatMap(({ paths }) => paths),
          );
          for (const id of affected) {
            const task = tasks.find((t) => t.id === id)!;
            this.store.updateTask({
              ...task,
              dependsOn: graph.find((t) => t.id === id)!.dependsOn,
              state: 'blocked',
              claimedBy: null,
              attempt:
                task.attempt +
                (context.coordination.outcomes.some(
                  (o) =>
                    o.taskId === task.id && o.attempt === task.attempt && o.outcome === 'failed',
                )
                  ? 1
                  : 0),
              updatedAt: now,
            });
          }
          const relation = (kind: 'child' | 'dependency', id: string, dependencyId?: string) => {
            const key = kind + ':' + id + (dependencyId ? ':' + dependencyId : '');
            if (projection.intents.some((i) => i.key === key) || intents.some((i) => i.key === key))
              return;
            intents.push({
              key,
              kind,
              taskId: id,
              ...(dependencyId ? { dependencyId } : {}),
              marker: '',
              state: 'pending',
              generation: 0,
              retries: 0,
              desiredRevision: 0,
              payloadHash: sha256(
                canonicalCrewPayload({
                  taskId: id,
                  ...(dependencyId
                    ? { dependencyId }
                    : { parentIssueId: context.metadata.parentIssueId }),
                }),
              ),
            });
          };
          for (const definition of input.newTasks.filter((t) => t.substantial))
            relation('child', ids.get(definition.key)!);
          for (const task of graph)
            if (projection.tasks[task.id]?.substantial)
              for (const dep of task.dependsOn)
                if (projection.tasks[dep]?.substantial) relation('dependency', task.id, dep);
          projection.intents.splice(
            projection.intents.findIndex((i) => i.kind === 'dashboard'),
            0,
            ...intents,
          );
          if (input.territory !== undefined)
            this.store.updateCrewRun({
              ...context.run,
              territory: input.territory,
              updatedAt: now,
            });
          this.persistPlanCoordination(input.runId, arbitration, now);
          // New peer waits can target ready work outside the bounded graph amendment.
          // Withdraw it here even when refreshReady skips a paused or blocked run.
          for (const task of this.store.listTasks(input.runId)) {
            if (
              !arbitration.dependencies.some(
                (dependency) =>
                  dependency.dependentTaskId === undefined ||
                  dependency.dependentTaskId === task.id,
              )
            )
              continue;
            if (task.state === 'ready')
              this.store.updateTask({ ...task, state: 'blocked', updatedAt: now });
            for (const invitation of context.coordination.invitations.filter(
              (invitation) =>
                invitation.kind === 'work' &&
                invitation.taskId === task.id &&
                invitation.state !== 'retired',
            ))
              this.retireInvitation(invitation, 'cross-crew dependency added');
          }
          this.store.putCrewRecord({
            tenantId: this.tenantId,
            crewRunId: input.runId,
            kind: 'amendment',
            key: newId(),
            payload: {
              shared: true,
              changeRequestId: change.record.key,
              newTasks: input.newTasks,
              addDependencies: input.addDependencies,
              applierUserId: context.credential.userId,
              applierMemberId: context.assignment.memberId,
              sessionId: context.session.sessionId,
              planningAttempt: context.assignment.planningAttempt,
              designAuthorization: context.assignment.designAuthorization,
              correlationId: input.correlationId,
            },
            result: { changeRequestId: change.record.key, state: 'applied' },
          });
          context.metadata.projectionState = 'pending';
          this.refreshReady(context.credential, context, input.correlationId, 'change_amend');
          const revision = this.store.getCrewRevision(this.tenantId, input.runId);
          for (const intent of intents) intent.desiredRevision = revision;
          this.store.putSharedRun(context.metadata);
          this.notify(context.scope.scopeId);
          return this.status(context.credential, {
            contractVersion: '1.0',
            correlationId: input.correlationId,
            runId: input.runId,
            sessionId: input.sessionId,
            generation: input.generation,
          });
        },
      );
    });
  }
  private resumePlanning(
    credential: SharedCredential,
    context: ReturnType<SharedService['boundRun']>,
    correlationId: string,
    operation: SharedOperation,
    reason: string,
  ) {
    const retiredControlMessages: string[] = [];
    for (const notice of this.controlNotices(context.run.id)) {
      const delivery = this.store.getDeliveryForMessageAndRecipient(
        this.tenantId,
        notice.messageId,
        context.coordination.coordinatorActorId,
      );
      if (delivery?.state === 'pending') {
        this.store.setDeliveryState(delivery.id, 'aged_out', null);
        retiredControlMessages.push(notice.messageId);
      }
    }
    this.publishInvitation(credential, context, 'planning', correlationId, operation);
    for (const change of this.changes(context.run.id).filter(
      (c) =>
        c.view.state === 'approved' ||
        (c.view.state === 'pending' && c.blocker.classification === 'in_scope_prerequisite'),
    )) {
      const messageId = this.changeNotice(
        credential,
        context,
        change.record.key,
        change.blocker.reason,
        operation,
      );
      this.store.putCrewRecord({
        tenantId: this.tenantId,
        crewRunId: context.run.id,
        kind: 'retry',
        key: newId(),
        payload: {
          shared: true,
          sharedControl: true,
          retiredControlMessages,
          retirementReason: reason,
          changeRequestId: change.record.key,
          messageId,
          planningAttempt: context.metadata.planningAttempt,
          operatorUserId: credential.userId,
        },
        result: { messageId },
      });
    }
  }

  private recover(credential: SharedCredential, input: Coordination.SharedRecoverInput) {
    const context = this.boundRun(credential, input.runId);
    reject(credential.permissions.includes('operator'));
    const assignment = context.coordination.assignments.find(
      (a) => a.assignmentId === input.assignmentId,
    );
    if (!assignment) throw new PostboxError('NOT_FOUND', 'assignment not found');
    return this.replay(credential, 'recover', { ...input, scopeId: context.scope.scopeId }, () => {
      const detachedReason =
        assignment.state === 'fenced' && !assignment.recoveredByRequestId
          ? context.coordination.quarantines.find(
              (row) => row.assignmentId === assignment.assignmentId,
            )?.reason
          : undefined;
      const questionQuarantine = detachedReason === waitingOnAuthor;
      const qaQuarantine = assignment.kind === 'qa' && detachedReason === 'REVIEWER_MODIFIED_TREE';
      if (!this.held(assignment) && !qaQuarantine && !questionQuarantine)
        throw new PostboxError('STALE_ASSIGNMENT', 'only unresolved assignments may recover');
      if (
        this.store.getCrewRevision(this.tenantId, input.runId) !== input.expectedRevision ||
        assignment.leaseRevision !== input.expectedLeaseRevision
      )
        throw new PostboxError('STALE_REVISION', 'run/lease revision changed');
      const selectedLabel =
        assignment.kind === 'work' ? context.metadata.taskLabels[assignment.taskId!] : undefined;
      if (selectedLabel?.selectedMemberId) {
        const identity = context.metadata.memberIdentities.find(
          (m) => m.memberId === selectedLabel.selectedMemberId && m.role === 'worker',
        );
        const session = identity && this.store.getSharedSession(this.tenantId, identity.sessionId);
        const selectedCredential =
          session &&
          this.config.credentials.find(
            (c) =>
              c.id === session.credentialId &&
              c.audience === 'shared-v1' &&
              c.revokedAt === null &&
              Date.parse(c.expiresAt) > this.clock.now().getTime(),
          );
        reject(
          session && selectedCredential,
          'selected member requires current recovery authority',
        );
        const current = this.currentSession(
          selectedCredential!,
          context.scope.scopeId,
          session!.sessionId,
          session!.generation,
        );
        reject(
          hasRole(current, 'worker') &&
            subset(selectedLabel.capabilities, current.capabilities) &&
            (!input.replacementWorkspaceId ||
              current.workspaceIds.includes(input.replacementWorkspaceId)),
          'replacement workspace must remain eligible for the selected member',
        );
      }
      if (input.replacementWorkspaceId) {
        const label = assignment.taskId
          ? context.metadata.taskLabels[assignment.taskId]
          : undefined;
        // 056 FR-003: the replacement must be reachable by a host that satisfies
        // the same capabilities `eligible()` enforces. Planning and QA carry
        // theirs on the run, not on a task label; checking `[]` for them let an
        // operator pin a replacement workspace whose grant has no capable host,
        // leaving no possible claimant.
        const capabilities =
          assignment.kind === 'work'
            ? label!.capabilities
            : assignment.kind === 'review'
              ? label!.reviewCapabilities
              : assignment.kind === 'qa'
                ? this.qaCapabilitiesOf(context.metadata)
                : this.planningCapabilitiesOf(context.metadata);
        const producer =
          assignment.kind === 'review'
            ? context.coordination.assignments.find(
                (a) =>
                  a.assignmentId ===
                  context.coordination.outcomes.find(
                    (o) => o.taskId === assignment.taskId && o.attempt === assignment.attempt,
                  )?.assignmentId,
              )
            : undefined;
        const grant = this.store
          .listSharedGrants(this.tenantId, context.scope.scopeId)
          .find(
            (grant) =>
              grant.enabled &&
              grant.workspaces.some(
                (w) =>
                  w.id === input.replacementWorkspaceId &&
                  w.repositoryId === context.scope.repositoryId &&
                  ((input.proofKind !== 'isolated_workspace' && assignment.kind !== 'qa') ||
                    w.isolation === 'isolated'),
              ),
          );
        reject(
          grant &&
            context.scope.allowedPoolIds.includes(grant.poolId) &&
            hasRole(grant, this.role(assignment.kind)) &&
            subset(capabilities, grant.capabilities) &&
            (assignment.kind !== 'review' || (producer && grant.ownerUserId !== producer.userId)) &&
            (assignment.kind !== 'qa' || this.independentQa(context.metadata, grant.ownerUserId)) &&
            (assignment.kind !== 'planning' ||
              context.scope.plannerPoolIds.includes(grant.poolId)) &&
            (input.proofKind !== 'isolated_workspace' ||
              input.replacementWorkspaceId !== assignment.workspaceId),
          'replacement workspace requires current scope, repository and role grant',
        );
        reject(
          !this.store
            .listSharedRuns(this.tenantId)
            .some(
              (run) =>
                run.coordination?.assignments.some(
                  (a) =>
                    this.held(a) &&
                    a.workspaceId === input.replacementWorkspaceId &&
                    (input.proofKind !== 'verified_stop' ||
                      a.assignmentId !== assignment.assignmentId),
                ) ||
                run.coordination?.quarantines.some(
                  (q) =>
                    q.workspaceId === input.replacementWorkspaceId &&
                    (input.proofKind !== 'verified_stop' ||
                      q.assignmentId !== assignment.assignmentId),
                ),
            ),
          'replacement workspace is held or quarantined',
        );
      }
      if (input.proofKind === 'isolated_workspace') {
        if (
          !context.coordination.quarantines.some((q) => q.assignmentId === assignment.assignmentId)
        )
          context.coordination.quarantines.push({
            assignmentId: assignment.assignmentId,
            scopeId: context.scope.scopeId,
            poolId: assignment.poolId,
            hostId: assignment.hostId,
            workspaceId: assignment.workspaceId,
            reason: 'isolated replacement; old process cessation not established',
          });
      } else
        context.coordination.quarantines = context.coordination.quarantines.filter(
          (q) => q.assignmentId !== assignment.assignmentId,
        );
      // This is the authenticated operator's attestation about this exact named
      // process, never a worker assertion or a timeout-based termination claim.
      context.coordination.recoveries.push({
        requestId: input.requestId,
        assignmentId: assignment.assignmentId,
        processInstanceId: assignment.processInstanceId,
        userId: credential.userId,
        proofKind: input.proofKind,
        proofEvidenceDigest: input.proofEvidenceDigest,
        ...(input.replacementWorkspaceId
          ? { replacementWorkspaceId: input.replacementWorkspaceId }
          : {}),
        at: this.clock.now().toISOString(),
      });
      assignment.state = 'fenced';
      assignment.recoveredByRequestId = input.requestId;
      for (const invitation of context.coordination.invitations.filter(
        (i) => i.assignmentId === assignment.assignmentId && i.state !== 'retired',
      ))
        this.retireInvitation(invitation, 'explicit recovery fenced assignment');
      const member = this.store.getCrewMember(this.tenantId, assignment.memberId)!;
      this.store.updateCrewMember({
        ...member,
        state: 'dead',
        currentActivity: 'fenced by explicit recovery',
      });
      if (input.replacementWorkspaceId)
        (context.coordination.replacementWorkspaces ??= {})[
          this.workspaceKey(assignment.kind, assignment.taskId)
        ] = input.replacementWorkspaceId;
      if (!questionQuarantine && assignment.kind === 'planning') {
        context.metadata.planningAttempt++;
        context.metadata.planningState = 'queued';
        this.resumePlanning(
          credential,
          context,
          input.correlationId,
          'recover',
          'coordinator generation explicitly recovered',
        );
      } else if (assignment.kind === 'qa') {
        if (
          context.metadata.qaState === 'in_qa' &&
          assignment.attempt === context.metadata.qaAttempt
        )
          this.publishInvitation(credential, context, 'qa', input.correlationId, 'recover');
      } else if (!questionQuarantine) {
        const task = this.store.getTask(this.tenantId, assignment.taskId!)!;
        if (assignment.kind === 'work') {
          this.store.updateTask({
            ...task,
            attempt: task.attempt + 1,
            state: 'blocked',
            claimedBy: null,
            updatedAt: this.clock.now().toISOString(),
          });
          this.refreshReady(credential, context, input.correlationId, 'recover');
        } else
          this.publishInvitation(
            credential,
            context,
            'review',
            input.correlationId,
            'recover',
            task,
          );
      }
      this.store.putSharedRun(context.metadata);
      this.notify(context.scope.scopeId);
      return this.status(credential, {
        contractVersion: '1.0',
        correlationId: input.correlationId,
        runId: input.runId,
      });
    });
  }
}
