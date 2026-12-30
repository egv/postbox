import type { GitHubIssue } from '../../adapters/github';
import type { Clock } from '../../domain/clock';
import type {
  ArbiterDirective,
  BlackboardRunEntry,
  CrossCrewArbiter,
  CrossCrewArbiterMode,
  CrossCrewDeclarations,
  CrossCrewDependencyTerms,
} from '../../domain/cross-crew';
import { wouldCreateCrossCrewCycle } from '../../domain/cross-crew';
import { PostboxError } from '../../domain/errors';
import { newId } from '../../domain/ids';
import { classifyAttention, validateIssueSections } from '../../domain/preflight';
import type * as Coordination from '../../domain/shared';
import type {
  SharedBlackboardInput,
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedPrincipal,
  SharedScopeRecord,
  SharedSessionRecord,
  SharedStatusInput,
} from '../../domain/shared';
import { amendTaskGraph, sharedInitialPlan } from '../../domain/taskgraph';
import { normalizeTerritory } from '../../domain/territory';
import type { Task } from '../../domain/types';
import { isVerificationReadinessRequired } from '../../domain/verification-eligibility';
import type { TaskDecisionRecord } from '../../domain/wave1-types';
import {
  canonicalCrewPayload,
  validateCrossCrewDependency,
  validateCrossCrewPact,
  type Store,
} from '../../store/store';
import type { ActorService } from '../actors';
import {
  buildBlackboardSnapshot,
  HybridPeerArbiter,
  type BlackboardRunSource,
} from '../cross-crew';
import type { CrossCrewMilestone } from '../cross-crew-bulletins';
import { escapeMarkdown } from '../shared-github';
import { AutomaticAdmissionConflict, AutomaticParentIneligible } from '../shared-reconcile';
import type {
  CrossCrewScopeSettings,
  ResolvedCrossCrewCoordination,
  SharedAssignmentContext,
  SharedIssueGate,
  SharedPlanArbitration,
  SharedPlanningChange,
  SharedRunContext,
  SharedRunWithPlacement,
} from './shared-context';
import type { SharedPlacement } from './shared-placement';
import { sha256 } from './shared-verification-proofs';

export interface SharedPlanningStatus {
  runId: string;
  ownerNeeded?: boolean;
}

// Match Store.transaction's synchronous result constraint for status views.
type SynchronousResult<T> = T & (T extends PromiseLike<unknown> ? never : unknown);

/** Control delivery remains owned by the bus and invitation services. */
export interface SharedPlanningControlCollaborators {
  changeNotice(
    credential: SharedCredential,
    context: SharedRunContext,
    requestId: string,
    summary: string,
    operation: SharedOperation,
  ): string;
  retireInvitation(invitation: Coordination.SharedInvitationRecord, reason: string): void;
  notify(scopeId: string): void;
}

/** Lazy callbacks keep authority and sibling-service ownership outside planning. */
export interface SharedPlanningCollaborators<
  StatusResult extends SharedPlanningStatus = SharedPlanningStatus,
> extends Pick<
  SharedPlacement,
  | 'planningPlacement'
  | 'placementRules'
  | 'placedTask'
  | 'unionQaCapabilities'
  | 'unionQaChecks'
  | 'currentCandidateAuthority'
  | 'evaluateSessionReadiness'
> {
  /** Required for amendments and resumption; admission-only consumers need no control delivery. */
  control?(): SharedPlanningControlCollaborators;
  asyncCredential(bearer: string | undefined, principal: SharedPrincipal): SharedCredential;
  scope(credential: SharedCredential, scopeId: string): SharedScopeRecord & SharedIssueGate;
  github(): NonNullable<SharedConfiguration['github']>;
  authorized<T>(
    credential: SharedCredential,
    scopeId: string,
    operation: SharedOperation,
    action: () => T,
  ): T;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  currentSession(
    credential: SharedCredential,
    scopeId: string,
    sessionId: string,
    generation: number,
  ): SharedSessionRecord;
  currentAssignment(
    credential: SharedCredential,
    input: Coordination.SharedPlanInput,
    kind: 'planning',
  ): SharedAssignmentContext;
  designAuthorization(
    scope: SharedScopeRecord,
    runId: string,
    selector: string,
  ): Coordination.SharedDesignAuthorization;
  held(assignment: Coordination.SharedAssignmentRecord): boolean;
  dashboard(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): string;
  openQuestion(
    context: SharedRunContext,
    input: Pick<
      Coordination.SharedQuestionAskInput,
      'taskId' | 'question' | 'numberedQuestions' | 'reasonCategory' | 'impactedBoundary'
    >,
    relinquishedAssignmentId?: string,
  ): void;
  questionBlocks(metadata: Coordination.SharedRunRecord, taskId?: string): boolean;
  projectQuestion(
    runId: string,
    integrationId: string,
    correlationId: string,
    authorize: () => void,
  ): Promise<void>;
  publishInvitation(
    credential: SharedCredential,
    context: SharedRunContext,
    kind: Coordination.SharedAssignmentKind,
    correlationId: string,
    operation: SharedOperation,
    task?: Task,
  ): void;
  status(
    credential: SharedCredential,
    input: SharedStatusInput,
    admission?: boolean,
  ): SynchronousResult<StatusResult>;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  proposePacts?(
    credential: SharedCredential,
    context: SharedRunContext,
    directive: ArbiterDirective,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  publishMilestone?(input: CrossCrewMilestone): void;
}

const subset = <T>(values: T[], ceiling: T[]) => values.every((value) => ceiling.includes(value));
const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

export const isCrossCrewDecision = (decision: TaskDecisionRecord) =>
  decision.decisionClass === 'B' &&
  (decision.decidedBy === 'cross-crew:hybrid' || decision.decidedBy === 'cross-crew:team_lead');

/** Preserve omitted declarations in legacy records without exposing internal metadata. */
export function declarationView(declarations: CrossCrewDeclarations) {
  return {
    ...(declarations.territory !== undefined ? { territory: declarations.territory } : {}),
    ...(declarations.contracts !== undefined ? { contracts: declarations.contracts } : {}),
    ...(declarations.peerRelations !== undefined
      ? { peerRelations: declarations.peerRelations }
      : {}),
  };
}

/** Owns admission, planning, amendments, resumption, and validated cross-crew coordination. */
export class SharedPlanning<StatusResult extends SharedPlanningStatus = SharedPlanningStatus> {
  private readonly crossCrewArbiters = new Map<CrossCrewArbiterMode, CrossCrewArbiter>();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<
      SharedConfiguration,
      'leasePolicy' | 'deterministicPeerSequencing'
    >,
    private readonly tenantId: string,
    private readonly actors: Pick<ActorService, 'register'>,
    private readonly collaborators: SharedPlanningCollaborators<StatusResult>,
    crossCrewArbiters: readonly CrossCrewArbiter[] = [],
  ) {
    const deterministicOverlapSequencing = Boolean(config.deterministicPeerSequencing);
    for (const arbiter of [
      new HybridPeerArbiter({ deterministicOverlapSequencing, bilateralNegotiation: true }),
      ...crossCrewArbiters,
    ])
      this.crossCrewArbiters.set(arbiter.mode, arbiter);
  }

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

  admissionAuthority(bearer: string | undefined, scopeId: string, principal: SharedPrincipal) {
    const credential = this.collaborators.asyncCredential(bearer, principal);
    reject(credential.permissions.some((p) => p === 'operator' || p === 'watch'));
    return { credential, scope: this.collaborators.scope(credential, scopeId) };
  }
  async admit(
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
    await this.collaborators.github().verifyRepository(initial.scope);
    automatic?.fence();
    const parent = await this.collaborators
      .github()
      .getIssue(initial.scope, input.parentIssueNumber);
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
      return this.collaborators.replay(credential, 'admit', input, () => {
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
          return this.collaborators.status(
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
        const { issueLabels, planningCapabilities, planningChecks, effectiveVerificationPolicy } =
          this.collaborators.planningPlacement(scope, parent);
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
        const coordinator = this.collaborators.authorized(credential, scope.scopeId, 'admit', () =>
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
          ...(planningChecks.length ? { planningChecks } : {}),
          reconciliation: {
            parentHash: sha256(canonicalCrewPayload({ title: parent.title, body: parent.body })),
            parentState: parent.state,
            decisions: {},
          },
          planningAttempt: 0,
          planningState: 'queued',
          stage: 'clarifying',
          qaStage: scope.qaStage,
          baseBranch: scope.baseBranch,
          ...(scope.evidenceOnlyPolicy
            ? { evidenceOnlyPolicy: structuredClone(scope.evidenceOnlyPolicy) }
            : {}),
          ...(effectiveVerificationPolicy
            ? {
                effectiveVerificationPolicy,
                requiredChecks: [...scope.requiredChecks],
              }
            : {}),
          ...(effectiveVerificationPolicy?.stageChecks.qa.length
            ? { qaChecks: [...effectiveVerificationPolicy.stageChecks.qa] }
            : {}),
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
        dashboard.body = this.collaborators.dashboard(metadata, scope);
        dashboard.payloadHash = sha256(
          canonicalCrewPayload({ body: dashboard.marker + '\n' + dashboard.body }),
        );
        this.store.putSharedRun(metadata);
        const context = this.collaborators.boundRun(credential, runId);
        const findings = scope.strictIssueSections
          ? validateIssueSections(parent.body, true).filter(
              (check) => check.severity === 'blocking' && classifyAttention(check.code).ownerNeeded,
            )
          : [];
        if (findings.length)
          this.collaborators.openQuestion(context, {
            question: 'What product behavior and acceptance criteria should this issue specify?',
            numberedQuestions: findings.map(
              ({ section }) => `What should the ${section} section specify?`,
            ),
            reasonCategory: 'user_behavior_scope',
            impactedBoundary: 'Product scope and acceptance criteria',
          });
        else
          this.collaborators.publishInvitation(
            credential,
            context,
            'planning',
            input.correlationId,
            'admit',
          );
        this.store.putSharedRun(context.metadata);
        return this.collaborators.status(
          credential,
          { contractVersion: '1.0', correlationId: input.correlationId, runId },
          true,
        );
      });
    });
    if (!automatic && result.ownerNeeded === true) {
      await this.collaborators.projectQuestion(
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
  planAuthority(
    bearer: string | undefined,
    input: Coordination.SharedPlanInput,
    principal: SharedPrincipal,
  ) {
    const credential = this.collaborators.asyncCredential(bearer, principal);
    reject(credential.permissions.includes('plan'));
    const context = this.collaborators.currentAssignment(credential, input, 'planning');
    const design = this.collaborators.designAuthorization(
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
  validateEvidenceOnlyDeclaration(
    policy: Coordination.SharedEvidenceOnlyPolicy | undefined,
    task: Pick<Coordination.SharedPlanTask, 'deliveryMode' | 'evidenceOnlyDeclaration'>,
  ) {
    if (task.deliveryMode === undefined || task.deliveryMode === 'source') {
      if (task.evidenceOnlyDeclaration !== undefined)
        throw new PostboxError(
          'BAD_REQUEST',
          'evidence-only declaration is forbidden for source delivery',
        );
      return;
    }
    reject(
      policy?.enabled === true,
      'evidence-only delivery is not enabled by pinned scope policy',
    );
    const declaration = task.evidenceOnlyDeclaration;
    reject(declaration !== undefined, 'evidence-only declaration is required');
    reject(
      policy!.allowedCategories.includes(declaration!.category),
      'evidence-only category is not allowed by pinned scope policy',
    );
    reject(
      declaration!.policyVersion === policy!.policyVersion &&
        declaration!.policyDigest === policy!.policyDigest,
      'evidence-only policy pin does not match run policy',
    );
    reject(
      subset(policy!.requiredChecks, declaration!.requiredChecks),
      'evidence-only declaration cannot omit policy-required checks',
    );
  }
  validateSharedPlan(tasks: Coordination.SharedPlanTask[]) {
    try {
      return sharedInitialPlan(tasks);
    } catch (error) {
      if (error instanceof PostboxError && error.code === 'INVALID_PLAN')
        throw new PostboxError('BAD_REQUEST', 'invalid shared initial task graph');
      throw error;
    }
  }
  /** Called only within the final authorized plan/amendment transaction, before its first write. */
  arbitratePlan(
    context: SharedRunContext,
    plan: Coordination.SharedPlannerProposal,
    ids: ReadonlyMap<string, string>,
    now: string,
    preparedRecoveryPeers: ReadonlySet<string> = new Set(),
  ): SharedPlanArbitration {
    const { scope, run } = context;
    const { arbiter, coordinationMode, pactTimeoutSeconds } =
      this.resolveCrossCrewCoordination(scope);
    const existingPactsForLookup = this.store.listCrossCrewPacts(this.tenantId, scope.scopeId);
    const referencedRunIds = new Set<string>([run.id]);
    for (const relation of [
      ...(plan.peerRelations ?? []),
      ...plan.tasks.flatMap((task) => task.peerRelations ?? []),
    ]) {
      referencedRunIds.add(relation.targetRunId);
    }
    for (const pact of existingPactsForLookup) {
      if (pact.proposerRunId === run.id || pact.targetRunId === run.id) {
        referencedRunIds.add(pact.proposerRunId);
        referencedRunIds.add(pact.targetRunId);
      }
    }
    const sources = this.crossCrewRunSources(scope.scopeId, true, referencedRunIds).filter(
      (source) => !preparedRecoveryPeers.has(source.runId),
    );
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
    if (directive.kind === 'negotiate_pact') {
      // The lifecycle validates the complete directive against the durable task
      // declarations after this transaction has inserted the planned graph.
      return {
        pacts: directive.pacts,
        dependencies: directive.dependencies,
        coordinationMode,
        negotiation: directive,
      };
    }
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
            (assignment) => assignment.taskId === id && this.collaborators.held(assignment),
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
  persistPlanCoordination(
    runId: string,
    arbitration: SharedPlanArbitration,
    now: string,
    execution?: {
      credential: SharedCredential;
      context: SharedRunContext;
      correlationId: string;
      operation: SharedOperation;
    },
  ) {
    if (arbitration.negotiation) {
      if (!execution || !this.collaborators.proposePacts)
        throw new PostboxError('UNSUPPORTED_CAPABILITY', 'Cross-crew lifecycle is unavailable');
      this.collaborators.proposePacts(
        execution.credential,
        execution.context,
        arbitration.negotiation,
        execution.correlationId,
        execution.operation,
      );
      return;
    }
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
  async plan(
    bearer: string | undefined,
    input: Coordination.SharedPlanInput,
    principal: SharedPrincipal,
  ) {
    const initial = this.store.transaction(() => this.planAuthority(bearer, input, principal));
    const tasks = this.validateSharedPlan(input.tasks);
    const previous = this.store.getSharedRequest(
      this.tenantId,
      initial.credential.id,
      'plan',
      input.requestId,
    );
    const existing = new Map<string, GitHubIssue>();
    if (!previous) {
      for (const task of tasks.filter((t) => t.existingIssueId)) {
        const issue = await this.collaborators
          .github()
          .findIssue(initial.scope, task.existingIssueId!);
        if (issue.pullRequest || issue.state !== 'open')
          throw new PostboxError('FORBIDDEN', 'existing task issue is not eligible');
        const parent = await this.collaborators.github().parent(initial.scope, issue.number);
        if (parent && parent.id !== initial.metadata.parentIssueId)
          throw new PostboxError('CONFLICT', 'existing issue has another parent');
        existing.set(task.key, issue);
      }
    }
    return this.store.transaction(() => {
      const context = this.planAuthority(bearer, input, principal);
      return this.collaborators.replay(
        context.credential,
        'plan',
        { ...input, scopeId: context.scope.scopeId },
        () => {
          if (this.collaborators.questionBlocks(context.metadata))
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
          const placement =
            context.metadata.effectiveVerificationPolicy?.rules ??
            this.collaborators.placementRules(context.scope);
          const placed = new Map(
            tasks.map((task) => [
              task.key,
              this.collaborators.placedTask(context.metadata, task, placement),
            ]),
          );
          const attached = new Set<string>();
          for (const task of tasks) {
            if (task.selectedMemberId) {
              const identity = context.metadata.memberIdentities.find(
                (m) => m.memberId === task.selectedMemberId && m.role === 'worker',
              );
              const session =
                identity && this.store.getSharedSession(this.tenantId, identity.sessionId);
              const nowMs = this.clock.now().getTime();
              const placedTask = placed.get(task.key)!;
              const readinessRequired = isVerificationReadinessRequired(
                context.metadata.effectiveVerificationPolicy,
                placedTask.workChecks,
              );
              const authority =
                session &&
                this.collaborators.currentCandidateAuthority(context.scope, session, nowMs, {
                  requireNotDraining: readinessRequired,
                  role: 'worker',
                  kind: 'work',
                });
              const readiness =
                session &&
                authority &&
                this.collaborators.evaluateSessionReadiness(
                  context.scope.scopeId,
                  context.metadata,
                  'work',
                  placedTask.workChecks,
                  session,
                  authority.grant.capabilities,
                  authority.credential.capabilities,
                  nowMs,
                  readinessRequired,
                );
              reject(
                session &&
                  authority &&
                  subset(placedTask.capabilities, session.capabilities) &&
                  readiness?.eligible,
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
          for (const task of tasks)
            this.validateEvidenceOnlyDeclaration(context.metadata.evidenceOnlyPolicy, task);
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
          if (context.metadata.effectiveVerificationPolicy) {
            context.metadata.requiredChecks ??= [...context.scope.requiredChecks];
          } else {
            context.metadata.requiredChecks = [...context.scope.requiredChecks];
          }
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
              ...(placed.get(task.key)!.workChecks.length
                ? { workChecks: placed.get(task.key)!.workChecks }
                : {}),
              ...(placed.get(task.key)!.reviewChecks.length
                ? { reviewChecks: placed.get(task.key)!.reviewChecks }
                : {}),
              integration: task.integration,
              ...(task.selectedMemberId ? { selectedMemberId: task.selectedMemberId } : {}),
              ...(task.territory !== undefined ? { territory: task.territory } : {}),
              ...(task.contracts !== undefined ? { contracts: task.contracts } : {}),
              ...(task.deliveryMode ? { deliveryMode: task.deliveryMode } : {}),
              ...(task.evidenceOnlyDeclaration
                ? { evidenceOnlyDeclaration: structuredClone(task.evidenceOnlyDeclaration) }
                : {}),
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
          const plannedPaths = [...placed.values()].flatMap(({ paths }) => paths);
          this.collaborators.unionQaCapabilities(
            context.metadata,
            context.metadata.effectiveVerificationPolicy?.rules ?? placement,
            plannedPaths,
          );
          this.collaborators.unionQaChecks(context.metadata, plannedPaths);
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
          context.assignment.noProgressDeadlineAt = new Date(
            Date.parse(now) + (this.config.leasePolicy?.noProgressMs ?? 900_000),
          ).toISOString();
          context.metadata.stage = 'in_dev';
          context.metadata.projectionState = 'pending';
          this.store.updateCrewRun({
            ...context.run,
            ...(input.territory !== undefined ? { territory: input.territory } : {}),
            state: 'executing',
            updatedAt: now,
          });
          this.persistPlanCoordination(input.runId, arbitration, now, {
            credential: context.credential,
            context,
            correlationId: input.correlationId,
            operation: 'plan',
          });
          this.collaborators.refreshReady(context.credential, context, input.correlationId, 'plan');
          const revision = this.store.getCrewRevision(this.tenantId, input.runId);
          for (const intent of intents) intent.desiredRevision = revision;
          const dashboard = projection.intents.find((i) => i.kind === 'dashboard')!;
          if (!['sending', 'uncertain', 'blocked'].includes(dashboard.state)) {
            dashboard.body = this.collaborators.dashboard(context.metadata, context.scope);
            dashboard.payloadHash = sha256(
              canonicalCrewPayload({ body: dashboard.marker + '\n' + dashboard.body }),
            );
            dashboard.desiredRevision = revision;
            dashboard.state = 'pending';
          }
          this.store.putSharedRun(context.metadata);
          this.collaborators.publishMilestone?.({
            scopeId: context.scope.scopeId,
            sourceRunId: input.runId,
            milestoneId: `planning:${context.assignment.assignmentId}:${context.assignment.planningAttempt}`,
            kind: 'peer_planned',
            summary: 'Peer plan accepted',
            paths: this.milestoneDeclarations(context).territory,
          });
          return this.collaborators.status(context.credential, {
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

  private controlCollaborators(): SharedPlanningControlCollaborators {
    const control = this.collaborators.control?.();
    if (!control) throw new Error('shared planning control collaborators are required');
    return control;
  }

  /** Resolve the same task overrides and run fallback used by milestone routing. */
  private milestoneDeclarations({ metadata, run }: SharedRunContext) {
    const tasks = this.store
      .listTasks(run.id)
      .filter((task) => task.tenantId === this.tenantId && task.crewRunId === run.id);
    const fallback = {
      territory: metadata.territory ?? run.territory ?? [],
      contracts: metadata.contracts ?? [],
    };
    const declarations = tasks.length
      ? tasks.map((task) => ({
          taskId: task.id,
          territory: metadata.taskLabels[task.id]?.territory ?? fallback.territory,
          contracts: metadata.taskLabels[task.id]?.contracts ?? fallback.contracts,
        }))
      : [{ taskId: '', ...fallback }];
    return {
      territory: normalizeTerritory(declarations.flatMap((entry) => entry.territory)).sort(),
      contracts: [...new Set(declarations.flatMap((entry) => entry.contracts))].sort(),
      tasks: declarations
        .filter((entry) => entry.territory.length || entry.contracts.length)
        .map((entry) => ({
          taskId: entry.taskId,
          territory: normalizeTerritory(entry.territory).sort(),
          contracts: [...new Set(entry.contracts)].sort(),
        }))
        .sort((left, right) => left.taskId.localeCompare(right.taskId)),
    };
  }

  changes(runId: string): SharedPlanningChange[] {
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
  controlNotices(runId: string) {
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
  async changeAmend(
    bearer: string | undefined,
    input: Coordination.SharedChangeAmendInput,
    principal: SharedPrincipal,
  ) {
    const control = { ...input, tasks: input.newTasks };
    const initial = this.planAuthority(bearer, control, principal);
    const controlCollaborators = this.controlCollaborators();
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
        const issue = await this.collaborators
          .github()
          .findIssue(initial.scope, task.existingIssueId!);
        if (issue.pullRequest || issue.state !== 'open')
          throw new PostboxError('FORBIDDEN', 'existing issue not eligible');
        const parent = await this.collaborators.github().parent(initial.scope, issue.number);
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
      return this.collaborators.replay(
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
          const pin = this.store.getRunGitState(this.tenantId, input.runId);
          const dependencies = this.store.listCrossCrewDependencies(
            this.tenantId,
            context.scope.scopeId,
            {
              dependentRunId: input.runId,
            },
          );
          const recoveryPreparations = (context.metadata.gitPreparations ?? []).filter(
            (preparation) => {
              const recoveryIds = new Set([
                preparation.recoveryTaskId,
                ...(preparation.recoveryTaskIds ?? []),
              ]);
              return (
                preparation.state === 'conflict' &&
                preparation.expectedIntegrationSha === pin?.integrationSha &&
                affected.every((id) => recoveryIds.has(id)) &&
                dependencies.some(
                  (dependency) =>
                    dependency.depId === preparation.dependencyId &&
                    dependency.state === 'satisfied' &&
                    dependency.gitMode === 'rebase_onto_peer' &&
                    dependency.satisfiedSha === preparation.satisfiedSha,
                )
              );
            },
          );
          const recoveryDependencies = dependencies.filter((dependency) =>
            recoveryPreparations.some(
              (preparation) => preparation.dependencyId === dependency.depId,
            ),
          );
          const recoveryLabels = this.store
            .listTasks(input.runId)
            .filter((task) =>
              recoveryDependencies.some(
                (dependency) =>
                  dependency.dependentTaskId === undefined ||
                  dependency.dependentTaskId === task.id,
              ),
            )
            .map((task) => context.metadata.taskLabels[task.id]!);
          const recoveryTerritory = normalizeTerritory([
            ...recoveryLabels.flatMap(
              (label) =>
                label.territory ?? context.metadata.territory ?? context.run.territory ?? [],
            ),
            ...recoveryPreparations.flatMap((preparation) =>
              preparation.recoveryTaskId
                ? (context.metadata.taskLabels[preparation.recoveryTaskId]?.territory ?? [])
                : [],
            ),
          ]);
          const recoveryContracts = new Set(
            recoveryLabels.flatMap((label) => label.contracts ?? context.metadata.contracts ?? []),
          );
          // Exact preparation authority covers the additive repair graph and its existing peers.
          // Wider declarations and explicit peer relations retain ordinary arbitration.
          const boundedRecovery =
            recoveryPreparations.length > 0 &&
            input.territory === undefined &&
            input.contracts === undefined &&
            !input.peerRelations?.length &&
            !input.newTasks.some((task) => task.peerRelations?.length) &&
            input.newTasks.every(
              (task) =>
                normalizeTerritory(
                  task.territory ?? context.metadata.territory ?? context.run.territory ?? [],
                ).every((path) =>
                  recoveryTerritory.some(
                    (prefix) => path === prefix || path.startsWith(prefix + '/'),
                  ),
                ) &&
                (task.contracts ?? context.metadata.contracts ?? []).every((contract) =>
                  recoveryContracts.has(contract),
                ),
            );
          const recoveryPeers = new Set(
            boundedRecovery
              ? recoveryDependencies.map((dependency) => dependency.upstreamRunId)
              : [],
          );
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
              context.coordination.assignments.some(
                (a) => a.taskId === id && this.collaborators.held(a),
              )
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
          const placement =
            context.metadata.effectiveVerificationPolicy?.rules ??
            this.collaborators.placementRules(context.scope);
          const placed = new Map(
            input.newTasks.map((task) => [
              task.key,
              this.collaborators.placedTask(context.metadata, task, placement),
            ]),
          );
          for (const definition of input.newTasks)
            if (definition.selectedMemberId) {
              const identity = context.metadata.memberIdentities.find(
                (m) => m.memberId === definition.selectedMemberId && m.role === 'worker',
              );
              const session =
                identity && this.store.getSharedSession(this.tenantId, identity.sessionId);
              const nowMs = this.clock.now().getTime();
              const placedTask = placed.get(definition.key)!;
              const readinessRequired = isVerificationReadinessRequired(
                context.metadata.effectiveVerificationPolicy,
                placedTask.workChecks,
              );
              const authority =
                session &&
                this.collaborators.currentCandidateAuthority(context.scope, session, nowMs, {
                  requireNotDraining: readinessRequired,
                  role: 'worker',
                  kind: 'work',
                });
              reject(
                session &&
                  authority &&
                  subset(placedTask.capabilities, session.capabilities) &&
                  this.collaborators.evaluateSessionReadiness(
                    context.scope.scopeId,
                    context.metadata,
                    'work',
                    placedTask.workChecks,
                    session,
                    authority.grant.capabilities,
                    authority.credential.capabilities,
                    nowMs,
                    readinessRequired,
                  ).eligible,
                'selected member not eligible',
              );
            }
          for (const definition of input.newTasks)
            this.validateEvidenceOnlyDeclaration(context.metadata.evidenceOnlyPolicy, definition);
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
          const beforeDeclarations = this.milestoneDeclarations(context);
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
              tasks: graph
                .filter(
                  (task) =>
                    !boundedRecovery ||
                    affected.includes(task.id) ||
                    [...ids.values()].includes(task.id),
                )
                .map((task) => ({
                  ...definitions.get(task.id)!,
                  dependsOn: task.dependsOn.map((id) => definitions.get(id)!.key),
                })),
              territory: input.territory ?? declarations.territory ?? context.run.territory,
              contracts: input.contracts ?? declarations.contracts,
              peerRelations: input.peerRelations,
            },
            new Map([...definitions].map(([id, task]) => [task.key, id])),
            now,
            recoveryPeers,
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
              ...(placed.get(definition.key)!.workChecks.length
                ? { workChecks: placed.get(definition.key)!.workChecks }
                : {}),
              ...(placed.get(definition.key)!.reviewChecks.length
                ? { reviewChecks: placed.get(definition.key)!.reviewChecks }
                : {}),
              integration: false,
              ...(definition.selectedMemberId
                ? { selectedMemberId: definition.selectedMemberId }
                : {}),
              ...(definition.territory !== undefined ? { territory: definition.territory } : {}),
              ...(definition.contracts !== undefined ? { contracts: definition.contracts } : {}),
              ...(definition.deliveryMode ? { deliveryMode: definition.deliveryMode } : {}),
              ...(definition.evidenceOnlyDeclaration
                ? { evidenceOnlyDeclaration: structuredClone(definition.evidenceOnlyDeclaration) }
                : {}),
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
          const amendedPaths = [...placed.values()].flatMap(({ paths }) => paths);
          this.collaborators.unionQaCapabilities(
            context.metadata,
            context.metadata.effectiveVerificationPolicy?.rules ?? placement,
            amendedPaths,
          );
          this.collaborators.unionQaChecks(context.metadata, amendedPaths);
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
          this.persistPlanCoordination(input.runId, arbitration, now, {
            credential: context.credential,
            context,
            correlationId: input.correlationId,
            operation: 'change_amend',
          });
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
              controlCollaborators.retireInvitation(invitation, 'cross-crew dependency added');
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
          // Only fresh prerequisites of the bounded repair task inherit its preparation exception.
          // Existing tasks keep their normal dependency gates even when named by a new edge.
          for (const preparation of boundedRecovery ? recoveryPreparations : [])
            preparation.recoveryTaskIds = [
              ...new Set([...(preparation.recoveryTaskIds ?? []), ...ids.values()]),
            ];
          context.metadata.projectionState = 'pending';
          this.collaborators.refreshReady(
            context.credential,
            context,
            input.correlationId,
            'change_amend',
          );
          const revision = this.store.getCrewRevision(this.tenantId, input.runId);
          for (const intent of intents) intent.desiredRevision = revision;
          this.store.putSharedRun(context.metadata);
          const afterDeclarations = this.milestoneDeclarations(context);
          if (
            canonicalCrewPayload(beforeDeclarations) !== canonicalCrewPayload(afterDeclarations)
          ) {
            const declarations = {
              territory: [
                ...new Set([...beforeDeclarations.territory, ...afterDeclarations.territory]),
              ].sort(),
              contracts: [
                ...new Set([...beforeDeclarations.contracts, ...afterDeclarations.contracts]),
              ].sort(),
            };
            this.collaborators.publishMilestone?.({
              scopeId: context.scope.scopeId,
              sourceRunId: input.runId,
              milestoneId: `change:${change.record.key}`,
              kind: 'peer_contract_changed',
              summary: 'Peer territory or contracts amended',
              paths: declarations.territory,
              declarations,
            });
          }
          controlCollaborators.notify(context.scope.scopeId);
          return this.collaborators.status(context.credential, {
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
  resumePlanning(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
    reason: string,
  ) {
    const controlCollaborators = this.controlCollaborators();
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
    this.collaborators.publishInvitation(credential, context, 'planning', correlationId, operation);
    for (const change of this.changes(context.run.id).filter(
      (c) =>
        c.view.state === 'approved' ||
        (c.view.state === 'pending' && c.blocker.classification === 'in_scope_prerequisite'),
    )) {
      const messageId = controlCollaborators.changeNotice(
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

  /** Complete scoped store state; presentation limits belong only to the blackboard API. */
  crossCrewRunSources(
    scopeId: string,
    inheritTaskDeclarations = false,
    includeRunIds?: ReadonlySet<string>,
  ): BlackboardRunSource[] {
    const waitingDependencies = this.store.listCrossCrewDependencies(this.tenantId, scopeId, {
      state: 'waiting',
    });
    const runsWithWaitingDeps = new Set<string>();
    for (const dep of waitingDependencies) {
      runsWithWaitingDeps.add(dep.upstreamRunId);
      runsWithWaitingDeps.add(dep.dependentRunId);
    }
    const closedCutoffMs = this.clock.now().getTime() - 24 * 60 * 60 * 1000;
    return this.store.listSharedRuns(this.tenantId).flatMap((metadata): BlackboardRunSource[] => {
      if (metadata.tenantId !== this.tenantId || metadata.scopeId !== scopeId) return [];
      const run = this.store.getCrewRun(this.tenantId, metadata.runId);
      if (!run) return [];
      if (
        ['done', 'failed', 'stopped'].includes(run.state) &&
        !includeRunIds?.has(run.id) &&
        !(metadata.deliveryPr && !metadata.deliveryPr.mergedAt && !metadata.deliveryPr.closedAt) &&
        !runsWithWaitingDeps.has(run.id)
      ) {
        const updatedAtMs = Date.parse(run.updatedAt);
        if (Number.isFinite(updatedAtMs) && updatedAtMs < closedCutoffMs) return [];
      }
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
  blackboard(credential: SharedCredential, input: SharedBlackboardInput) {
    const scope = this.collaborators.scope(credential, input.scopeId);
    const observer = credential.permissions.some((p) => p === 'operator' || p === 'audit');
    let session: SharedSessionRecord | undefined;
    if (!observer || input.sessionId !== undefined) {
      reject(input.sessionId !== undefined && input.generation !== undefined);
      session = this.collaborators.currentSession(
        credential,
        scope.scopeId,
        input.sessionId!,
        input.generation!,
      );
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
    return this.collaborators.replay(credential, 'blackboard', input, () => {
      return buildBlackboardSnapshot({
        tenantId: this.tenantId,
        scopeId: scope.scopeId,
        runId: input.runId ?? '',
        now: this.clock.now().toISOString(),
        runs: this.crossCrewRunSources(scope.scopeId),
      });
    });
  }
}
