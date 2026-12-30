import { delimiter, isAbsolute } from 'node:path';
import type { Clock } from '../../domain/clock';
import { activeRecheckForTask } from '../../domain/factory-legacy-recovery';
import type { Task } from '../../domain/types';
import type { CapabilityStarvationNotice } from '../shared-github';
import { PostboxError } from '../../domain/errors';
import {
  MAX_CAPABILITY_TAGS,
  CAPABILITY_TAG_PATTERN,
  CHECK_ID_PATTERN,
  MAX_CAPABILITY_TAG_LENGTH,
  evaluateCapabilityStarvation,
  isValidCheckId,
  deriveEffectiveVerificationPolicy,
  evaluatePlacementCapabilities,
  evaluatePlacementChecks,
  evaluateStageRequiredChecks,
  extractPathsFromText,
  mergeRequiredCapabilities,
  mergeRequiredChecks,
  validatePlacementConfig,
  type EffectiveVerificationPolicy,
  type PlacementConfig,
  type PlacementRule,
} from '../../domain/placement-rules';
import type * as Coordination from '../../domain/shared';
import { VERIFICATION_JOBS_PROTOCOL_V1, normalizeSharedRole } from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGrantRecord,
  SharedScopeRecord,
  SharedSessionRecord,
  SharedReadinessCheckHistory,
  SharedVerificationReadinessOffer,
} from '../../domain/shared';
import {
  MAX_READINESS_CLOCK_SKEW_MS,
  MAX_READINESS_TTL_MS,
  MAX_READINESS_VERSION_LENGTH,
  evaluateStageReadinessWait,
  evaluateVerificationReadinessEligibility,
  formatReadinessWaitDetail,
  isVerificationReadinessRequired,
  parseStrictIsoTimestampMs,
  sortedUniqueStrings,
  type EligibilityStage,
  type VerificationReadinessCandidate,
  type VerificationReadinessEligibilityResult,
  type VerificationReadinessWaitNotice,
} from '../../domain/verification-eligibility';
import { canonicalCrewPayload, type Store } from '../../store/store';
import type { PlacementRulesResolver, SharedRunWithPlacement } from './shared-context';
import { verificationGrantAllows } from './shared-verification-jobs';
import {
  blockingCrossCrewDependencies,
  peerPreparationNeedsOperator,
} from './shared-cross-crew-dependencies';
import { pendingBulletinBatch } from './shared-coordination-queue';
import {
  pinnedStageChecks,
  sha256,
  hasUnverifiablePathChecks,
  activeWaitingCandidateForTask,
  evaluateWaitingCandidateBaseAuthoritySync,
  validateWaitingCandidateAcceptedProofs,
  type WaitingCandidateBaseAuthorityParams,
} from './shared-verification-proofs';

/** A confined, validated repository config reader, constructed only on first mapped use. */
export interface SharedPlacementRepositoryReader {
  read(repositoryPath: string): { placement?: PlacementConfig };
}

export interface SharedPlacementCollaborators {
  repositoryPaths(): ReadonlyMap<string, string>;
  repositoryConfigReader(): SharedPlacementRepositoryReader;
  placementRulesResolver?: PlacementRulesResolver;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  grant(credential: SharedCredential, scope: SharedScopeRecord): SharedGrantRecord;
  held(assignment: Coordination.SharedAssignmentRecord): boolean;
  leaseExpired(assignment: Coordination.SharedAssignmentRecord): boolean;
  questionBlocks(metadata: Coordination.SharedRunRecord, taskId?: string): boolean;
  prerequisites(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
    tasks?: Task[],
  ): boolean;
  accepted(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord, task: Task): boolean;
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  workspaceKey(kind: Coordination.SharedAssignmentKind, taskId?: string): string;
  independentQa(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    userId: string,
  ): boolean;
  waitingCandidateBaseContext(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    wc: Coordination.SharedWaitingCandidateRecord,
  ): { params: WaitingCandidateBaseAuthorityParams };
}

export interface SharedPlanningPlacement {
  issueLabels: string[];
  planningCapabilities: string[];
  planningChecks: string[];
  effectiveVerificationPolicy?: EffectiveVerificationPolicy;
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

function isVerificationPolicyOptedIn(
  config: PlacementConfig | undefined,
): config is PlacementConfig {
  if (!config) return false;
  if (config.policyVersion !== undefined) return true;
  if (config.checks !== undefined && Object.keys(config.checks).length > 0) return true;
  return config.rules.some((rule) => (rule.requireChecks?.length ?? 0) > 0);
}

export function validateScopeVerificationPolicy(value: unknown): PlacementConfig {
  try {
    return validatePlacementConfig(value, 'verificationPolicy');
  } catch (error) {
    if (error instanceof PostboxError && error.code === 'INVALID_BODY')
      throw new PostboxError('BAD_REQUEST', error.message);
    throw error;
  }
}

/** Placement config attached to a scope record by an older settings client or the operator. */
function attachedPlacementConfig(scope: SharedScopeRecord): PlacementConfig | undefined {
  const holders: unknown[] = [
    (scope as { placement?: unknown }).placement,
    (scope as { config?: unknown }).config,
  ];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue;
    const placement = 'rules' in holder ? holder : (holder as { placement?: unknown }).placement;
    if (placement && typeof placement === 'object' && 'rules' in placement)
      return validatePlacementConfig(placement);
  }
  return undefined;
}

/**
 * Combine repository/base placement config with an explicit scope-level
 * verification policy without allowing colliding rule IDs or check pin merges
 * to silently drop mandatory checks.
 */
function combinePlacementConfigs(
  base: PlacementConfig | undefined,
  override: PlacementConfig | undefined,
): PlacementConfig | undefined {
  if (!base) return override;
  if (!override) return base;
  const rules: PlacementRule[] = [...override.rules];
  const seenIds = new Set(rules.map((rule) => rule.id));
  const seenJson = new Set(rules.map((rule) => canonicalCrewPayload(rule)));
  for (const rule of base.rules) {
    if (seenJson.has(canonicalCrewPayload(rule))) continue;
    let id = rule.id;
    if (seenIds.has(id)) {
      const baseId = rule.id.slice(0, 120);
      let suffix = 0;
      do {
        id = suffix === 0 ? `repo:${baseId}` : `repo:${suffix}:${baseId}`.slice(0, 128);
        suffix += 1;
      } while (seenIds.has(id));
    }
    seenIds.add(id);
    seenJson.add(canonicalCrewPayload(rule));
    rules.push(id === rule.id ? rule : { ...rule, id });
  }
  const normalizedBaseChecks =
    base.checks !== undefined
      ? validatePlacementConfig({ checks: base.checks, rules: [] }, 'verificationPolicy').checks
      : undefined;
  const normalizedOverrideChecks =
    override.checks !== undefined
      ? validatePlacementConfig({ checks: override.checks, rules: [] }, 'verificationPolicy').checks
      : undefined;
  const checks: NonNullable<PlacementConfig['checks']> = { ...(normalizedBaseChecks ?? {}) };
  for (const [checkId, overridePin] of Object.entries(normalizedOverrideChecks ?? {})) {
    if (
      Object.hasOwn(checks, checkId) &&
      canonicalCrewPayload(checks[checkId]) !== canonicalCrewPayload(overridePin)
    ) {
      throw new PostboxError(
        'CONFLICT',
        `verificationPolicy.checks[${checkId}] conflicts with repository check pin`,
      );
    }
    checks[checkId] = overridePin;
  }
  const policyVersion = override.policyVersion ?? base.policyVersion;
  return validatePlacementConfig(
    {
      ...(policyVersion !== undefined ? { policyVersion } : {}),
      ...(Object.keys(checks).length > 0 ? { checks } : {}),
      rules,
    },
    'verificationPolicy',
  );
}

const subset = <T>(values: T[], ceiling: T[]) => values.every((value) => ceiling.includes(value));
const hasRole = (
  authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
  role: Coordination.CanonicalSharedRole,
) =>
  authority.roles.map(normalizeSharedRole).includes(role) ||
  (role === 'qa' && authority.capabilities.includes('qa'));
const assignmentRoles = {
  planning: 'planner',
  coordination: 'planner',
  work: 'worker',
  review: 'reviewer',
  qa: 'qa',
} as const;
const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

const MAX_SEEN_PROBE_DIGESTS = 64;

function appendUniqueDigest(existing: readonly string[], digest: string): string[] {
  const next = existing.filter((d) => d !== digest);
  next.push(digest);
  return next.length > MAX_SEEN_PROBE_DIGESTS ? next.slice(-MAX_SEEN_PROBE_DIGESTS) : next;
}

export function mergeReadinessBoundaryAtMs(
  sessions: readonly SharedSessionRecord[],
  scopeId: string,
): number | undefined {
  let boundary: number | undefined;
  for (const session of sessions) {
    if (session.scopeId !== scopeId || session.readinessBoundaryAtMs === undefined) continue;
    boundary =
      boundary === undefined
        ? session.readinessBoundaryAtMs
        : Math.max(boundary, session.readinessBoundaryAtMs);
  }
  return boundary;
}

export function mergeReadinessHistories(
  sessions: readonly SharedSessionRecord[],
  scopeId: string,
): Record<string, SharedReadinessCheckHistory> | undefined {
  const ordered = sessions
    .filter((s) => s.scopeId === scopeId && s.readinessHistory !== undefined)
    .sort((a, b) => a.generation - b.generation);
  if (ordered.length === 0) return undefined;
  const merged: Record<string, SharedReadinessCheckHistory> = {};
  for (const session of ordered) {
    for (const [checkId, entry] of Object.entries(session.readinessHistory ?? {})) {
      const prev = Object.hasOwn(merged, checkId) ? merged[checkId] : undefined;
      let seen = prev ? [...prev.seenProbeDigests] : [];
      for (const digest of entry.seenProbeDigests) {
        seen = appendUniqueDigest(seen, digest);
      }
      const withdrawnAtMs =
        prev?.withdrawnAtMs === undefined && entry.withdrawnAtMs === undefined
          ? undefined
          : Math.max(prev?.withdrawnAtMs ?? 0, entry.withdrawnAtMs ?? 0);
      const lastProbedAtMs = prev
        ? Math.max(prev.lastProbedAtMs, entry.lastProbedAtMs)
        : entry.lastProbedAtMs;
      merged[checkId] = {
        lastProbedAtMs,
        ...(withdrawnAtMs !== undefined ? { withdrawnAtMs } : {}),
        ...(entry.activeProbeDigest !== undefined
          ? {
              activeProbeDigest: entry.activeProbeDigest,
              activeOfferFingerprint: entry.activeOfferFingerprint,
              activeSessionId: entry.activeSessionId,
              activeGeneration: entry.activeGeneration,
            }
          : {}),
        seenProbeDigests: seen,
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function fenceReadinessHistory(
  history: Record<string, SharedReadinessCheckHistory> | undefined,
  nowMs: number,
): Record<string, SharedReadinessCheckHistory> | undefined {
  if (!history) return undefined;
  const entries = Object.entries(history);
  if (entries.length === 0) return undefined;
  const fenced: Record<string, SharedReadinessCheckHistory> = {};
  for (const [checkId, entry] of entries) {
    const withdrawnAtMs = Math.max(entry.withdrawnAtMs ?? 0, nowMs);
    fenced[checkId] = {
      lastProbedAtMs: entry.lastProbedAtMs,
      ...(withdrawnAtMs !== undefined ? { withdrawnAtMs } : {}),
      seenProbeDigests: [...entry.seenProbeDigests],
    };
  }
  return fenced;
}

export function advanceReadinessHistory(
  priorHistory: Record<string, SharedReadinessCheckHistory> | undefined,
  acceptedOffers: readonly SharedVerificationReadinessOffer[] | undefined,
  sessionId: string,
  generation: number,
  nowMs: number,
  kind: 'register' | 'heartbeat',
): Record<string, SharedReadinessCheckHistory> | undefined {
  const next: Record<string, SharedReadinessCheckHistory> = {};
  const offerByCheck = new Map<string, SharedVerificationReadinessOffer>();
  for (const offer of acceptedOffers ?? []) {
    offerByCheck.set(offer.checkId, offer);
  }
  for (const [checkId, entry] of Object.entries(priorHistory ?? {})) {
    if (offerByCheck.has(checkId)) {
      next[checkId] = {
        ...entry,
        seenProbeDigests: [...entry.seenProbeDigests],
      };
      continue;
    }
    const withdrawnAtMs = Math.max(entry.withdrawnAtMs ?? 0, nowMs);
    next[checkId] = {
      lastProbedAtMs: entry.lastProbedAtMs,
      ...(withdrawnAtMs !== undefined ? { withdrawnAtMs } : {}),
      seenProbeDigests: [...entry.seenProbeDigests],
    };
  }
  for (const offer of acceptedOffers ?? []) {
    const prev = Object.hasOwn(next, offer.checkId) ? next[offer.checkId] : undefined;
    const probedAtMs = parseStrictIsoTimestampMs(offer.probedAt)!;
    const fingerprint = canonicalCrewPayload(offer);
    const isKeepAlive =
      kind === 'heartbeat' &&
      prev?.activeSessionId === sessionId &&
      prev?.activeGeneration === generation &&
      prev?.activeProbeDigest === offer.probeDigest;
    if (isKeepAlive && prev) {
      next[offer.checkId] = {
        ...prev,
        seenProbeDigests: [...prev.seenProbeDigests],
      };
      continue;
    }
    const seenProbeDigests = appendUniqueDigest(prev?.seenProbeDigests ?? [], offer.probeDigest);
    next[offer.checkId] = {
      lastProbedAtMs: prev ? Math.max(prev.lastProbedAtMs, probedAtMs) : probedAtMs,
      activeProbeDigest: offer.probeDigest,
      activeOfferFingerprint: fingerprint,
      activeSessionId: sessionId,
      activeGeneration: generation,
      seenProbeDigests,
    };
  }
  return Object.keys(next).length > 0 ? next : undefined;
}
/** Owns placement requirements, readiness history and eligibility; mutations stay with callers. */
export class SharedPlacement {
  private readonly scopePlacementRules = new Map<string, readonly PlacementRule[]>();
  private crewFileReader: SharedPlacementRepositoryReader | undefined;

  constructor(
    private readonly store: Pick<
      Store,
      | 'getCrewRun'
      | 'listSharedSessions'
      | 'listTasks'
      | 'getTask'
      | 'listCrossCrewDependencies'
      | 'getRunGitState'
    > &
      Partial<Pick<Store, 'getCrossCrewPact'>>,
    private readonly clock: Clock,
    private readonly config: SharedConfiguration,
    private readonly tenantId: string,
    private readonly collaborators: SharedPlacementCollaborators,
  ) {}

  getSharedRepoPath(scope: Pick<SharedScopeRecord, 'owner' | 'repository'>): string | undefined {
    return this.collaborators
      .repositoryPaths()
      .get(`${scope.owner}/${scope.repository}`.toLowerCase());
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
  placementConfig(scope: SharedScopeRecord): PlacementConfig | undefined {
    const explicit = this.scopePlacementRules.get(scope.scopeId);
    let base: PlacementConfig | undefined;
    if (explicit) {
      base = { rules: [...explicit] };
    } else {
      const resolved = this.collaborators.placementRulesResolver?.(scope);
      base = resolved
        ? { rules: [...resolved] }
        : (this.repositoryPlacementConfig(scope) ?? attachedPlacementConfig(scope));
    }
    if (scope.verificationPolicy === undefined) return base;
    const scopePolicy = validateScopeVerificationPolicy(scope.verificationPolicy);
    return combinePlacementConfigs(base, scopePolicy);
  }

  placementRules(scope: SharedScopeRecord): readonly PlacementRule[] {
    return this.placementConfig(scope)?.rules ?? [];
  }

  /**
   * Placement config from the repository's own `.postbox/crew.yaml` (056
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
  private repositoryPlacementConfig(scope: SharedScopeRecord): PlacementConfig | undefined {
    const repoPath = this.getSharedRepoPath(scope);
    if (repoPath === undefined) return undefined;
    // Honors the engine's crew-file byte limit; the reader takes the repo-root
    // allowlist and auth mode from the environment itself, as every other
    // ProjectConfigService does.
    this.crewFileReader ??= this.collaborators.repositoryConfigReader();
    return this.crewFileReader.read(repoPath).placement;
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
  placedTask(
    metadata: Coordination.SharedRunRecord,
    task: Coordination.SharedPlanTask,
    rules: readonly PlacementRule[],
  ): {
    capabilities: string[];
    reviewCapabilities: string[];
    workChecks: string[];
    reviewChecks: string[];
    paths: string[];
  } {
    const paths = extractPathsFromText(`${task.title}\n${task.description}`);
    const context = {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      paths,
    };
    const policy = metadata.effectiveVerificationPolicy;
    const capabilityRules = policy?.rules ?? rules;
    const union = (role: 'dev' | 'reviewer', planner: string[]) =>
      SharedPlacement.unionCapabilities(
        evaluatePlacementCapabilities(capabilityRules, { ...context, role }),
        planner,
      );
    const workChecks = policy
      ? evaluateStageRequiredChecks(policy, {
          issueLabels: context.issueLabels,
          plannedPaths: paths,
          stage: 'work',
        })
      : [];
    const reviewChecks = policy
      ? evaluateStageRequiredChecks(policy, {
          issueLabels: context.issueLabels,
          plannedPaths: paths,
          stage: 'review',
        })
      : [];
    return {
      paths,
      capabilities: union('dev', task.capabilities),
      reviewCapabilities: union('reviewer', task.reviewCapabilities),
      workChecks,
      reviewChecks,
    };
  }

  /** Rule-derived `pm` capabilities recorded at admission (056 FR-003); empty when no rule matched. */
  planningCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).planningCapabilities ?? [];
  }

  planningChecksOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).planningChecks ?? [];
  }

  /** Admission pins issue context and verification policy before later plans or amendments. */
  planningPlacement(
    scope: SharedScopeRecord,
    issue: { labels: readonly string[]; title: string; body: string },
  ): SharedPlanningPlacement {
    const placementCfg = this.placementConfig(scope);
    const placement = placementCfg?.rules ?? [];
    const issueLabels = [
      ...new Set(issue.labels.map((label) => label.trim().toLowerCase()).filter(Boolean)),
    ];
    const issuePaths = extractPathsFromText(`${issue.title}\n${issue.body}`);
    const planningCapabilities = evaluatePlacementCapabilities(placement, {
      issueLabels,
      paths: issuePaths,
      role: 'pm',
    });
    const effectiveVerificationPolicy =
      placementCfg &&
      (scope.verificationPolicy !== undefined || isVerificationPolicyOptedIn(placementCfg))
        ? deriveEffectiveVerificationPolicy(placementCfg, {
            issueLabels,
            paths: issuePaths,
          })
        : undefined;
    const planningChecks = effectiveVerificationPolicy
      ? evaluatePlacementChecks(effectiveVerificationPolicy.rules, {
          issueLabels,
          paths: issuePaths,
          role: 'pm',
        })
      : [];
    return { issueLabels, planningCapabilities, planningChecks, effectiveVerificationPolicy };
  }

  requiredChecksForStage(
    metadata: Coordination.SharedRunRecord,
    kind: Coordination.SharedAssignmentKind,
    taskId?: string,
  ): string[] {
    if (kind === 'coordination') return [];
    if (kind === 'planning') return this.planningChecksOf(metadata);
    return pinnedStageChecks(metadata, kind, taskId);
  }

  qaCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[] {
    return (metadata as SharedRunWithPlacement).qaCapabilities ?? [];
  }

  /**
   * Run-level QA capabilities: issue labels plus every planned task's paths,
   * unioned across amendments so rule-derived tags are never weakened.
   */
  unionQaCapabilities(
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

  /**
   * Run-level QA check IDs: evaluated exclusively against the run's
   * admission-pinned `effectiveVerificationPolicy` and merged monotonically so
   * later config edits or amendments can never weaken mandatory QA gates.
   */
  unionQaChecks(
    metadata: Coordination.SharedRunRecord,
    plannedPaths: readonly string[],
    actualPaths: readonly string[] = [],
  ): void {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return;
    const evaluated = evaluateStageRequiredChecks(policy, {
      issueLabels: (metadata as SharedRunWithPlacement).issueLabels ?? [],
      plannedPaths,
      actualPaths,
      stage: 'qa',
    });
    const qaChecks = mergeRequiredChecks(metadata.qaChecks ?? [], evaluated);
    if (qaChecks.length) metadata.qaChecks = qaChecks;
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
      this.collaborators.held(assignment) && !this.collaborators.leaseExpired(assignment);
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
    if (metadata.planningState === 'queued' && !this.collaborators.questionBlocks(metadata))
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
        this.collaborators.prerequisites(metadata, scope, task, tasks) &&
        !claimed('work')
      )
        record(label.title, label.capabilities, hosts('worker'));
      else if (
        task.state === 'completed' &&
        !this.collaborators.accepted(metadata, scope, task) &&
        !this.collaborators.questionBlocks(metadata, task.id) &&
        this.collaborators.outcomeFor(metadata, task)?.sourceDigest &&
        !claimed('review')
      )
        record(`${label.title} (review)`, label.reviewCapabilities, hosts('reviewer'));
    }
    if (
      metadata.qaState === 'in_qa' &&
      !this.collaborators.questionBlocks(metadata) &&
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

  activeCredentialForSession(
    session: SharedSessionRecord,
    nowMs: number,
  ): SharedCredential | undefined {
    return this.config.credentials.find(
      (c) =>
        c.id === session.credentialId &&
        c.audience === 'shared-v1' &&
        c.revokedAt === null &&
        Date.parse(c.expiresAt) > nowMs,
    );
  }

  currentCandidateAuthority(
    scope: SharedScopeRecord,
    session: SharedSessionRecord,
    nowMs: number,
    options?: {
      requireNotDraining?: boolean;
      role?: Coordination.CanonicalSharedRole;
      kind?: Coordination.SharedAssignmentKind;
      workspaceId?: string;
      requireIsolatedWorkspace?: boolean;
    },
  ): { credential: SharedCredential; grant: SharedGrantRecord } | undefined {
    if (
      session.status !== 'active' ||
      session.scopeId !== scope.scopeId ||
      Date.parse(session.expiresAt) <= nowMs ||
      (options?.requireNotDraining && session.activity === 'draining') ||
      (options?.role && !hasRole(session, options.role))
    ) {
      return undefined;
    }
    const credential = this.activeCredentialForSession(session, nowMs);
    if (
      !credential ||
      credential.userId !== session.userId ||
      credential.poolId !== session.poolId
    ) {
      return undefined;
    }
    let grant: SharedGrantRecord;
    try {
      this.collaborators.currentSession(
        credential,
        scope.scopeId,
        session.sessionId,
        session.generation,
      );
      grant = this.collaborators.grant(credential, scope);
    } catch (error) {
      if (
        error instanceof PostboxError &&
        ['FORBIDDEN', 'NOT_FOUND', 'STALE_ASSIGNMENT'].includes(error.code)
      ) {
        return undefined;
      }
      throw error;
    }
    if (options?.role && (!hasRole(grant, options.role) || !hasRole(credential, options.role))) {
      return undefined;
    }
    if (
      (options?.kind === 'planning' || options?.kind === 'coordination') &&
      (!credential.permissions.includes('plan') || !scope.plannerPoolIds.includes(grant.poolId))
    ) {
      return undefined;
    }
    const requireIsolated = Boolean(options?.requireIsolatedWorkspace || options?.kind === 'qa');
    if (options?.workspaceId) {
      if (
        !session.workspaceIds.includes(options.workspaceId) ||
        !grant.workspaces.some(
          (w) =>
            w.id === options.workspaceId &&
            w.repositoryId === scope.repositoryId &&
            (!requireIsolated || w.isolation === 'isolated'),
        )
      ) {
        return undefined;
      }
    } else if (requireIsolated) {
      if (
        !session.workspaceIds.some((id) =>
          grant.workspaces.some(
            (w) =>
              w.id === id && w.repositoryId === scope.repositoryId && w.isolation === 'isolated',
          ),
        )
      ) {
        return undefined;
      }
    }
    return { credential, grant };
  }

  evaluateSessionReadiness(
    scopeId: string,
    metadata: Coordination.SharedRunRecord,
    stage: EligibilityStage,
    requiredChecks: readonly string[],
    session: SharedSessionRecord,
    grantCapabilities: readonly string[] | undefined,
    credentialCapabilities: readonly string[] | undefined,
    nowMs: number,
    requireNotDraining = true,
  ): VerificationReadinessEligibilityResult {
    return evaluateVerificationReadinessEligibility({
      scopeId,
      stage,
      policy: metadata.effectiveVerificationPolicy,
      requiredChecks,
      session,
      grantCapabilities,
      credentialCapabilities,
      nowMs,
      requireNotDraining,
      requireAuthorityLists: true,
    });
  }

  /**
   * 056 FR-003/FR-004: every waiting item whose required verification checks
   * lack an approved pin (`unconfigured_mandatory_check`) or have no online,
   * non-draining, role-authorized, readiness-fresh host (`waiting_unavailable`).
   * Evaluated live through the same common eligibility module used by
   * `inbox`, `claim`, `recover`, and `selectedMemberId` checks.
   */
  verificationReadinessWaits(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
  ): VerificationReadinessWaitNotice[] {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return [];
    const run = this.store.getCrewRun(this.tenantId, metadata.runId);
    if (!run || ['done', 'failed', 'stopped'].includes(run.state)) return [];
    if (metadata.reconciliation?.blocked) return [];
    const nowMs = this.clock.now().getTime();
    const sessions = this.store.listSharedSessions(this.tenantId, scope.scopeId);
    const candidatesFor = (
      role: Coordination.CanonicalSharedRole,
      requiredCaps: readonly string[],
      kind: Coordination.SharedAssignmentKind,
      taskId?: string,
      extra?: (session: SharedSessionRecord) => boolean,
    ): VerificationReadinessCandidate[] => {
      const pin =
        metadata.coordination?.replacementWorkspaces?.[
          this.collaborators.workspaceKey(kind, taskId)
        ];
      return sessions.flatMap((session) => {
        if (!subset([...requiredCaps], session.capabilities)) return [];
        if (extra && !extra(session)) return [];
        const authority = this.currentCandidateAuthority(scope, session, nowMs, {
          requireNotDraining: true,
          role,
          kind,
          workspaceId: pin,
        });
        if (!authority) return [];
        return [
          {
            session,
            grantCapabilities: authority.grant.capabilities,
            credentialCapabilities: authority.credential.capabilities,
          },
        ];
      });
    };
    const live = (assignment: Coordination.SharedAssignmentRecord) =>
      this.collaborators.held(assignment) && !this.collaborators.leaseExpired(assignment);
    const assignments = metadata.coordination?.assignments ?? [];
    const waits: VerificationReadinessWaitNotice[] = [];
    const record = (
      label: string,
      stage: EligibilityStage,
      requiredChecks: string[],
      candidates: readonly VerificationReadinessCandidate[],
      taskId?: string,
    ) => {
      if (!isVerificationReadinessRequired(policy, requiredChecks)) return;
      const result = evaluateStageReadinessWait({
        scopeId: scope.scopeId,
        stage,
        policy,
        requiredChecks,
        candidates,
        nowMs,
      });
      if (result.status === 'eligible') return;
      waits.push({
        label,
        stage,
        ...(taskId ? { taskId } : {}),
        status: result.status,
        requiredChecks: result.requiredChecks,
        coveredChecks: result.coveredChecks,
        missingChecks: result.missingChecks,
        unconfiguredChecks: result.unconfiguredChecks,
        singleHostEligible: result.singleHostEligible,
        perCheck: result.perCheck,
        onlineHostsChecked: result.onlineHostsChecked,
        detail: formatReadinessWaitDetail(result),
      });
    };
    if (
      metadata.planningState === 'queued' &&
      !this.collaborators.questionBlocks(metadata) &&
      !assignments.some(
        (a) => a.kind === 'planning' && a.planningAttempt === metadata.planningAttempt && live(a),
      )
    ) {
      const requiredChecks = this.requiredChecksForStage(metadata, 'planning');
      record(
        'Planning',
        'planning',
        requiredChecks,
        candidatesFor('planner', this.planningCapabilitiesOf(metadata), 'planning'),
      );
    }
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
        this.collaborators.prerequisites(metadata, scope, task, tasks) &&
        !claimed('work')
      ) {
        const requiredChecks = this.requiredChecksForStage(metadata, 'work', task.id);
        record(
          label.title,
          'work',
          requiredChecks,
          candidatesFor('worker', label.capabilities, 'work', task.id, (session) =>
            !label.selectedMemberId
              ? true
              : metadata.memberIdentities.some(
                  (m) =>
                    m.memberId === label.selectedMemberId &&
                    m.sessionId === session.sessionId &&
                    m.role === 'worker',
                ),
          ),
          task.id,
        );
      } else if (
        task.state === 'completed' &&
        !this.collaborators.accepted(metadata, scope, task) &&
        !this.collaborators.questionBlocks(metadata, task.id) &&
        !claimed('review')
      ) {
        const outcome = this.collaborators.outcomeFor(metadata, task);
        const producer =
          outcome?.sourceDigest &&
          metadata.coordination?.assignments.find((a) => a.assignmentId === outcome.assignmentId);
        if (outcome?.sourceDigest && producer) {
          const requiredChecks = this.requiredChecksForStage(metadata, 'review', task.id);
          record(
            `${label.title} (review)`,
            'review',
            requiredChecks,
            candidatesFor(
              'reviewer',
              label.reviewCapabilities,
              'review',
              task.id,
              (session) =>
                !this.requiresDistinctReviewUser(scope) || producer.userId !== session.userId,
            ),
            task.id,
          );
        }
      }
    }
    if (
      metadata.qaState === 'in_qa' &&
      !this.collaborators.questionBlocks(metadata) &&
      !assignments.some(
        (a) =>
          a.kind === 'qa' &&
          a.attempt === metadata.qaAttempt &&
          a.reviewedIntegrationSha === metadata.reviewedIntegrationSha &&
          live(a),
      )
    ) {
      const requiredChecks = this.requiredChecksForStage(metadata, 'qa');
      record(
        'QA',
        'qa',
        requiredChecks,
        candidatesFor('qa', this.qaCapabilitiesOf(metadata), 'qa', undefined, (session) =>
          this.collaborators.independentQa(scope, metadata, session.userId),
        ),
      );
    }
    return waits;
  }

  validateReadinessOffers(
    credential: SharedCredential,
    grant: SharedGrantRecord,
    scope: SharedScopeRecord,
    sessionCapabilities: string[],
    rawOffers: SharedVerificationReadinessOffer[] | undefined,
    priorHistory: Record<string, SharedReadinessCheckHistory> | undefined,
    priorBoundaryAtMs: number | undefined,
    context: { kind: 'register' | 'heartbeat'; sessionId?: string; generation: number },
    nowMs: number,
  ): SharedVerificationReadinessOffer[] | undefined {
    if (rawOffers === undefined) return undefined;
    if (rawOffers.length === 0) return [];
    const checks = this.placementConfig(scope)?.checks;
    const seenCheckIds = new Set<string>();
    const normalized: SharedVerificationReadinessOffer[] = [];
    for (const offer of rawOffers) {
      if (!isValidCheckId(offer.checkId)) {
        throw new PostboxError('BAD_REQUEST', 'invalid readiness checkId');
      }
      if (seenCheckIds.has(offer.checkId)) {
        throw new PostboxError('BAD_REQUEST', 'duplicate readiness offer for checkId');
      }
      seenCheckIds.add(offer.checkId);
      if (
        typeof offer.profileVersion !== 'string' ||
        offer.profileVersion.length < 1 ||
        offer.profileVersion.length > MAX_READINESS_VERSION_LENGTH ||
        !CHECK_ID_PATTERN.test(offer.profileVersion)
      ) {
        throw new PostboxError('BAD_REQUEST', 'invalid readiness profileVersion token');
      }
      reject(offer.scopeId === scope.scopeId, 'readiness offer scope does not match session scope');
      for (const tag of offer.requiredCapabilities) {
        if (tag.toLowerCase() === 'qa') {
          throw new PostboxError(
            'FORBIDDEN',
            'reserved capability tag qa is not allowed in readiness offers',
          );
        }
        if (
          tag.length < 1 ||
          tag.length > MAX_CAPABILITY_TAG_LENGTH ||
          !CAPABILITY_TAG_PATTERN.test(tag)
        ) {
          throw new PostboxError('BAD_REQUEST', 'invalid readiness capability tag');
        }
      }
      reject(
        subset(offer.requiredCapabilities, sessionCapabilities) &&
          subset(offer.requiredCapabilities, grant.capabilities) &&
          subset(offer.requiredCapabilities, credential.capabilities),
        'readiness offer capabilities exceed session authority',
      );
      const probedAtMs = parseStrictIsoTimestampMs(offer.probedAt);
      const expiresAtMs = parseStrictIsoTimestampMs(offer.expiresAt);
      if (probedAtMs === null || expiresAtMs === null) {
        throw new PostboxError('BAD_REQUEST', 'invalid readiness offer timestamp');
      }
      if (probedAtMs > nowMs + MAX_READINESS_CLOCK_SKEW_MS) {
        throw new PostboxError('BAD_REQUEST', 'readiness offer probedAt is too far in the future');
      }
      if (expiresAtMs <= probedAtMs) {
        throw new PostboxError('BAD_REQUEST', 'readiness offer expiresAt must follow probedAt');
      }
      if (expiresAtMs - probedAtMs > MAX_READINESS_TTL_MS) {
        throw new PostboxError('BAD_REQUEST', 'readiness offer TTL exceeds maximum bound');
      }
      if (expiresAtMs <= nowMs) {
        throw new PostboxError('BAD_REQUEST', 'readiness offer has expired');
      }
      const normalizedCaps = sortedUniqueStrings(offer.requiredCapabilities);
      const pin =
        checks && Object.hasOwn(checks, offer.checkId) ? checks[offer.checkId] : undefined;
      if (!pin) {
        throw new PostboxError(
          'FORBIDDEN',
          'readiness offer check is not approved by scope policy',
        );
      }
      if (
        pin.profileVersion !== offer.profileVersion ||
        pin.profileDigest !== offer.profileDigest ||
        (pin.inputsDigest !== undefined && pin.inputsDigest !== offer.inputsDigest)
      ) {
        throw new PostboxError(
          'FORBIDDEN',
          'readiness offer does not match approved scope check pin',
        );
      }
      if (
        pin.requiredCapabilities !== undefined &&
        canonicalCrewPayload(sortedUniqueStrings(pin.requiredCapabilities)) !==
          canonicalCrewPayload(normalizedCaps)
      ) {
        throw new PostboxError(
          'FORBIDDEN',
          'readiness offer capabilities do not match approved scope check pin',
        );
      }
      const normalizedOffer: SharedVerificationReadinessOffer = {
        scopeId: offer.scopeId,
        checkId: offer.checkId,
        profileVersion: offer.profileVersion,
        profileDigest: offer.profileDigest,
        inputsDigest: offer.inputsDigest,
        requiredCapabilities: normalizedCaps,
        probedAt: offer.probedAt,
        expiresAt: offer.expiresAt,
        probeDigest: offer.probeDigest,
      };
      const prev =
        priorHistory && Object.hasOwn(priorHistory, offer.checkId)
          ? priorHistory[offer.checkId]
          : undefined;
      const isActiveKeepAlive =
        prev !== undefined &&
        context.kind === 'heartbeat' &&
        prev.activeSessionId === context.sessionId &&
        prev.activeGeneration === context.generation &&
        prev.activeProbeDigest === normalizedOffer.probeDigest;
      if (isActiveKeepAlive) {
        const offerFingerprint = canonicalCrewPayload(normalizedOffer);
        if (prev.activeOfferFingerprint !== offerFingerprint) {
          throw new PostboxError(
            'CONFLICT',
            'readiness offer probeDigest reused with changed payload',
          );
        }
      } else {
        const wasActiveOnCurrentSession =
          prev !== undefined &&
          context.kind === 'heartbeat' &&
          prev.activeSessionId === context.sessionId &&
          prev.activeGeneration === context.generation &&
          prev.activeProbeDigest !== undefined;
        if (
          !wasActiveOnCurrentSession &&
          priorBoundaryAtMs !== undefined &&
          probedAtMs <= priorBoundaryAtMs
        ) {
          throw new PostboxError(
            'CONFLICT',
            'readiness offer must be probed after the latest snapshot or restart',
          );
        }
        if (prev) {
          if (prev.seenProbeDigests.includes(normalizedOffer.probeDigest)) {
            throw new PostboxError(
              'CONFLICT',
              'readiness offer probeDigest was already used or withdrawn',
            );
          }
          if (probedAtMs <= prev.lastProbedAtMs) {
            throw new PostboxError(
              'CONFLICT',
              'readiness offer probedAt must be newer than prior report',
            );
          }
          if (prev.withdrawnAtMs !== undefined && probedAtMs <= prev.withdrawnAtMs) {
            throw new PostboxError(
              'CONFLICT',
              'readiness offer must be probed after withdrawal or restart',
            );
          }
        }
      }
      normalized.push(normalizedOffer);
    }
    return normalized.sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0));
  }

  requiresDistinctReviewUser(scope: SharedScopeRecord): boolean {
    return (scope.reviewIndependence ?? 'distinct_user') === 'distinct_user';
  }

  isOwnedActiveClaimedInvitation(
    metadata: Coordination.SharedRunRecord,
    session: SharedSessionRecord,
    invitation: Coordination.SharedInvitationRecord,
  ): boolean {
    if (invitation.state !== 'claimed' || !invitation.assignmentId) return false;
    const assignment = metadata.coordination?.assignments.find(
      (a) => a.assignmentId === invitation.assignmentId,
    );
    return Boolean(
      assignment &&
      assignment.sessionId === session.sessionId &&
      assignment.generation === session.generation &&
      assignment.state === 'active' &&
      !this.collaborators.leaseExpired(assignment),
    );
  }

  eligible(
    credential: SharedCredential,
    session: SharedSessionRecord,
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    invitation: Coordination.SharedInvitationRecord,
    options?: { skipReadinessCheck?: boolean; verifiedWaitingCandidateIds?: ReadonlySet<string> },
  ): boolean {
    if (metadata.reconciliation?.blocked || peerPreparationNeedsOperator(metadata)) return false;
    if (
      !hasRole(session, assignmentRoles[invitation.kind]) ||
      this.collaborators.questionBlocks(metadata, invitation.taskId)
    )
      return false;
    const pin =
      metadata.coordination?.replacementWorkspaces?.[
        this.collaborators.workspaceKey(invitation.kind, invitation.taskId)
      ];
    if (pin && !session.workspaceIds.includes(pin)) return false;
    if (invitation.kind === 'coordination') {
      const pact =
        invitation.pactId &&
        this.store.getCrossCrewPact?.(this.tenantId, scope.scopeId, invitation.pactId);
      const current =
        invitation.coordinationKind === 'bulletin'
          ? invitation.bulletinBatch &&
            (invitation.state === 'claimed'
              ? metadata.coordination?.assignments.some(
                  (assignment) =>
                    assignment.assignmentId === invitation.assignmentId &&
                    assignment.kind === 'coordination' &&
                    assignment.coordinationKind === 'bulletin' &&
                    assignment.state === 'active' &&
                    !this.collaborators.leaseExpired(assignment),
                )
              : pendingBulletinBatch(metadata))
          : pact &&
            ['proposed', 'countered'].includes(pact.state) &&
            pact.round === invitation.pactRound &&
            (pact.round === 1 ? pact.targetRunId : pact.proposerRunId) === metadata.runId;
      return Boolean(
        current &&
        this.currentCandidateAuthority(scope, session, this.clock.now().getTime(), {
          requireNotDraining: true,
          role: 'planner',
          kind: 'coordination',
          workspaceId: pin,
        })?.credential.id === credential.id,
      );
    }
    const assignmentKind = invitation.kind;
    const nowMs = this.clock.now().getTime();
    const requiredChecks = this.requiredChecksForStage(
      metadata,
      invitation.kind,
      invitation.taskId,
    );
    const isWorkPolicyGated =
      invitation.kind === 'work' &&
      !invitation.waitingCandidateId &&
      Boolean(
        metadata.effectiveVerificationPolicy &&
        (requiredChecks.length > 0 ||
          hasUnverifiablePathChecks(metadata.effectiveVerificationPolicy, 'work')),
      );
    if (
      isWorkPolicyGated &&
      !session.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)
    ) {
      return false;
    }
    const checkReadiness = () => {
      if (options?.skipReadinessCheck) return true;
      if (!isVerificationReadinessRequired(metadata.effectiveVerificationPolicy, requiredChecks)) {
        return true;
      }
      const authority = this.currentCandidateAuthority(scope, session, nowMs, {
        requireNotDraining: true,
        role: assignmentRoles[invitation.kind],
        kind: invitation.kind,
        workspaceId: pin,
      });
      if (!authority || authority.credential.id !== credential.id) return false;
      return this.evaluateSessionReadiness(
        scope.scopeId,
        metadata,
        assignmentKind,
        requiredChecks,
        session,
        authority.grant.capabilities,
        authority.credential.capabilities,
        nowMs,
        true,
      ).eligible;
    };
    if (invitation.kind === 'planning')
      return (
        credential.permissions.includes('plan') &&
        subset(this.planningCapabilitiesOf(metadata), session.capabilities) &&
        checkReadiness()
      );
    if (invitation.kind === 'qa') {
      // Confirmation can advance the pin before reconciliation replaces old QA invitations.
      const runPin = this.store.getRunGitState(this.tenantId, metadata.runId);
      if (runPin && invitation.reviewedIntegrationSha !== runPin.integrationSha) return false;
      if (
        // A later fallback blocks new QA admission, while the current owner can
        // still replay its committed claim and receive an unacknowledged invitation.
        (blockingCrossCrewDependencies(this.store, metadata, scope).length > 0 &&
          !this.isOwnedActiveClaimedInvitation(metadata, session, invitation)) ||
        metadata.qaState !== 'in_qa' ||
        invitation.attempt !== metadata.qaAttempt ||
        invitation.reviewedIntegrationSha !== metadata.reviewedIntegrationSha ||
        (invitation.reviewedIntegrationTreeSha !== undefined &&
          invitation.reviewedIntegrationTreeSha !== metadata.reviewedIntegrationTreeSha) ||
        !this.collaborators.independentQa(scope, metadata, credential.userId) ||
        !subset(this.qaCapabilitiesOf(metadata), session.capabilities)
      ) {
        return false;
      }
      if (
        invitation.requiredChecksDigest !== undefined &&
        invitation.stageCheckOutcomeSummary !== undefined
      ) {
        const policyDigest = metadata.effectiveVerificationPolicy?.policyDigest;
        if (!policyDigest || !metadata.reviewedIntegrationTreeSha) return false;
        const matched = (metadata.coordination?.verificationJobs ?? []).filter(
          (job) =>
            job.stage === 'qa' &&
            job.state !== 'superseded' &&
            job.scopeId === scope.scopeId &&
            job.runId === metadata.runId &&
            job.policyDigest === policyDigest &&
            job.requiredChecksDigest === invitation.requiredChecksDigest &&
            job.target.kind === 'integrated_qa' &&
            job.target.qaAttempt === invitation.attempt &&
            job.target.integratedCommitSha === invitation.reviewedIntegrationSha &&
            job.target.integratedTreeSha === metadata.reviewedIntegrationTreeSha,
        );
        if (matched.length === 0) return false;
        if (invitation.stageCheckOutcomeSummary === 'assertion_failed') {
          return matched.some((job) => job.state === 'assertion_failed');
        }
        if (!matched.every((job) => job.state === 'passed')) return false;
        if (
          invitation.verificationJobIds &&
          invitation.verificationJobIds.some(
            (jobId) => !matched.some((job) => job.jobId === jobId && job.state === 'passed'),
          )
        ) {
          return false;
        }
        const entries: Coordination.VerificationRequiredCheck[] = [...matched]
          .sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0))
          .map((job) => ({
            checkId: job.checkId,
            stage: 'qa',
            profileVersion: job.profileVersion,
            profileDigest: job.profileDigest,
          }));
        return sha256(canonicalCrewPayload(entries)) === invitation.requiredChecksDigest;
      }
      if (checkReadiness()) return true;
      if (
        metadata.effectiveVerificationPolicy &&
        isVerificationReadinessRequired(metadata.effectiveVerificationPolicy, requiredChecks)
      ) {
        return this.canSatisfyQaSplitEligibility(
          scope,
          metadata,
          requiredChecks,
          session,
          credential,
          pin,
          nowMs,
        );
      }
      return false;
    }
    const task = invitation.taskId && this.store.getTask(this.tenantId, invitation.taskId);
    if (!task || task.crewRunId !== metadata.runId || task.attempt !== invitation.attempt)
      return false;
    const label = metadata.taskLabels[task.id];
    if (!label) return false;
    const caps = invitation.kind === 'review' ? label.reviewCapabilities : label.capabilities;
    if (!subset(caps, session.capabilities)) return false;
    if (invitation.kind === 'work' && invitation.waitingCandidateId) {
      if (!session.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
        return false;
      }
      const authority = this.currentCandidateAuthority(scope, session, nowMs, {
        requireNotDraining: true,
        role: 'worker',
        kind: 'work',
        workspaceId: pin,
      });
      if (!authority || authority.credential.id !== credential.id) return false;
      const wc = metadata.coordination?.waitingCandidates?.find(
        (entry) => entry.waitingCandidateId === invitation.waitingCandidateId,
      );
      if (
        !wc ||
        (wc.resumeState !== 'checks_passed' && wc.resumeState !== 'checks_failed') ||
        wc.taskId !== task.id ||
        wc.workAttempt !== task.attempt ||
        invitation.originalAssignmentId !== wc.originalAssignmentId ||
        invitation.originalProducerUserId !== credential.userId ||
        wc.originalProducerUserId !== credential.userId
      ) {
        return false;
      }
      const orig = metadata.coordination?.assignments.find(
        (entry) => entry.assignmentId === wc.originalAssignmentId,
      );
      if (
        !orig ||
        orig.kind !== 'work' ||
        orig.userId !== credential.userId ||
        orig.poolId !== session.poolId ||
        orig.hostId !== session.hostId ||
        orig.agentId !== session.agentId ||
        orig.memberId !== wc.originalProducerMemberId
      ) {
        return false;
      }
      if (
        invitation.state === 'active' &&
        (orig.state !== 'waiting_verification' || task.state !== 'blocked')
      ) {
        return false;
      }
      if (invitation.state === 'claimed' && (orig.state !== 'active' || task.state !== 'claimed')) {
        return false;
      }
      if (wc.resumeState === 'checks_passed') {
        const baseCtx = this.collaborators.waitingCandidateBaseContext(scope, metadata, wc);
        const baseAuth = evaluateWaitingCandidateBaseAuthoritySync(baseCtx.params);
        if (
          baseAuth === 'unauthorized' ||
          (baseAuth === 'needs_ancestry_check' &&
            !options?.verifiedWaitingCandidateIds?.has(wc.waitingCandidateId))
        ) {
          return false;
        }
        try {
          validateWaitingCandidateAcceptedProofs({
            config: this.config,
            scope,
            metadata,
            wc,
            snapshotRequiredChecks: wc.requiredChecks,
            nowMs,
          });
        } catch {
          return false;
        }
      }
      return true;
    }
    if (invitation.kind === 'work' && activeWaitingCandidateForTask(metadata, task)) {
      return false;
    }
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
      const outcome = this.collaborators.outcomeFor(metadata, task);
      const producer = metadata.coordination!.assignments.find(
        (a) => a.assignmentId === outcome?.assignmentId,
      );
      if (
        !outcome?.sourceDigest ||
        !producer ||
        (this.requiresDistinctReviewUser(scope) && producer.userId === credential.userId) ||
        outcome.sourceDigest !== invitation.sourceDigest ||
        outcome.checksDigest !== invitation.checksDigest
      )
        return false;
      if (
        invitation.requiredChecksDigest !== undefined &&
        invitation.stageCheckOutcomeSummary !== undefined
      ) {
        const policyDigest = metadata.effectiveVerificationPolicy?.policyDigest;
        if (!policyDigest) return false;
        const reviewRecheck = activeRecheckForTask(metadata, task);
        const expectedReviewWorkAttempt =
          reviewRecheck?.state === 'review_ready' ? reviewRecheck.sourceAttempt : task.attempt;
        const matched = (metadata.coordination?.verificationJobs ?? []).filter(
          (job) =>
            job.stage === 'review' &&
            job.state !== 'superseded' &&
            job.scopeId === scope.scopeId &&
            job.runId === metadata.runId &&
            job.policyDigest === policyDigest &&
            job.requiredChecksDigest === invitation.requiredChecksDigest &&
            job.target.kind === 'candidate' &&
            job.target.taskId === task.id &&
            job.target.workAttempt === expectedReviewWorkAttempt &&
            job.target.sourceDigest === invitation.sourceDigest &&
            job.target.baseSha === invitation.baseSha &&
            job.target.commitSha === invitation.commitSha &&
            job.target.treeSha === invitation.treeSha &&
            job.target.originalProducerMemberId === invitation.originalProducerMemberId &&
            job.target.originalProducerUserId === invitation.originalProducerUserId,
        );
        if (matched.length === 0) return false;
        if (invitation.stageCheckOutcomeSummary === 'assertion_failed') {
          return matched.some((job) => job.state === 'assertion_failed');
        }
        if (!matched.every((job) => job.state === 'passed')) return false;
        if (
          invitation.verificationJobIds &&
          invitation.verificationJobIds.some(
            (jobId) => !matched.some((job) => job.jobId === jobId && job.state === 'passed'),
          )
        ) {
          return false;
        }
        const entries: Coordination.VerificationRequiredCheck[] = [...matched]
          .sort((a, b) => (a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0))
          .map((job) => ({
            checkId: job.checkId,
            stage: 'review',
            profileVersion: job.profileVersion,
            profileDigest: job.profileDigest,
          }));
        const recomputed = sha256(canonicalCrewPayload(entries));
        return recomputed === invitation.requiredChecksDigest;
      }
    }
    if (checkReadiness()) return true;
    if (
      invitation.kind === 'work' &&
      !invitation.waitingCandidateId &&
      metadata.effectiveVerificationPolicy &&
      isVerificationReadinessRequired(metadata.effectiveVerificationPolicy, requiredChecks)
    ) {
      return this.canSatisfyWorkSplitEligibility(
        scope,
        metadata,
        requiredChecks,
        session,
        credential,
        pin,
        nowMs,
      );
    }
    if (
      invitation.kind === 'review' &&
      metadata.effectiveVerificationPolicy &&
      isVerificationReadinessRequired(metadata.effectiveVerificationPolicy, requiredChecks)
    ) {
      return this.canSatisfyReviewSplitEligibility(
        scope,
        metadata,
        requiredChecks,
        session,
        credential,
        pin,
        nowMs,
      );
    }
    return false;
  }

  canSatisfyReviewSplitEligibility(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    requiredChecks: readonly string[],
    reviewerSession: SharedSessionRecord,
    reviewerCredential: SharedCredential,
    workspacePin: string | undefined,
    nowMs: number,
  ): boolean {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return false;
    if (!reviewerSession.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
      return false;
    }
    const reviewerAuth = this.currentCandidateAuthority(scope, reviewerSession, nowMs, {
      requireNotDraining: true,
      role: 'reviewer',
      kind: 'review',
      workspaceId: workspacePin,
    });
    if (!reviewerAuth || reviewerAuth.credential.id !== reviewerCredential.id) return false;
    const allSessions = this.store.listSharedSessions(this.tenantId, scope.scopeId);
    for (const checkId of requiredChecks) {
      const pin = policy.checks[checkId];
      if (!pin) return false;
      const localCheck = this.evaluateSessionReadiness(
        scope.scopeId,
        metadata,
        'review',
        [checkId],
        reviewerSession,
        reviewerAuth.grant.capabilities,
        reviewerAuth.credential.capabilities,
        nowMs,
        true,
      );
      if (localCheck.eligible) continue;
      const manifest = this.config.approvedProfileManifests?.find(
        (entry) =>
          entry.checkId === checkId &&
          entry.profileVersion === pin.profileVersion &&
          entry.profileDigest === pin.profileDigest &&
          (pin.inputsDigest === undefined || entry.inputsDigest === pin.inputsDigest),
      );
      if (!manifest) return false;
      const requiredCapabilities = [
        ...new Set([...(pin.requiredCapabilities ?? []), ...manifest.requiredCapabilities]),
      ].sort();
      const b4Policy: EffectiveVerificationPolicy = {
        ...policy,
        checks: {
          ...policy.checks,
          [checkId]: {
            ...pin,
            inputsDigest: manifest.inputsDigest,
            requiredCapabilities,
          },
        },
      };
      const hasAlternate = allSessions.some((alt) => {
        if (
          alt.sessionId === reviewerSession.sessionId ||
          alt.status !== 'active' ||
          alt.activity === 'draining' ||
          Date.parse(alt.expiresAt) <= nowMs ||
          !alt.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)
        ) {
          return false;
        }
        const altAuth = this.currentCandidateAuthority(scope, alt, nowMs, {
          requireNotDraining: true,
        });
        if (!altAuth) return false;
        if (
          !verificationGrantAllows(
            altAuth.credential.verificationGrant,
            'review',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.credential.verificationGrant?.allowBundleRead !== true ||
          !verificationGrantAllows(
            altAuth.grant.verificationGrant,
            'review',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.grant.verificationGrant?.allowBundleRead !== true
        ) {
          return false;
        }
        const hasKey = this.config.verifierKeys?.some(
          (entry) =>
            entry.tenantId === this.tenantId &&
            entry.scopeId === scope.scopeId &&
            entry.poolId === alt.poolId &&
            entry.hostId === alt.hostId &&
            entry.revokedAt === null &&
            Date.parse(entry.expiresAt) > nowMs &&
            entry.allowedProfileDigests.includes(pin.profileDigest) &&
            entry.allowedSandboxBoundaryIds.includes(manifest.isolation.sandboxBoundary),
        );
        if (!hasKey) return false;
        return evaluateVerificationReadinessEligibility({
          scopeId: scope.scopeId,
          stage: 'review',
          policy: b4Policy,
          requiredChecks: [checkId],
          session: alt,
          grantCapabilities: altAuth.grant.capabilities,
          credentialCapabilities: altAuth.credential.capabilities,
          nowMs,
          requireNotDraining: true,
          requireAuthorityLists: true,
        }).eligible;
      });
      if (!hasAlternate) return false;
    }
    return true;
  }

  canSatisfyQaSplitEligibility(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    requiredChecks: readonly string[],
    qaSession: SharedSessionRecord,
    qaCredential: SharedCredential,
    workspacePin: string | undefined,
    nowMs: number,
  ): boolean {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return false;
    if (!qaSession.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
      return false;
    }
    const qaAuth = this.currentCandidateAuthority(scope, qaSession, nowMs, {
      requireNotDraining: true,
      role: 'qa',
      kind: 'qa',
      workspaceId: workspacePin,
    });
    if (!qaAuth || qaAuth.credential.id !== qaCredential.id) return false;
    const allSessions = this.store.listSharedSessions(this.tenantId, scope.scopeId);
    for (const checkId of requiredChecks) {
      const pin = policy.checks[checkId];
      if (!pin) return false;
      const localCheck = this.evaluateSessionReadiness(
        scope.scopeId,
        metadata,
        'qa',
        [checkId],
        qaSession,
        qaAuth.grant.capabilities,
        qaAuth.credential.capabilities,
        nowMs,
        true,
      );
      if (localCheck.eligible) continue;
      const manifest = this.config.approvedProfileManifests?.find(
        (entry) =>
          entry.checkId === checkId &&
          entry.profileVersion === pin.profileVersion &&
          entry.profileDigest === pin.profileDigest &&
          (pin.inputsDigest === undefined || entry.inputsDigest === pin.inputsDigest),
      );
      if (!manifest) return false;
      const requiredCapabilities = [
        ...new Set([...(pin.requiredCapabilities ?? []), ...manifest.requiredCapabilities]),
      ].sort();
      const b4Policy: EffectiveVerificationPolicy = {
        ...policy,
        checks: {
          ...policy.checks,
          [checkId]: {
            ...pin,
            inputsDigest: manifest.inputsDigest,
            requiredCapabilities,
          },
        },
      };
      const hasAlternate = allSessions.some((alt) => {
        if (
          alt.sessionId === qaSession.sessionId ||
          alt.status !== 'active' ||
          alt.activity === 'draining' ||
          Date.parse(alt.expiresAt) <= nowMs ||
          !alt.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)
        ) {
          return false;
        }
        const altAuth = this.currentCandidateAuthority(scope, alt, nowMs, {
          requireNotDraining: true,
        });
        if (!altAuth) return false;
        if (
          !verificationGrantAllows(
            altAuth.credential.verificationGrant,
            'qa',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.credential.verificationGrant?.allowBundleRead !== true ||
          !verificationGrantAllows(
            altAuth.grant.verificationGrant,
            'qa',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.grant.verificationGrant?.allowBundleRead !== true
        ) {
          return false;
        }
        const hasKey = this.config.verifierKeys?.some(
          (entry) =>
            entry.tenantId === this.tenantId &&
            entry.scopeId === scope.scopeId &&
            entry.poolId === alt.poolId &&
            entry.hostId === alt.hostId &&
            entry.revokedAt === null &&
            Date.parse(entry.expiresAt) > nowMs &&
            entry.allowedProfileDigests.includes(pin.profileDigest) &&
            entry.allowedSandboxBoundaryIds.includes(manifest.isolation.sandboxBoundary),
        );
        if (!hasKey) return false;
        return evaluateVerificationReadinessEligibility({
          scopeId: scope.scopeId,
          stage: 'qa',
          policy: b4Policy,
          requiredChecks: [checkId],
          session: alt,
          grantCapabilities: altAuth.grant.capabilities,
          credentialCapabilities: altAuth.credential.capabilities,
          nowMs,
          requireNotDraining: true,
          requireAuthorityLists: true,
        }).eligible;
      });
      if (!hasAlternate) return false;
    }
    return true;
  }

  canSatisfyWorkSplitEligibility(
    scope: SharedScopeRecord,
    metadata: Coordination.SharedRunRecord,
    requiredChecks: readonly string[],
    producerSession: SharedSessionRecord,
    producerCredential: SharedCredential,
    workspacePin: string | undefined,
    nowMs: number,
  ): boolean {
    const policy = metadata.effectiveVerificationPolicy;
    if (!policy) return false;
    if (!producerSession.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)) {
      return false;
    }
    const producerAuth = this.currentCandidateAuthority(scope, producerSession, nowMs, {
      requireNotDraining: true,
      role: 'worker',
      kind: 'work',
      workspaceId: workspacePin,
    });
    if (!producerAuth || producerAuth.credential.id !== producerCredential.id) return false;
    if (
      producerAuth.credential.verificationGrant?.enabled !== true ||
      producerAuth.credential.verificationGrant.allowBundleUpload !== true ||
      !producerAuth.credential.verificationGrant.stages.includes('work') ||
      producerAuth.grant.verificationGrant?.enabled !== true ||
      producerAuth.grant.verificationGrant.allowBundleUpload !== true ||
      !producerAuth.grant.verificationGrant.stages.includes('work')
    ) {
      return false;
    }
    const allSessions = this.store.listSharedSessions(this.tenantId, scope.scopeId);
    for (const checkId of requiredChecks) {
      const pin = policy.checks[checkId];
      if (!pin) return false;
      if (
        !verificationGrantAllows(
          producerAuth.credential.verificationGrant,
          'work',
          checkId,
          pin.profileDigest,
        ) ||
        !verificationGrantAllows(
          producerAuth.grant.verificationGrant,
          'work',
          checkId,
          pin.profileDigest,
        )
      ) {
        return false;
      }
      const localCheck = this.evaluateSessionReadiness(
        scope.scopeId,
        metadata,
        'work',
        [checkId],
        producerSession,
        producerAuth.grant.capabilities,
        producerAuth.credential.capabilities,
        nowMs,
        true,
      );
      if (localCheck.eligible) continue;
      const manifest = this.config.approvedProfileManifests?.find(
        (entry) =>
          entry.checkId === checkId &&
          entry.profileVersion === pin.profileVersion &&
          entry.profileDigest === pin.profileDigest &&
          (pin.inputsDigest === undefined || entry.inputsDigest === pin.inputsDigest),
      );
      if (!manifest) return false;
      const requiredCapabilities = [
        ...new Set([...(pin.requiredCapabilities ?? []), ...manifest.requiredCapabilities]),
      ].sort();
      const b4Policy: EffectiveVerificationPolicy = {
        ...policy,
        checks: {
          ...policy.checks,
          [checkId]: {
            ...pin,
            inputsDigest: manifest.inputsDigest,
            requiredCapabilities,
          },
        },
      };
      const hasAlternate = allSessions.some((alt) => {
        if (
          alt.sessionId === producerSession.sessionId ||
          alt.status !== 'active' ||
          alt.activity === 'draining' ||
          Date.parse(alt.expiresAt) <= nowMs ||
          !alt.protocolCapabilities?.includes(VERIFICATION_JOBS_PROTOCOL_V1)
        ) {
          return false;
        }
        const altAuth = this.currentCandidateAuthority(scope, alt, nowMs, {
          requireNotDraining: true,
        });
        if (!altAuth) return false;
        if (
          !verificationGrantAllows(
            altAuth.credential.verificationGrant,
            'work',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.credential.verificationGrant?.allowBundleRead !== true ||
          !verificationGrantAllows(
            altAuth.grant.verificationGrant,
            'work',
            checkId,
            pin.profileDigest,
          ) ||
          altAuth.grant.verificationGrant?.allowBundleRead !== true
        ) {
          return false;
        }
        const hasKey = this.config.verifierKeys?.some(
          (entry) =>
            entry.tenantId === this.tenantId &&
            entry.scopeId === scope.scopeId &&
            entry.poolId === alt.poolId &&
            entry.hostId === alt.hostId &&
            entry.revokedAt === null &&
            Date.parse(entry.expiresAt) > nowMs &&
            entry.allowedProfileDigests.includes(pin.profileDigest) &&
            entry.allowedSandboxBoundaryIds.includes(manifest.isolation.sandboxBoundary),
        );
        if (!hasKey) return false;
        return evaluateVerificationReadinessEligibility({
          scopeId: scope.scopeId,
          stage: 'work',
          policy: b4Policy,
          requiredChecks: [checkId],
          session: alt,
          grantCapabilities: altAuth.grant.capabilities,
          credentialCapabilities: altAuth.credential.capabilities,
          nowMs,
          requireNotDraining: true,
          requireAuthorityLists: true,
        }).eligible;
      });
      if (!hasAlternate) return false;
    }
    return true;
  }
}
