import { createHash } from 'node:crypto';
import type { GitHubIssue } from '../../adapters/github';
import { isValidVerificationWaitDiagnostic } from '../../contracts/mission-control';
import type { Clock } from '../../domain/clock';
import { PostboxError } from '../../domain/errors';
import {
  evaluateCapabilityStarvation,
  mergeRequiredChecks,
  type EffectiveVerificationPolicy,
  type PlacementRole,
  type VerificationStage,
} from '../../domain/placement-rules';
import type * as Coordination from '../../domain/shared';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedOperation,
  SharedPrincipal,
  SharedScopeRecord,
} from '../../domain/shared';
import type { Task } from '../../domain/types';
import { sameTargetIdentity } from '../../domain/verification-diff';
import type { VerificationReadinessWaitNotice } from '../../domain/verification-eligibility';
import {
  buildSanitizedVerificationEscalation,
  type SanitizedVerificationEscalation,
} from '../../domain/verification-recovery';
import { buildVerificationWaitDisplay } from '../../domain/verification-wait';
import type { PipelineStage } from '../../domain/wave1-types';
import { canonicalCrewPayload, type Store } from '../../store/store';
import { topologicalWaves } from '../mission-control';
import { captureIssueMetadataObservation, observeIssueMetadata } from '../issue-metadata';
import {
  SharedGitHubProjector,
  createCapabilityMissingNoticeIntent,
  createVerificationAlertIntent,
  deriveCapabilityMissingAlertKey,
  deriveVerificationAlertKey,
  escapeMarkdown,
  renderCapabilityStarvationNotice,
  renderVerificationWaitNotices,
  type CapabilityStarvationNotice,
  type VerificationAlertEscalationKind,
  type VerificationWaitNoticeInput,
} from '../shared-github';
import type {
  SharedAuthenticationContext,
  SharedReconcileContext,
  SharedRunContext,
} from './shared-context';
import { sha256 } from './shared-verification-proofs';

/** Lazy callbacks preserve facade authority, replay, and question/delivery ownership. */
export interface SharedProjectionCollaborators {
  authenticate(bearer: string | undefined): SharedAuthenticationContext;
  asyncCredential(bearer: string | undefined, principal: SharedPrincipal): SharedCredential;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  github(): NonNullable<SharedConfiguration['github']>;
  withLease<T>(integrationId: string, action: (fence: () => void) => Promise<T>): Promise<T>;
  replay<T>(
    credential: SharedCredential,
    operation: SharedOperation,
    input: { requestId: string; scopeId: string; correlationId: string },
    action: () => T,
  ): T;
  taskView(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
    task: Task,
  ): { title: string; state: string };
  artifactAllowed(artifact: Coordination.SharedArtifact): boolean;
  capabilityStarvation(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
  ): CapabilityStarvationNotice[];
  verificationReadinessWaits(
    metadata: Coordination.SharedRunRecord,
    scope: SharedScopeRecord,
  ): VerificationReadinessWaitNotice[];
  deliveryEnabled(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): boolean;
  changes(runId: string): {
    view: Coordination.SharedChangeView;
    blocker: Coordination.SharedBlocker;
    decisionReason?: string;
  }[];
  outcomeFor(
    metadata: Coordination.SharedRunRecord,
    task: Task,
  ): Coordination.SharedOutcomeRecord | undefined;
  qaCapabilitiesOf(metadata: Coordination.SharedRunRecord): string[];
  hasRole(
    authority: Pick<SharedCredential, 'roles' | 'capabilities'>,
    role: Coordination.CanonicalSharedRole,
  ): boolean;
  failDownstreamCrossCrewDependenciesInTx(scopeId: string, runId: string, now: string): boolean;
  notify(scopeId: string): void;
  ingestQuestionAnswers(
    authorize: () => SharedReconcileContext,
    correlationId: string,
    operation: 'reconcile' | 'question_sync',
  ): Promise<void>;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
  advanceDelivery(
    authorize: () => SharedReconcileContext,
    correlationId: string,
    operation: SharedOperation,
  ): Promise<void>;
  reconcileDeliveryPullRequest(
    authorize: () => SharedReconcileContext,
    correlationId: string,
  ): Promise<void>;
}

const reject = (
  condition: unknown,
  message = 'shared authority does not permit this operation',
): void => {
  if (!condition) throw new PostboxError('FORBIDDEN', message);
};

/** Owns dashboard and wait projections plus fenced remote reconciliation orchestration. */
export class SharedProjection {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<SharedConfiguration, 'github' | 'verifyRepository'>,
    private readonly tenantId: string,
    private readonly collaborators: SharedProjectionCollaborators,
    private readonly missionControlUrl?: string,
  ) {}

  missionControlDashboard(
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
  dashboard(metadata: Coordination.SharedRunRecord, scope: SharedScopeRecord): string {
    const run = this.store.getCrewRun(this.tenantId, metadata.runId)!;
    const updated = [run.updatedAt];
    const assignments = metadata.coordination?.assignments ?? [];
    for (const assignment of assignments) updated.push(assignment.updatedAt);
    const tasks = this.store.listTasks(run.id);
    const openTaskIds: string[] = [];
    const rows = tasks.map((task) => {
      updated.push(task.updatedAt);
      const view = this.collaborators.taskView(metadata, scope, task);
      if (view.state !== 'accepted') openTaskIds.push(task.id);
      const issue = metadata.projection!.tasks[task.id];
      const outcome = metadata.coordination?.outcomes.find(
        (o) => o.taskId === task.id && o.attempt === task.attempt,
      );
      if (outcome) updated.push(outcome.completedAt);
      const references = (outcome?.artifacts ?? []).flatMap((artifact) => {
        if (
          !artifact.shareWithTaskIds.includes(task.id) ||
          !this.collaborators.artifactAllowed(artifact)
        )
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
    // P3-3: Cleared verification alerts can never be sent, so exclude them from dashboard blockers.
    const blockers = metadata
      .projection!.intents.filter(
        (i) =>
          i.kind !== 'dashboard' &&
          !(i.kind === 'verification_alert' && i.alertStatus === 'cleared') &&
          ['uncertain', 'blocked'].includes(i.state),
      )
      .map((i) => `- ${i.kind}: ${i.state} (${i.lastError ?? 'awaiting verification'})`);
    const notices = this.collaborators.capabilityStarvation(metadata, scope);
    const readinessWaits = this.collaborators.verificationReadinessWaits(metadata, scope);
    const waitEntries = this.buildVerificationWaitEntries(metadata);
    const waitingNotices = waitEntries
      .filter((entry) => !entry.diagnostic.needsTriage)
      .map(({ label, diagnostic, eventKey }) => ({ label, diagnostic, eventKey }));
    const escalationNotices = waitEntries
      .filter((entry) => entry.diagnostic.needsTriage)
      .map(({ label, diagnostic, eventKey }) => ({ label, diagnostic, eventKey }));
    const renderedWaitLines = renderVerificationWaitNotices(waitingNotices);
    const renderedAlertLines = renderVerificationWaitNotices(escalationNotices);
    const prClaim = metadata.deliveryWriteClaimMetadata?.[`pull-request:postbox/run-${run.id}`];
    const exhaustedPrCreates =
      !metadata.deliveryPr && !prClaim?.verifiedAt && (prClaim?.attempts ?? 0) >= 3;
    const quarantines = metadata.coordination?.quarantines ?? [];
    const quarantineLines = quarantines.map((q) => {
      const qAssignment = assignments.find((a) => a.assignmentId === q.assignmentId);
      const kind = escapeMarkdown(qAssignment?.kind ?? q.recordKind ?? 'assignment');
      const taskSuffix = qAssignment?.taskId ? ` (task ${escapeMarkdown(qAssignment.taskId)})` : '';
      return `- Quarantined ${kind} ${escapeMarkdown(q.assignmentId)}${taskSuffix} on ${escapeMarkdown(q.hostId)} (${escapeMarkdown(q.poolId)}): ${escapeMarkdown(q.reason)}`;
    });
    return [
      `Shared crew ${metadata.runId}`,
      `State: ${run.state}; planning: ${metadata.planningState}; revision: ${this.store.getCrewRevision(this.tenantId, run.id)}`,
      `Stage: ${stage}`,
      ...(notices.length || readinessWaits.length ? ['Specialist host waits'] : []),
      ...renderCapabilityStarvationNotice(notices),
      ...readinessWaits.map((wait) => {
        if (wait.status === 'unconfigured_mandatory_check') {
          const count = wait.unconfiguredChecks.length;
          return `- ${escapeMarkdown(wait.label)} — Waiting on approved verification check configuration (${count} unconfigured check${count === 1 ? '' : 's'})`;
        }
        if (wait.status === 'waiting_split_host_deferred') {
          const count = wait.coveredChecks.length;
          return `- ${escapeMarkdown(wait.label)} — Waiting on single verification-ready host covering all ${count} required check${count === 1 ? '' : 's'}`;
        }
        const count = wait.missingChecks.length;
        return `- ${escapeMarkdown(wait.label)} — Waiting on verification-ready host (${count} missing required check${count === 1 ? '' : 's'})`;
      }),
      ...(renderedWaitLines.length ? ['Verification waits', ...renderedWaitLines] : []),
      ...(quarantineLines.length ? ['Operator triage', ...quarantineLines] : []),
      ...(metadata.waitReason === 'waiting_on_operator_triage' &&
      this.collaborators.deliveryEnabled(metadata, scope) &&
      (exhaustedPrCreates || quarantineLines.length === 0)
        ? [
            exhaustedPrCreates
              ? 'Delivery PR creation exhausted its automatic retry budget; operator triage is required.'
              : 'Delivery is waiting on GitHub integration verification or PR support.',
          ]
        : []),
      ...(metadata.deliveryPr ? [`Delivery PR: #${metadata.deliveryPr.prNumber}`] : []),
      ...(renderedAlertLines.length ? ['Verification alerts', ...renderedAlertLines] : []),
      ...this.missionControlDashboard(run.id, stage, tasks, openTaskIds, members.length),
      rows.length ? 'Tasks' : 'Awaiting planner',
      ...rows,
      'Contributors',
      ...members,
      ...this.collaborators
        .changes(run.id)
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

  projector() {
    return new SharedGitHubProjector(
      this.store,
      this.clock,
      this.collaborators.github(),
      this.tenantId,
    );
  }

  reconcileAuthority(
    bearer: string | undefined,
    principal: SharedPrincipal,
    runId: string,
  ): SharedReconcileContext {
    const credential = this.collaborators.asyncCredential(bearer, principal);
    reject(
      credential.permissions.some(
        (permission) => permission === 'operator' || permission === 'reconcile',
      ),
    );
    return { credential, ...this.collaborators.boundRun(credential, runId) };
  }

  async observeRemote(runId: string, authorize: () => void): Promise<boolean> {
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
        this.collaborators.failDownstreamCrossCrewDependenciesInTx(
          scope.scopeId,
          runId,
          this.clock.now().toISOString(),
        );
        this.collaborators.notify(scope.scopeId);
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
      const observation = captureIssueMetadataObservation(
        this.store,
        this.tenantId,
        scope,
        initial.projection!.parentIssueNumber,
      );
      parent = await this.collaborators
        .github()
        .getIssue(scope, initial.projection!.parentIssueNumber);
      authorize();
      if (parent.id === initial.parentIssueId)
        observeIssueMetadata(this.store, this.clock, scope, parent, observation);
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
          const parent = await this.collaborators.github().parent(scope, task.issueNumber);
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
            await this.collaborators.github().relation(scope, task.issueNumber, 'dependency')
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
  async projectAutomatically(bearer: string, runId: string, fence: () => void): Promise<void> {
    const { principal } = this.collaborators.authenticate(bearer);
    const authorize = () => {
      fence();
      return this.reconcileAuthority(bearer, principal, runId);
    };
    await this.runProjectionPass(authorize, 'automatic-reconcile');
  }

  async runProjectionPass(authorize: () => SharedReconcileContext, correlationId: string) {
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
    await this.collaborators.ingestQuestionAnswers(authorize, correlationId, 'reconcile');
    this.store.transaction(() => {
      const context = authorize();
      const nowDate = this.clock.now();
      if (
        this.syncVerificationAlertIntentsInTx(
          context.metadata,
          nowDate.toISOString(),
          nowDate.getTime(),
        )
      ) {
        this.store.putSharedRun(context.metadata);
      }
    });
    const project = () =>
      this.projector().reconcile(runId, authorize, (metadata, scope) =>
        this.dashboard(metadata, scope),
      );
    const result = await project();
    const before = authorize().metadata;
    this.store.transaction(() => {
      const context = authorize();
      this.collaborators.refreshReady(context.credential, context, correlationId, 'reconcile');
      this.store.putSharedRun(context.metadata);
    });
    try {
      await this.collaborators.advanceDelivery(authorize, correlationId, 'reconcile');
      await this.collaborators.reconcileDeliveryPullRequest(authorize, correlationId);
    } catch (error) {
      // Delivery can persist operator triage before returning an uncertain write.
      // Publish that durable state even when this pass cannot complete delivery.
      if (before.waitReason !== authorize().metadata.waitReason) await project();
      throw error;
    }
    const after = authorize().metadata;
    return before.stage !== after.stage ||
      before.qaState !== after.qaState ||
      before.waitReason !== after.waitReason ||
      before.deliveryPr?.prNumber !== after.deliveryPr?.prNumber ||
      before.deliveryPr?.mergedAt !== after.deliveryPr?.mergedAt ||
      before.deliveryPr?.closedAt !== after.deliveryPr?.closedAt
      ? project()
      : result;
  }
  async reconcile(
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
        return this.collaborators.replay(current.credential, 'reconcile', envelope, () => {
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
          intents.filter(
            (i) =>
              i.state === state &&
              !(
                i.kind === 'verification_alert' &&
                i.alertStatus === 'cleared' &&
                state !== 'confirmed'
              ),
          ).length;
        return this.collaborators.replay(current.credential, 'reconcile', envelope, () => ({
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
    const result = await this.collaborators.withLease(
      initial.scope.integrationId,
      async (fence) => {
        const current = () => {
          fence();
          return authorize();
        };
        return this.runProjectionPass(current, input.correlationId);
      },
    );
    return this.store.transaction(() => {
      const context = authorize();
      return this.collaborators.replay(context.credential, 'reconcile', envelope, () => result);
    });
  }

  isBundleCompatibleForWait(
    metadata: Coordination.SharedRunRecord,
    scopeId: string,
    runId: string,
    job: Coordination.SharedVerificationJobRecord,
  ): boolean {
    if (!job.transferKey) return true;
    const bundles = metadata.coordination?.verificationBundles;
    if (!bundles?.length) return true;
    const bundle = bundles.find((entry) => entry.transferKey === job.transferKey);
    if (!bundle) return true;
    return (
      bundle.scopeId === scopeId &&
      bundle.runId === runId &&
      bundle.stage === job.stage &&
      sameTargetIdentity(bundle.target, job.target)
    );
  }

  hasPathBasedCheckRulesForWait(policy: EffectiveVerificationPolicy, role: PlacementRole): boolean {
    return policy.rules.some(
      (rule) =>
        Boolean(rule.requireChecks?.length) &&
        Boolean(rule.match.paths?.length) &&
        (!rule.match.roles?.length || rule.match.roles.includes(role)),
    );
  }

  computePinnedRequiredChecksDigestForWait(
    metadata: Coordination.SharedRunRecord,
    policy: EffectiveVerificationPolicy,
    stage: VerificationStage,
    taskId?: string,
  ): string | null {
    const taskLabel = taskId ? metadata.taskLabels[taskId] : undefined;
    const stageChecks =
      stage === 'work'
        ? taskLabel?.workChecks
        : stage === 'review'
          ? taskLabel?.reviewChecks
          : metadata.qaChecks;
    const checkIds = mergeRequiredChecks(stageChecks ?? [], policy.stageChecks[stage]).sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );
    if (!checkIds.length) return null;
    const entries: Coordination.VerificationRequiredCheck[] = [];
    for (const checkId of checkIds) {
      const pin = Object.hasOwn(policy.checks, checkId) ? policy.checks[checkId] : undefined;
      if (!pin) return null;
      entries.push({
        checkId,
        stage,
        profileVersion: pin.profileVersion,
        profileDigest: pin.profileDigest,
      });
    }
    return createHash('sha256').update(canonicalCrewPayload(entries)).digest('hex');
  }

  matchesStageRequiredChecksDigestForWait(
    metadata: Coordination.SharedRunRecord,
    policy: EffectiveVerificationPolicy,
    stage: 'review' | 'qa',
    job: Coordination.SharedVerificationJobRecord,
    taskId?: string,
  ): boolean {
    const activeInv = metadata.coordination?.invitations.find(
      (inv) =>
        (inv.state === 'active' || inv.state === 'claimed') &&
        inv.kind === stage &&
        inv.requiredChecksDigest !== undefined &&
        (stage === 'qa'
          ? inv.attempt === (job.target as Coordination.VerificationQaIdentity).qaAttempt &&
            inv.reviewedIntegrationSha ===
              (job.target as Coordination.VerificationQaIdentity).integratedCommitSha
          : inv.taskId === taskId &&
            inv.attempt ===
              (job.target as Coordination.VerificationCandidateIdentity).workAttempt &&
            inv.sourceDigest ===
              (job.target as Coordination.VerificationCandidateIdentity).sourceDigest),
    );
    if (activeInv) {
      return job.requiredChecksDigest === activeInv.requiredChecksDigest;
    }
    const role: PlacementRole = stage === 'review' ? 'reviewer' : 'qa';
    if (!this.hasPathBasedCheckRulesForWait(policy, role)) {
      const expected = this.computePinnedRequiredChecksDigestForWait(
        metadata,
        policy,
        stage,
        taskId,
      );
      if (expected !== null && job.requiredChecksDigest !== expected) {
        return false;
      }
    }
    return true;
  }

  /**
   * Projects current verification wait entries matching D1's strict current-record
   * bindings (mission-control.ts work/review/qa wait helpers) so dashboard rendering
   * and durable notice intents share one projection and never alert on stale/unbound jobs.
   */
  buildCurrentVerificationWaits(
    metadata: Coordination.SharedRunRecord,
    nowMs = this.clock.now().getTime(),
  ): Array<
    VerificationWaitNoticeInput & {
      jobId: string;
      jobState: Coordination.SharedVerificationJobRecord['state'];
      scopeId: string;
      runId: string;
      stage: VerificationStage;
      attempt: number;
      requiredCapabilities: string[];
      escalationKind?: VerificationAlertEscalationKind;
      alertKey?: string;
      taskId?: string;
    }
  > {
    const policy = metadata.effectiveVerificationPolicy;
    const jobs = metadata.coordination?.verificationJobs;
    if (!policy || !jobs?.length) return [];
    const run = this.store.getCrewRun(this.tenantId, metadata.runId);
    if (!run || ['done', 'stopped', 'failed'].includes(run.state)) return [];
    if (metadata.reconciliation?.blocked) return [];

    const tasks = this.store.listTasks(metadata.runId);
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const waitingCandidates = metadata.coordination?.waitingCandidates ?? [];
    const assignments = metadata.coordination?.assignments ?? [];

    const entries: Array<
      VerificationWaitNoticeInput & {
        jobId: string;
        jobState: Coordination.SharedVerificationJobRecord['state'];
        scopeId: string;
        runId: string;
        stage: VerificationStage;
        attempt: number;
        requiredCapabilities: string[];
        escalationKind?: VerificationAlertEscalationKind;
        alertKey?: string;
        taskId?: string;
      }
    > = [];

    for (const job of jobs) {
      if (!job.recovery || typeof job.recovery !== 'object') continue;
      if (job.state === 'passed' || job.state === 'superseded') continue;
      if (job.scopeId !== metadata.scopeId || job.runId !== metadata.runId) continue;
      if (job.policyDigest !== policy.policyDigest) continue;
      const pin = Object.hasOwn(policy.checks, job.checkId)
        ? policy.checks[job.checkId]
        : undefined;
      if (!pin) continue;
      if (pin.profileVersion !== job.profileVersion || pin.profileDigest !== job.profileDigest) {
        continue;
      }
      if (pin.inputsDigest !== undefined && pin.inputsDigest !== job.inputsDigest) continue;
      if (
        !Number.isInteger(job.latestGeneration) ||
        job.latestGeneration < 0 ||
        job.generations.some((g) => g.generation > job.latestGeneration)
      ) {
        continue;
      }
      if (job.state === 'leased') {
        if (job.latestGeneration <= 0) continue;
        const latestGen = job.generations.find((g) => g.generation === job.latestGeneration);
        if (!latestGen || latestGen.state !== 'active') continue;
        const expired = [
          latestGen.leaseExpiresAt,
          latestGen.noProgressDeadlineAt,
          latestGen.continuousDeadlineAt,
        ].some((time) => nowMs >= Date.parse(time));
        if (expired) continue;
      }

      if (!job.target) continue;
      if (!this.isBundleCompatibleForWait(metadata, metadata.scopeId, metadata.runId, job)) {
        continue;
      }

      // Replicate D1 strict current-record binding per stage (mission-control.ts).
      if (job.stage === 'work') {
        if (job.target.kind !== 'candidate') continue;
        const task = tasksById.get(job.target.taskId);
        if (!task) continue;
        const wc = waitingCandidates.find(
          (candidate) =>
            candidate.taskId === task.id &&
            candidate.workAttempt === task.attempt &&
            !candidate.completedAt,
        );
        if (!wc || wc.policyDigest !== policy.policyDigest || wc.resumeState === 'checks_passed') {
          continue;
        }
        if (
          !wc.verificationJobIds.includes(job.jobId) ||
          job.requiredChecksDigest !== wc.requiredChecksDigest
        ) {
          continue;
        }
        const expectedTarget: Coordination.VerificationCandidateIdentity = {
          kind: 'candidate',
          scopeId: metadata.scopeId,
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
        if (!sameTargetIdentity(job.target, expectedTarget)) continue;
      } else if (job.stage === 'review') {
        if (job.target.kind !== 'candidate') continue;
        const task = tasksById.get(job.target.taskId);
        if (!task || task.state !== 'completed') continue;
        const outcome = this.collaborators.outcomeFor(metadata, task);
        if (!outcome?.sourceDigest) continue;
        const workAssignment = assignments.find(
          (assignment) =>
            assignment.kind === 'work' &&
            assignment.state === 'completed' &&
            assignment.taskId === task.id &&
            assignment.attempt === task.attempt,
        );
        if (
          job.target.scopeId !== metadata.scopeId ||
          job.target.runId !== metadata.runId ||
          job.target.taskId !== task.id ||
          job.target.workAttempt !== task.attempt ||
          job.target.sourceDigest !== outcome.sourceDigest ||
          (workAssignment &&
            (job.target.originalProducerMemberId !== workAssignment.memberId ||
              job.target.originalProducerUserId !== workAssignment.userId)) ||
          !this.matchesStageRequiredChecksDigestForWait(metadata, policy, 'review', job, task.id)
        ) {
          continue;
        }
      } else {
        if (job.target.kind !== 'integrated_qa') continue;
        if (
          metadata.qaState !== 'in_qa' ||
          typeof metadata.qaAttempt !== 'number' ||
          typeof metadata.reviewedIntegrationSha !== 'string' ||
          typeof metadata.reviewedIntegrationTreeSha !== 'string'
        ) {
          continue;
        }
        const expectedQaTarget: Coordination.VerificationQaIdentity = {
          kind: 'integrated_qa',
          scopeId: metadata.scopeId,
          runId: metadata.runId,
          qaAttempt: metadata.qaAttempt,
          integratedCommitSha: metadata.reviewedIntegrationSha,
          integratedTreeSha: metadata.reviewedIntegrationTreeSha,
        };
        if (
          !sameTargetIdentity(job.target, expectedQaTarget) ||
          !this.matchesStageRequiredChecksDigestForWait(metadata, policy, 'qa', job)
        ) {
          continue;
        }
      }

      const taskId = job.target.kind === 'candidate' ? job.target.taskId : undefined;
      const attempt =
        job.target.kind === 'candidate' ? job.target.workAttempt : job.target.qaAttempt;
      const taskLabel = taskId ? metadata.taskLabels[taskId] : undefined;
      const fallbackCapabilities =
        job.stage === 'qa'
          ? this.collaborators.qaCapabilitiesOf(metadata)
          : job.stage === 'review'
            ? (taskLabel?.reviewCapabilities ?? [])
            : (taskLabel?.capabilities ?? []);
      const requiredCapabilities = pin.requiredCapabilities?.length
        ? [...pin.requiredCapabilities]
        : [...fallbackCapabilities];
      const approvedCapability = requiredCapabilities[0];

      const display = buildVerificationWaitDisplay({
        stage: job.stage,
        state: job.state,
        approvedCapability,
        waitingSince: job.recovery.waitingSince,
        now: nowMs,
        waitEscalatedAt: job.recovery.waitEscalatedAt,
        exhaustedEscalatedAt: job.recovery.exhaustedEscalatedAt,
        replacementsUsed: job.recovery.replacementsUsed,
        maxReplacements: job.recovery.maxReplacements,
        lastOutcome: job.recovery.lastOutcome,
        lastReason: job.recovery.lastReason,
      });
      if (!display || !isValidVerificationWaitDiagnostic(display)) continue;

      const label = job.stage === 'qa' ? 'QA' : taskLabel?.title;
      let escalationKind: VerificationAlertEscalationKind | undefined;
      let transitionMarker: string | undefined;
      // P3-2: C6 always stamps exhaustedEscalatedAt/waitEscalatedAt; literal fallbacks are defensive guards only.
      if (display.attention === 'exhausted') {
        escalationKind =
          job.recovery.lastOutcome === 'unknown' ? 'non_retryable_unknown' : 'budget_exhausted';
        transitionMarker = job.recovery.exhaustedEscalatedAt ?? 'exhausted';
      } else if (display.attention === 'timed_escalation') {
        escalationKind = 'wait_timeout';
        transitionMarker = job.recovery.waitEscalatedAt ?? 'wait_timeout';
      } else if (display.attention === 'suspect_ownership') {
        escalationKind = 'suspect';
        transitionMarker = `g${job.latestGeneration}`;
      }

      const alertKey =
        escalationKind && transitionMarker
          ? deriveVerificationAlertKey({
              scopeId: job.scopeId,
              runId: job.runId,
              stage: job.stage,
              ...(taskId !== undefined ? { taskId } : {}),
              attempt,
              jobId: job.jobId,
              escalationKind,
              transitionMarker,
            })
          : undefined;

      entries.push({
        jobId: job.jobId,
        jobState: job.state,
        scopeId: job.scopeId,
        runId: job.runId,
        stage: job.stage,
        attempt,
        requiredCapabilities,
        ...(label !== undefined ? { label } : {}),
        diagnostic: display,
        ...(escalationKind ? { escalationKind } : {}),
        ...(alertKey ? { eventKey: alertKey, alertKey } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
      });
    }
    return entries;
  }

  buildVerificationWaitEntries(
    metadata: Coordination.SharedRunRecord,
    nowMs = this.clock.now().getTime(),
  ): Array<VerificationWaitNoticeInput & { alertKey?: string; taskId?: string }> {
    return this.buildCurrentVerificationWaits(metadata, nowMs).map(
      ({ label, diagnostic, eventKey, alertKey, taskId }) => ({
        ...(label !== undefined ? { label } : {}),
        diagnostic,
        ...(eventKey !== undefined ? { eventKey } : {}),
        ...(alertKey !== undefined ? { alertKey } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
      }),
    );
  }

  syncVerificationAlertIntentsInTx(
    metadata: Coordination.SharedRunRecord,
    nowIso: string,
    nowMs = Date.parse(nowIso),
  ): boolean {
    const projection = metadata.projection;
    if (!projection) return false;

    const currentWaits = this.buildCurrentVerificationWaits(metadata, nowMs);
    const activeKeys = new Set<string>();
    const jobsWithActiveMissingCapability = new Set<string>();
    const revision = this.store.getCrewRevision(this.tenantId, metadata.runId);
    let changed = false;

    // Evaluate confirmed missing required capabilities live against active, non-expired,
    // non-draining, role-granted sessions. Busy capacity is intentionally ignored so a
    // busy-but-capable host stays silent rather than emitting a missing-capability notice.
    const hostsByRole = new Map<Coordination.CanonicalSharedRole, { capabilities: string[] }[]>();
    const onlineHosts = (role: Coordination.CanonicalSharedRole) => {
      let eligible = hostsByRole.get(role);
      if (!eligible) {
        eligible = this.store
          .listSharedSessions(this.tenantId, metadata.scopeId)
          .flatMap((session) =>
            session.status === 'active' &&
            Date.parse(session.expiresAt) > nowMs &&
            session.activity !== 'draining' &&
            this.collaborators.hasRole(session, role)
              ? [{ capabilities: session.capabilities }]
              : [],
          );
        hostsByRole.set(role, eligible);
      }
      return eligible;
    };

    for (const entry of currentWaits) {
      if (entry.jobState !== 'pending' && entry.jobState !== 'waiting_unavailable') {
        continue;
      }
      if (!entry.requiredCapabilities.length) continue;
      const role: Coordination.CanonicalSharedRole =
        entry.stage === 'qa' ? 'qa' : entry.stage === 'review' ? 'reviewer' : 'worker';
      const hosts = onlineHosts(role);
      const starvation = evaluateCapabilityStarvation(entry.requiredCapabilities, hosts);
      if (!starvation) continue;
      const missingTags = [...starvation.missing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      jobsWithActiveMissingCapability.add(entry.jobId);
      for (const missingCapability of missingTags) {
        const alertKey = deriveCapabilityMissingAlertKey({
          scopeId: entry.scopeId,
          runId: entry.runId,
          stage: entry.stage,
          ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
          attempt: entry.attempt,
          capability: missingCapability,
        });
        activeKeys.add(alertKey);
        const intentKey = `verification_alert:${alertKey}`;
        const existing = projection.intents.find((intent) => intent.key === intentKey);
        if (existing) continue;
        const created = createCapabilityMissingNoticeIntent({
          alertKey,
          notice: {
            label: entry.label,
            stage: entry.stage,
            missingCapability,
            onlineHostsChecked: starvation.onlineHostsChecked,
          },
          desiredRevision: revision,
          ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
        });
        if (!created) continue;
        projection.intents.push(created);
        if (metadata.projectionState === 'confirmed') metadata.projectionState = 'pending';
        changed = true;
      }
    }

    for (const entry of currentWaits) {
      if (typeof entry.alertKey !== 'string' || entry.diagnostic.needsTriage !== true) continue;
      // Owner clarification: do NOT send a second C6 30-minute wait_timeout alert for
      // the same unresolved missing-capability absence (including across restart/reconcile).
      if (
        entry.escalationKind === 'wait_timeout' &&
        jobsWithActiveMissingCapability.has(entry.jobId)
      ) {
        continue;
      }
      activeKeys.add(entry.alertKey);
      const intentKey = `verification_alert:${entry.alertKey}`;
      const existing = projection.intents.find((intent) => intent.key === intentKey);
      if (existing) continue;
      const created = createVerificationAlertIntent({
        alertKey: entry.alertKey,
        notice: {
          label: entry.label,
          diagnostic: entry.diagnostic,
          eventKey: entry.eventKey,
        },
        desiredRevision: revision,
        ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      });
      if (!created) continue;
      projection.intents.push(created);
      if (metadata.projectionState === 'confirmed') metadata.projectionState = 'pending';
      changed = true;
    }

    for (const intent of projection.intents) {
      if (intent.kind !== 'verification_alert' || intent.alertStatus === 'cleared') continue;
      if (!intent.alertKey || !activeKeys.has(intent.alertKey)) {
        intent.alertStatus = 'cleared';
        intent.clearedAt = nowIso;
        changed = true;
      }
    }

    return changed;
  }

  buildRunRecoveryEscalations(
    metadata: Coordination.SharedRunRecord,
  ): SanitizedVerificationEscalation[] {
    const escalations: SanitizedVerificationEscalation[] = [];
    for (const job of metadata.coordination?.verificationJobs ?? []) {
      if (job.state === 'superseded') continue;
      if (job.recovery.exhaustedEscalatedAt !== undefined) {
        const kind =
          job.recovery.lastOutcome === 'unknown' ? 'non_retryable_unknown' : 'budget_exhausted';
        escalations.push(
          buildSanitizedVerificationEscalation({
            kind,
            jobId: job.jobId,
            runId: job.runId,
            scopeId: job.scopeId,
            stage: job.stage,
            checkId: job.checkId,
            reason: job.recovery.lastReason,
            lastOutcome: job.recovery.lastOutcome,
            replacementsUsed: job.recovery.replacementsUsed,
            maxReplacements: job.recovery.maxReplacements,
            at: job.recovery.exhaustedEscalatedAt,
          }),
        );
      }
      if (job.recovery.waitEscalatedAt !== undefined && job.state === 'waiting_unavailable') {
        escalations.push(
          buildSanitizedVerificationEscalation({
            kind: 'wait_timeout',
            jobId: job.jobId,
            runId: job.runId,
            scopeId: job.scopeId,
            stage: job.stage,
            checkId: job.checkId,
            reason: job.recovery.lastReason,
            lastOutcome: job.recovery.lastOutcome,
            replacementsUsed: job.recovery.replacementsUsed,
            maxReplacements: job.recovery.maxReplacements,
            at: job.recovery.waitEscalatedAt,
          }),
        );
      }
    }
    return escalations;
  }
}
