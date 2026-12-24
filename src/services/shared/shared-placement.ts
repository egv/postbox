import { delimiter, isAbsolute } from 'node:path';
import { PostboxError } from '../../domain/errors';
import {
  MAX_CAPABILITY_TAGS,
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
import type { SharedScopeRecord } from '../../domain/shared';
import { canonicalCrewPayload } from '../../store/store';
import type { PlacementRulesResolver, SharedRunWithPlacement } from './shared-context';
import { pinnedStageChecks } from './shared-verification-proofs';

/** A confined, validated repository config reader, constructed only on first mapped use. */
export interface SharedPlacementRepositoryReader {
  read(repositoryPath: string): { placement?: PlacementConfig };
}

export interface SharedPlacementCollaborators {
  repositoryPaths(): ReadonlyMap<string, string>;
  repositoryConfigReader(): SharedPlacementRepositoryReader;
  placementRulesResolver?: PlacementRulesResolver;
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
/** Owns placement configuration and additive admission, task and QA requirements. */
export class SharedPlacement {
  private readonly scopePlacementRules = new Map<string, readonly PlacementRule[]>();
  private crewFileReader: SharedPlacementRepositoryReader | undefined;

  constructor(private readonly collaborators: SharedPlacementCollaborators) {}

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
}
