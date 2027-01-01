import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../contracts/shared';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import type {
  SharedConfiguration,
  SharedScopeRecord,
  SharedCredential,
  SharedAdmitInput,
  SharedGitHubComment,
  SharedReconcileLease,
  SharedRunRecord,
  SharedWebhookRecord,
} from '../domain/shared';
import type { Store } from '../store/store';
import { newId } from '../domain/ids';
import { GitHubFailure, GitHubIssueUnavailable, type GitHubIssue } from '../adapters/github';
import { readAutomationCredential } from '../config/shared-file';
import { canonicalCrewPayload } from '../store/store';
import { logger } from '../obs/logger';
import { isGitHubLogin } from './shared-github';
import {
  captureIssueMetadataBatch,
  captureIssueMetadataObservation,
  issueMetadataIdentity,
  observeIssueMetadata,
} from './issue-metadata';

/** Additional getIssue requests per pass; existing authority/eligibility reads stay live. */
export const ISSUE_METADATA_REFRESH_BUDGET = 4;

/** Private automatic admission outcomes; ordinary manual admission keeps its public errors. */
export class AutomaticAdmissionConflict extends PostboxError {
  constructor() {
    super('CONFLICT', 'automatic parent matches multiple enabled scopes');
  }
}
export class AutomaticParentIneligible extends PostboxError {
  constructor() {
    super('FORBIDDEN', 'eligible parent issue required');
  }
}
interface DelegatedOperations {
  observe(): void;
  sweepVerificationRecovery?(): void;
  authorize(
    bearer: string,
    scopeId: string,
    permission: 'watch' | 'reconcile',
  ): { credential: SharedCredential; scope: SharedScopeRecord };
  admit(
    bearer: string,
    input: SharedAdmitInput,
    scopeRevision: number,
    fence: () => void,
  ): Promise<unknown>;
  project(bearer: string, runId: string, fence: () => void): Promise<void>;
}

type LeaseIdentity = Pick<SharedReconcileLease, 'holder' | 'generation'>;
interface MetadataAccess {
  scope: SharedScopeRecord;
  bearer: string;
  credentialId: string;
  permission: 'watch' | 'reconcile';
}
interface MetadataIntegration {
  lease: LeaseIdentity;
  scopes: MetadataAccess[];
  complete: boolean;
  seenWebhookIds: Set<string>;
  metadataPending?: boolean;
  metadataSucceeded?: boolean;
}

type WatchProgress = NonNullable<SharedReconcileLease['watch']>[string];
type AdmissionCandidate = WatchProgress['pending'][number] & {
  dependencyIssues?: Array<{ id: string; number?: number }>;
};
/** Private watcher metadata is persisted with the existing lease JSON. */
interface DiscoveryProgress extends WatchProgress {
  pending: AdmissionCandidate[];
  dependencyNextPage?: number;
  appliedHints?: string[];
}

const idSchema = sharedDefinition('Id');
const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const remoteId = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  if (typeof v === 'string' && /^[1-9][0-9]*$/.test(v)) return v;
  return undefined;
};

function declaredBlockers(body: string): Set<number> {
  const numbers = new Set<number>();
  let fence: string | undefined;
  for (const line of body.split(/\r\n?|\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        !marker[2]!.trim()
      )
        fence = undefined;
      continue;
    }
    if (marker && (marker[1]![0] === '~' || !marker[2]!.includes('`'))) {
      fence = marker[1]!;
      continue;
    }
    const declaration = /^\s*(?:blocked-by|depends on)\s*:\s*(.*)$/i.exec(line);
    if (!declaration) continue;
    for (const reference of declaration[1]!.matchAll(/#([1-9][0-9]*)\b/g)) {
      const number = Number(reference[1]);
      if (Number.isSafeInteger(number)) numbers.add(number);
    }
  }
  return numbers;
}

function webhookActor(value: unknown): SharedWebhookRecord['issueActor'] {
  const user = object(value);
  if (
    isGitHubLogin(user?.login) &&
    typeof user.type === 'string' &&
    /^[A-Za-z]{1,32}$/.test(user.type)
  )
    return { userLogin: user.login, userType: user.type };
  return undefined;
}

function humanLogin(value: unknown): string | undefined {
  const actor = webhookActor(value);
  if (actor?.userType === 'User' && !/\[bot\]$/i.test(actor.userLogin)) return actor.userLogin;
  return undefined;
}

function webhookComment(
  value: unknown,
  sender: SharedWebhookRecord['issueActor'],
): SharedGitHubComment | undefined {
  const comment = object(value);
  const id = remoteId(comment?.id);
  const author = webhookActor(comment?.user);
  if (
    !comment ||
    !id ||
    !author ||
    typeof comment.body !== 'string' ||
    comment.body.length > 65536 ||
    (sender &&
      (sender.userLogin.toLowerCase() !== author.userLogin.toLowerCase() ||
        sender.userType !== author.userType))
  )
    return undefined;
  const association = comment.author_association;
  const createdAt =
    typeof comment.created_at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(comment.created_at)
      ? Date.parse(comment.created_at)
      : NaN;
  return {
    id,
    ...author,
    body: comment.body.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''),
    authorAssociation:
      typeof association === 'string' && /^[A-Z_]{1,40}$/.test(association) ? association : 'NONE',
    appCreator: Boolean(remoteId(object(comment.performed_via_github_app)?.id)),
    ...(Number.isFinite(createdAt) ? { createdAt: new Date(createdAt).toISOString() } : {}),
  };
}

function questionWebhookHints(
  event: string,
  body: Record<string, unknown>,
  issue: Record<string, unknown>,
): Partial<
  Pick<
    SharedWebhookRecord,
    | 'comment'
    | 'issueActor'
    | 'issueAuthorLogin'
    | 'issueAssigneeLogins'
    | 'issueLabels'
    | 'issueBodySha256'
  >
> {
  const issueComment =
    event === 'issue_comment' && ['created', 'edited'].includes(String(body.action));
  const issueChange = event === 'issues' && ['unlabeled', 'edited'].includes(String(body.action));
  if ((!issueComment && !issueChange) || issue.pull_request) return {};

  const issueActor = webhookActor(body.sender);
  const issueAuthorLogin = humanLogin(issue.user);
  const assignees = Array.isArray(issue.assignees) ? issue.assignees.slice(0, 100) : [];
  const issueAssigneeLogins = [
    ...new Set(
      [issue.assignee, ...assignees].map(humanLogin).filter((login) => login !== undefined),
    ),
  ];
  const issueLabels = Array.isArray(issue.labels)
    ? [
        ...new Set(
          issue.labels
            .slice(0, 100)
            .map((value: unknown) => object(value)?.name)
            .filter(
              (name): name is string =>
                typeof name === 'string' &&
                name.length > 0 &&
                name.length <= 128 &&
                !/[\x00-\x1f\x7f]/.test(name),
            ),
        ),
      ]
    : undefined;
  const comment = issueComment ? webhookComment(body.comment, issueActor) : undefined;
  const issueBodySha256 =
    issueChange && typeof issue.body === 'string' && issue.body.length <= 65536
      ? createHash('sha256').update(issue.body).digest('hex')
      : undefined;
  return {
    ...(comment ? { comment } : {}),
    ...(issueActor ? { issueActor } : {}),
    ...(issueAuthorLogin ? { issueAuthorLogin } : {}),
    issueAssigneeLogins,
    ...(issueLabels ? { issueLabels } : {}),
    ...(issueBodySha256 ? { issueBodySha256 } : {}),
  };
}
/** Raw ingress only records verified hints. It never grants actor or graph authority. */
export class SharedReconciler {
  readonly tenantId: string;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt?: number;
  private active = false;
  private lifecycle = 0;
  private polling = false;
  private pending?: Promise<void>;
  private readonly requests = new Map<string, symbol>();
  private readonly initialScans = new Set<string>();
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: SharedConfiguration,
    private readonly delegated: DelegatedOperations,
  ) {
    this.tenantId = `shared:${config.collaborationId}`;
  }
  async withLease<T>(integrationId: string, action: (fence: () => void) => Promise<T>): Promise<T> {
    const holder = newId();
    const generation = this.store.transaction(() => {
      const old = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      const now = this.clock.now().getTime();
      if (old && Date.parse(old.expiresAt) > now)
        throw new PostboxError('CONFLICT', 'integration reconciliation is leased');
      const generation = (old?.generation ?? 0) + 1;
      this.store.putSharedReconcileLease({
        ...old,
        tenantId: this.tenantId,
        integrationId,
        holder,
        generation,
        expiresAt: new Date(now + 30000).toISOString(),
        retries: old?.retries ?? 0,
      });
      return generation;
    });
    const fence = () =>
      this.store.transaction(() => {
        const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
        const now = this.clock.now().getTime();
        if (
          !lease ||
          lease.holder !== holder ||
          lease.generation !== generation ||
          Date.parse(lease.expiresAt) <= now
        )
          throw new PostboxError('STALE_REVISION', 'reconciliation leader changed');
        lease.expiresAt = new Date(now + 30000).toISOString();
        this.store.putSharedReconcileLease(lease);
      });
    try {
      return await action(fence);
    } finally {
      this.store.transaction(() => {
        const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
        if (lease?.holder === holder && lease.generation === generation) {
          lease.expiresAt = this.clock.now().toISOString();
          this.store.putSharedReconcileLease(lease);
        }
      });
    }
  }
  start() {
    if (this.polling) return;
    if (!this.active) this.initialScans.clear();
    this.polling = true;
    this.active = true;
    if (!this.pending) this.schedule(0);
  }
  /** Request one leased pass after commit, retaining work deferred by a lease or backoff. */
  request(integrationId: string) {
    if (!this.config.automationCredentialFile) return;
    this.requests.set(integrationId, Symbol());
    this.active = true;
    this.scheduleNext();
  }
  private schedule(delay: number) {
    // Timer ordering uses wall time; persisted deadlines are evaluated with the domain clock.
    const timerAt = Date.now() + delay;
    if (this.timer && this.timerAt !== undefined && this.timerAt <= timerAt) return;
    clearTimeout(this.timer);
    this.timerAt = timerAt;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.timerAt = undefined;
        void this.runOnce().catch((error: unknown) => {
          logger.warn(
            { code: error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE' },
            'shared automation sweep failed',
          );
        });
      },
      Math.min(delay, 2 ** 31 - 1),
    );
    this.timer.unref();
  }
  private scheduleNext(minDelay = 0) {
    if (!this.active || this.pending) return;
    let delay = this.polling ? 1000 : Infinity;
    const now = this.clock.now().getTime();
    for (const integrationId of this.requests.keys()) {
      const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      const due = Math.max(
        now,
        Date.parse(lease?.nextAttemptAt ?? '') || 0,
        Date.parse(lease?.expiresAt ?? '') || 0,
      );
      delay = Math.min(delay, due - now);
    }
    if (Number.isFinite(delay)) this.schedule(Math.max(minDelay, delay));
    else this.active = false;
  }
  async stop() {
    this.active = false;
    this.lifecycle++;
    this.polling = false;
    this.requests.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
    await this.pending;
  }
  /** Runs a fresh bounded verification recovery sweep (delegated to SharedService). */
  sweepVerificationRecovery() {
    if (this.delegated.sweepVerificationRecovery) {
      this.delegated.sweepVerificationRecovery();
      return;
    }
    this.delegated.observe();
  }
  private isSettledTerminalRun(
    run: SharedRunRecord,
    scope: SharedScopeRecord,
    queuedWebhooks: readonly SharedWebhookRecord[],
  ): boolean {
    const crewRun = this.store.getCrewRun(this.tenantId, run.runId);
    if (!crewRun || !['done', 'failed', 'stopped'].includes(crewRun.state)) return false;
    if (run.reconciliation?.blocked) return false;
    if (run.projectionState !== 'confirmed') return false;
    if (run.deliveryPr && !run.deliveryPr.mergedAt && !run.deliveryPr.closedAt) return false;
    // Persisted waits on closed peers still need refreshReady after execution settles.
    if (
      this.store
        .listCrossCrewDependencies(this.tenantId, scope.scopeId, {
          dependentRunId: run.runId,
          state: 'waiting',
        })
        .some((dependency) => {
          const upstream = this.store.getSharedRun(this.tenantId, dependency.upstreamRunId);
          return upstream?.deliveryPr?.closedAt && !upstream.deliveryPr.mergedAt;
        })
    )
      return false;
    const intents = run.projection?.intents ?? [];
    if (
      !intents.every(
        (intent) =>
          intent.state === 'confirmed' ||
          intent.state === 'blocked' ||
          (intent.kind === 'verification_alert' && intent.alertStatus === 'cleared'),
      )
    )
      return false;
    const dashboard = intents.find((intent) => intent.kind === 'dashboard');
    if (
      dashboard &&
      dashboard.state !== 'blocked' &&
      dashboard.desiredRevision < this.store.getCrewRevision(this.tenantId, run.runId)
    )
      return false;
    if (
      queuedWebhooks.some(
        (delivery) =>
          delivery.issue?.id === run.parentIssueId ||
          (run.projection !== undefined &&
            delivery.issue?.number === run.projection.parentIssueNumber &&
            delivery.repositoryIds.includes(scope.repositoryId)),
      )
    )
      return false;
    return true;
  }
  private automationFence(
    credentialFile: string,
    bearer: string,
    leader: () => void,
    lifecycle = this.lifecycle,
  ) {
    let credentialVerifiedThisTurn = false;
    let credentialResetQueued = true;
    queueMicrotask(() => {
      credentialVerifiedThisTurn = false;
      credentialResetQueued = false;
    });
    const verifyCredential = () => {
      if (credentialVerifiedThisTurn) return;
      try {
        if (readAutomationCredential(credentialFile) !== bearer) throw new Error();
      } catch {
        throw new PostboxError('UNAUTHENTICATED', 'automation credential changed');
      }
      credentialVerifiedThisTurn = true;
      if (!credentialResetQueued) {
        credentialResetQueued = true;
        queueMicrotask(() => {
          credentialVerifiedThisTurn = false;
          credentialResetQueued = false;
        });
      }
    };
    const fence = () => {
      if (!this.active || this.lifecycle !== lifecycle)
        throw new PostboxError('STALE_REVISION', 'reconciler stopped');
      verifyCredential();
      leader();
    };
    return { fence, verifyCredential };
  }
  private deferIntegration(
    integrationId: string,
    acquired: LeaseIdentity | undefined,
    error: unknown,
  ) {
    if (error instanceof PostboxError && ['CONFLICT', 'STALE_REVISION'].includes(error.code))
      return;
    this.store.transaction(() => {
      const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      if (
        !lease ||
        !acquired ||
        lease.holder !== acquired.holder ||
        lease.generation !== acquired.generation ||
        Date.parse(lease.expiresAt) > this.clock.now().getTime()
      )
        return;
      lease.retries = Math.min(16, lease.retries + 1);
      lease.lastError = error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE';
      lease.nextAttemptAt =
        error instanceof GitHubFailure && error.retryAt
          ? error.retryAt
          : new Date(
              this.clock.now().getTime() + Math.min(60000, 1000 * 2 ** Math.min(lease.retries, 6)),
            ).toISOString();
      this.store.putSharedReconcileLease(lease);
      logger.warn(
        {
          correlationId: 'reconcile-' + integrationId,
          integrationId,
          code: lease.lastError,
          retryAt: lease.nextAttemptAt,
          generation: lease.generation,
        },
        'shared automation deferred',
      );
    });
  }
  private metadataReferences(scope: SharedScopeRecord) {
    const references = new Map<
      number,
      { issueNumber: number; issueId?: string; createdAt: string }
    >();
    for (const run of this.store.listSharedRuns(this.tenantId)) {
      if (run.scopeId !== scope.scopeId || !run.projection) continue;
      const createdAt =
        this.store.getCrewRun(this.tenantId, run.runId)?.createdAt ?? scope.createdAt;
      const add = (issueNumber: number | undefined, issueId?: string) => {
        if (!issueNumber || !Number.isSafeInteger(issueNumber) || issueNumber < 1) return;
        const old = references.get(issueNumber);
        if (!old || createdAt < old.createdAt)
          references.set(issueNumber, { issueNumber, issueId, createdAt });
      };
      add(run.projection.parentIssueNumber, run.parentIssueId);
      for (const task of Object.values(run.projection.tasks)) add(task.issueNumber, task.issueId);
    }
    return [...references.values()];
  }
  private metadataRateLimited(integrationId: string): boolean {
    const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
    return Boolean(
      lease?.lastError === 'RATE_LIMITED' &&
      lease.nextAttemptAt &&
      Date.parse(lease.nextAttemptAt) > this.clock.now().getTime(),
    );
  }
  private async refreshIssueMetadata(
    credentialFile: string,
    integrations: Map<string, MetadataIntegration>,
  ) {
    const github = this.config.github;
    if (!github) return;
    const now = this.clock.now().toISOString();
    const candidates = new Map<
      string,
      MetadataAccess & { issueNumber: number; issueId?: string; dueAt: string }
    >();
    for (const [integrationId, integration] of integrations) {
      const { scopes } = integration;
      if (this.metadataRateLimited(integrationId)) continue;
      const retries = this.store.getSharedReconcileLease(
        this.tenantId,
        integrationId,
      )?.issueMetadataRetryAt;
      for (const access of scopes) {
        const { scope } = access;
        for (const reference of this.metadataReferences(scope)) {
          const key = { ...scope, tenantId: this.tenantId, issueNumber: reference.issueNumber };
          const identity = issueMetadataIdentity(key);
          const record = this.store.getIssueMetadata(key);
          const dueAt = record?.nextRefreshAt ?? reference.createdAt;
          if (retries?.[identity]) integration.metadataPending = true;
          if (dueAt > now || (retries?.[identity] && retries[identity]! > now)) continue;
          integration.metadataPending = true;
          const candidateKey = `${integrationId}:${identity}`;
          if (!candidates.has(candidateKey))
            candidates.set(candidateKey, { ...access, ...reference, dueAt });
        }
      }
    }
    // Allocate the shared budget only after comparing deadlines across all integrations.
    const ordered = [...candidates.values()].sort(
      (a, b) =>
        a.dueAt.localeCompare(b.dueAt) ||
        a.scope.integrationId.localeCompare(b.scope.integrationId) ||
        a.scope.installationId.localeCompare(b.scope.installationId) ||
        a.scope.repositoryId.localeCompare(b.scope.repositoryId) ||
        a.issueNumber - b.issueNumber,
    );
    let remaining = ISSUE_METADATA_REFRESH_BUDGET;
    for (const { scope, bearer, credentialId, permission, issueNumber, issueId } of ordered) {
      if (remaining <= 0) break;
      const integrationId = scope.integrationId;
      const integration = integrations.get(integrationId);
      if (!integration || this.metadataRateLimited(integrationId)) continue;
      const current = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      // Do not continue a pass after another leader has acquired this integration.
      if (
        current?.holder !== integration.lease.holder ||
        current.generation !== integration.lease.generation
      ) {
        integrations.delete(integrationId);
        continue;
      }
      let acquired: LeaseIdentity | undefined;
      try {
        // Reacquire only the selected integration. No idle leases are held while
        // earlier deadlines from other integrations are being serviced.
        await this.withLease(integrationId, async (leader) => {
          const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId)!;
          acquired = { holder: lease.holder, generation: lease.generation };
          if (lease.generation !== integration.lease.generation + 1)
            throw new PostboxError('STALE_REVISION', 'reconciliation leader changed');
          const { fence } = this.automationFence(credentialFile, bearer, leader);
          const authorize = () => {
            fence();
            const current = this.delegated.authorize(bearer, scope.scopeId, permission);
            if (current.credential.id !== credentialId || current.scope.revision !== scope.revision)
              throw new PostboxError('FORBIDDEN', 'delegated authority changed');
          };
          authorize();
          const observation = captureIssueMetadataObservation(
            this.store,
            this.tenantId,
            scope,
            issueNumber,
          );
          const identity = issueMetadataIdentity(observation.key);
          const currentTime = this.clock.now().toISOString();
          const retryAt = this.store.getSharedReconcileLease(this.tenantId, integrationId)
            ?.issueMetadataRetryAt?.[identity];
          // Another authorized read can refresh a later candidate while this pass awaits I/O.
          if (
            (observation.snapshot && observation.snapshot.nextRefreshAt > currentTime) ||
            (retryAt && retryAt > currentTime) ||
            this.metadataRateLimited(integrationId)
          )
            return;
          remaining--;
          try {
            const issue = await github.getIssue(scope, issueNumber);
            authorize();
            if (
              issue.number !== issueNumber ||
              (issueId && issue.id !== issueId) ||
              issue.pullRequest ||
              (issue.state !== 'open' && issue.state !== 'closed')
            )
              throw new GitHubIssueUnavailable();
            observeIssueMetadata(this.store, this.clock, scope, issue, observation);
            integration.metadataSucceeded = true;
          } catch (error) {
            // Never replace a display payload with an error. Missing references need a
            // persisted deadline too, and webhook hints must not bypass a retry wait.
            authorize();
            this.store.transaction(() => {
              authorize();
              const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId)!;
              if ((lease.issueMetadataObservedVersions?.[identity] ?? 0) > observation.version)
                return;
              const retryAt =
                error instanceof GitHubFailure && error.retryAt
                  ? error.retryAt
                  : new Date(this.clock.now().getTime() + 60_000).toISOString();
              (lease.issueMetadataRetryAt ??= {})[identity] = retryAt;
              const current = this.store.getIssueMetadata(observation.key);
              if (current && (lease.issueMetadataVersions?.[identity] ?? 0) === observation.version)
                this.store.putIssueMetadata({ ...current, nextRefreshAt: retryAt });
              this.store.putSharedReconcileLease(lease);
            });
            if (!(error instanceof GitHubIssueUnavailable)) throw error;
          }
        });
        integration.lease = acquired!;
      } catch (error) {
        this.deferIntegration(integrationId, acquired, error);
        integrations.delete(integrationId);
      }
    }
  }
  private async completeIntegration(
    credentialFile: string,
    integrationId: string,
    integration: MetadataIntegration,
  ) {
    // A budget skip or a per-issue retry wait is not evidence that metadata recovered.
    // Failure paths remove the integration before this final success boundary.
    if (
      (integration.metadataPending && !integration.metadataSucceeded) ||
      this.metadataRateLimited(integrationId)
    )
      return;
    const current = this.store.getSharedReconcileLease(this.tenantId, integrationId);
    if (
      current?.holder !== integration.lease.holder ||
      current.generation !== integration.lease.generation
    )
      return;
    let acquired: LeaseIdentity | undefined;
    try {
      await this.withLease(integrationId, async (leader) => {
        const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId)!;
        acquired = { holder: lease.holder, generation: lease.generation };
        if (lease.generation !== integration.lease.generation + 1)
          throw new PostboxError('STALE_REVISION', 'reconciliation leader changed');
        const { fence } = this.automationFence(
          credentialFile,
          integration.scopes[0]!.bearer,
          leader,
        );
        this.store.transaction(() => {
          fence();
          for (const { scope, bearer, credentialId, permission } of integration.scopes) {
            const current = this.delegated.authorize(bearer, scope.scopeId, permission);
            if (current.credential.id !== credentialId || current.scope.revision !== scope.revision)
              throw new PostboxError('FORBIDDEN', 'delegated authority changed');
          }
          const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId)!;
          const rateLimited =
            lease.lastError === 'RATE_LIMITED' &&
            lease.nextAttemptAt &&
            Date.parse(lease.nextAttemptAt) > this.clock.now().getTime();
          if (!rateLimited) {
            const hasUnseenWebhooks = this.store
              .listSharedWebhooks(this.tenantId, integrationId)
              .some(
                (delivery) =>
                  delivery.state === 'queued' &&
                  !integration.seenWebhookIds.has(delivery.deliveryId),
              );
            const changed = !integration.complete && lease.lastError !== 'CONFLICT';
            lease.retries = 0;
            lease.lastError = integration.complete ? undefined : 'CONFLICT';
            if (hasUnseenWebhooks) {
              delete lease.nextAttemptAt;
              this.requests.set(integrationId, Symbol());
            } else {
              lease.nextAttemptAt = new Date(this.clock.now().getTime() + 1000).toISOString();
            }
            if (changed)
              logger.warn(
                {
                  correlationId: 'reconcile-' + integrationId,
                  integrationId,
                  code: lease.lastError,
                  retryAt: lease.nextAttemptAt,
                },
                'shared automation pending configuration or incomplete discovery',
              );
          }
          this.store.putSharedReconcileLease(lease);
        });
      });
    } catch (error) {
      this.deferIntegration(integrationId, acquired, error);
    }
  }
  runOnce(): Promise<void> {
    if (this.pending) return this.pending;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
    let minDelay = 0;
    this.pending = this.runPass()
      .catch((error: unknown) => {
        // Failures before acquiring a lease have no durable retry deadline yet.
        minDelay = 1000;
        throw error;
      })
      .finally(() => {
        this.pending = undefined;
        this.scheduleNext(minDelay);
      });
    return this.pending;
  }
  private async runPass() {
    const lifecycle = this.lifecycle;
    this.delegated.observe();
    const credentialFile = this.config.automationCredentialFile;
    if (!credentialFile) {
      this.requests.clear();
      return;
    }
    const scopes = this.store.listSharedScopes(this.tenantId).filter((s) => s.enabled);
    const integrations = new Set(scopes.map((s) => s.integrationId));
    const requested = new Map(this.requests);
    for (const integrationId of requested.keys()) {
      if (!integrations.has(integrationId)) this.requests.delete(integrationId);
    }
    let budget = 16;
    const metadataIntegrations = new Map<string, MetadataIntegration>();
    for (const integrationId of integrations) {
      if (!this.polling && requested.size > 0 && !requested.has(integrationId)) continue;
      let acquired: LeaseIdentity | undefined;
      const metadataScopes: MetadataAccess[] = [];
      let complete = true;
      let seenWebhookIds = new Set<string>();
      const previous = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      if (
        previous?.nextAttemptAt &&
        Date.parse(previous.nextAttemptAt) > this.clock.now().getTime()
      )
        continue;
      try {
        await this.withLease(integrationId, async (leader) => {
          // A skipped pass must not consume the request. Arrivals after this snapshot
          // also need a subsequent pass, since its scope list is already captured.
          if (this.requests.get(integrationId) === requested.get(integrationId))
            this.requests.delete(integrationId);
          const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId)!;
          acquired = { holder: lease.holder, generation: lease.generation };
          let bearer: string;
          try {
            bearer = readAutomationCredential(credentialFile);
          } catch {
            throw new PostboxError('UNAUTHENTICATED', 'automation credential unavailable');
          }
          const { fence, verifyCredential } = this.automationFence(
            credentialFile,
            bearer,
            leader,
            lifecycle,
          );
          const allowed = scopes.filter((s) => s.integrationId === integrationId);
          const queuedWebhooks = this.store.listSharedWebhooks(this.tenantId, integrationId);
          seenWebhookIds = new Set(queuedWebhooks.map((delivery) => delivery.deliveryId));
          const consumedScopes = new Set<string>();
          let authorized = false;
          for (const scope of allowed) {
            let watch: ReturnType<DelegatedOperations['authorize']> | undefined;
            let project: ReturnType<DelegatedOperations['authorize']> | undefined;
            for (const permission of ['watch', 'reconcile'] as const) {
              try {
                const access = this.delegated.authorize(bearer, scope.scopeId, permission);
                if (permission === 'watch') watch = access;
                else project = access;
              } catch (error) {
                if (!(error instanceof PostboxError) || error.code !== 'FORBIDDEN') throw error;
              }
            }
            if (!watch && !project) {
              complete = false;
              continue;
            }
            authorized = true;
            const guard = (permission: 'watch' | 'reconcile', identity: SharedCredential) => () => {
              fence();
              const current = this.delegated.authorize(bearer, scope.scopeId, permission);
              if (
                current.credential.id !== identity.id ||
                current.scope.revision !== scope.revision
              )
                throw new PostboxError('FORBIDDEN', 'delegated authority changed');
            };
            metadataScopes.push({
              scope,
              bearer,
              credentialId: (project ?? watch!).credential.id,
              permission: project ? 'reconcile' : 'watch',
            });
            if (watch) {
              const authorize = guard('watch', watch.credential);
              const result = await this.discover(
                bearer,
                scope,
                watch.credential,
                authorize,
                budget,
                queuedWebhooks,
              );
              budget -= result.attempted;
              complete = complete && result.complete;
            } else complete = false;
            if (project) {
              const authorize = guard('reconcile', project.credential);
              const scopeRuns = this.store
                .listSharedRuns(this.tenantId)
                .filter((r) => r.scopeId === scope.scopeId)
                .sort((left, right) => {
                  const leftTerminal = ['done', 'failed', 'stopped'].includes(
                    this.store.getCrewRun(this.tenantId, left.runId)?.state ?? '',
                  );
                  const rightTerminal = ['done', 'failed', 'stopped'].includes(
                    this.store.getCrewRun(this.tenantId, right.runId)?.state ?? '',
                  );
                  return Number(leftTerminal) - Number(rightTerminal);
                });
              for (const run of scopeRuns) {
                authorize();
                if (this.isSettledTerminalRun(run, scope, queuedWebhooks)) continue;
                try {
                  await this.delegated.project(bearer, run.runId, authorize);
                } catch (error) {
                  if (
                    (error instanceof PostboxError &&
                      ['STALE_REVISION', 'FORBIDDEN', 'UNAUTHENTICATED', 'RATE_LIMITED'].includes(
                        error.code,
                      )) ||
                    (error instanceof GitHubFailure && error.code === 'RATE_LIMITED')
                  ) {
                    throw error;
                  }
                  complete = false;
                }
              }
              authorize();
              this.delegated.sweepVerificationRecovery?.();
            }
            if (
              watch &&
              this.store.getSharedReconcileLease(this.tenantId, integrationId)?.watch?.[
                scope.scopeId
              ]?.scanComplete
            )
              consumedScopes.add(scope.scopeId);
          }
          if (!authorized)
            throw new PostboxError('FORBIDDEN', 'delegated scope permissions required');
          verifyCredential();
          this.store.transaction(() => {
            fence();
            // Completed scans retain captured hints even while admissions wait on blockers.
            // Leave arrivals during this pass queued for the next discovery/projection pass.
            for (const delivery of queuedWebhooks) {
              if (
                !allowed
                  .filter(
                    (scope) =>
                      scope.installationId === delivery.installationId &&
                      delivery.repositoryIds.includes(scope.repositoryId),
                  )
                  .every((scope) => consumedScopes.has(scope.scopeId))
              )
                continue;
              const current = this.store.getSharedWebhook(
                this.tenantId,
                integrationId,
                delivery.deliveryId,
              );
              if (current?.state === 'queued') {
                current.state = 'processed';
                this.store.putSharedWebhook(current);
              }
            }
          });
        });
        metadataIntegrations.set(integrationId, {
          lease: acquired!,
          scopes: metadataScopes,
          complete,
          seenWebhookIds,
        });
      } catch (error) {
        this.deferIntegration(integrationId, acquired, error);
      }
    }
    await this.refreshIssueMetadata(credentialFile, metadataIntegrations);
    for (const [integrationId, integration] of metadataIntegrations)
      await this.completeIntegration(credentialFile, integrationId, integration);
  }
  private async blockersSatisfied(
    scope: SharedScopeRecord,
    parent: GitHubIssue,
    candidate: AdmissionCandidate,
    scanDependencies: () => Promise<{ issues: GitHubIssue[]; nextPage?: number }>,
    fence: () => void,
  ): Promise<boolean> {
    const github = this.config.github!;
    const numbers = declaredBlockers(parent.body);
    let dependencyIds: string[] = [];
    if (typeof github.relation === 'function') {
      try {
        dependencyIds = await github.relation(scope, parent.number, 'dependency');
      } catch (error) {
        if (
          !(error instanceof PostboxError) ||
          !['UNSUPPORTED_CAPABILITY', 'NOT_FOUND'].includes(error.code)
        )
          throw error;
      }
      fence();
    }
    const blockers = new Map<string, GitHubIssue>();
    const dependencyIdsSet = new Set(dependencyIds);
    const knownNumbers = new Map(candidate.dependencyIssues?.map(({ id, number }) => [id, number]));
    candidate.dependencyIssues = [...dependencyIdsSet].map((id) => ({
      id,
      number: knownNumbers.get(id),
    }));
    try {
      for (const number of numbers) {
        const issue = await this.readObservedIssue(scope, number, fence);
        fence();
        blockers.set(issue.id, issue);
      }
      // Persist only ID/number mappings; state must be observed again on every retry.
      for (const reference of candidate.dependencyIssues) {
        if (reference.number === undefined || blockers.has(reference.id)) continue;
        const issue = await this.readObservedIssue(scope, reference.number, fence);
        fence();
        if (issue.id === reference.id) blockers.set(issue.id, issue);
        else delete reference.number;
      }
      // Native relationships carry remote IDs. Share one bounded adapter chunk across
      // candidates and resume its cursor next pass instead of draining all continuations.
      const unresolved = new Set(dependencyIds.filter((id) => !blockers.has(id)));
      if (unresolved.size) {
        const chunk = await scanDependencies();
        fence();
        for (const issue of chunk.issues) {
          if (!unresolved.delete(issue.id)) continue;
          blockers.set(issue.id, issue);
        }
      }
      for (const reference of candidate.dependencyIssues) {
        const issue = blockers.get(reference.id);
        if (issue) reference.number = issue.number;
      }
      if (unresolved.size) return false;
    } catch (error) {
      // An unavailable blocker is not evidence that the candidate parent is unavailable.
      if (error instanceof GitHubIssueUnavailable) return false;
      throw error;
    }
    const runs = this.store
      .listSharedRuns(this.tenantId)
      .filter((r) => r.scopeId === scope.scopeId);
    for (const issue of blockers.values()) {
      if (issue.state !== 'closed') return false;
      if (
        runs.some(
          (run) =>
            (run.parentIssueId === issue.id ||
              run.projection?.parentIssueNumber === issue.number) &&
            (this.store.getCrewRun(this.tenantId, run.runId)?.state !== 'done' ||
              (run.deliveryPr && !run.deliveryPr.mergedAt && !run.deliveryPr.closedAt)),
        )
      )
        return false;
    }
    return true;
  }
  private async readObservedIssue(scope: SharedScopeRecord, number: number, fence: () => void) {
    fence();
    const observation = captureIssueMetadataObservation(this.store, this.tenantId, scope, number);
    const issue = await this.config.github!.getIssue(scope, number);
    fence();
    observeIssueMetadata(this.store, this.clock, scope, issue, observation);
    return issue;
  }
  private async discover(
    bearer: string,
    scope: SharedScopeRecord,
    credential: SharedCredential,
    fence: () => void,
    budget: number,
    queuedWebhooks: readonly SharedWebhookRecord[] = this.store.listSharedWebhooks(
      this.tenantId,
      scope.integrationId,
    ),
  ) {
    const github = this.config.github;
    if (!github) throw new PostboxError('UNSUPPORTED_CAPABILITY', 'GitHub integration unavailable');
    const scanIntervalMs = this.config.discoveryScanIntervalMs ?? 60_000;
    const lease = this.store.getSharedReconcileLease(this.tenantId, scope.integrationId)!;
    const old = lease.watch?.[scope.scopeId] as DiscoveryProgress | undefined;
    const progress: DiscoveryProgress =
      old?.scopeRevision === scope.revision &&
      old.credentialId === credential.id &&
      old.installationId === scope.installationId &&
      old.repositoryId === scope.repositoryId
        ? old
        : {
            scopeRevision: scope.revision,
            credentialId: credential.id,
            installationId: scope.installationId,
            repositoryId: scope.repositoryId,
            scanComplete: false,
            pending: [],
          };
    let savedRetries = new Map(
      progress.pending.map((candidate) => [candidate.input.requestId, candidate.retryAt]),
    );
    const save = () => {
      fence();
      this.store.transaction(() => {
        fence();
        const current = this.store.getSharedReconcileLease(this.tenantId, scope.integrationId)!;
        const currentCandidates = new Map(
          current.watch?.[scope.scopeId]?.pending.map((candidate) => [
            candidate.input.requestId,
            candidate,
          ]),
        );
        for (const candidate of progress.pending) {
          const persisted = currentCandidates.get(candidate.input.requestId);
          // Ingress can clear a stored deadline while this pass awaits GitHub. Preserve
          // that change rather than restoring the deadline from our older snapshot.
          if (savedRetries.get(candidate.input.requestId) && persisted && !persisted.retryAt)
            delete candidate.retryAt;
        }
        (current.watch ??= {})[scope.scopeId] = progress;
        this.store.putSharedReconcileLease(current);
        savedRetries = new Map(
          progress.pending.map((candidate) => [candidate.input.requestId, candidate.retryAt]),
        );
      });
    };
    const scopedHints = queuedWebhooks.filter(
      (d) =>
        d.installationId === scope.installationId && d.repositoryIds.includes(scope.repositoryId),
    );
    const appliedHints = new Set(progress.appliedHints);
    const hints = scopedHints.filter((hint) => !appliedHints.has(hint.deliveryId));
    // A hint arriving during a previous evaluation may predate its newly saved deadline.
    if (
      hints.some(
        (hint) =>
          (hint.event === 'issues' && hint.action === 'closed') ||
          hint.event === 'issue_dependencies',
      )
    )
      for (const candidate of progress.pending) delete candidate.retryAt;
    const mapped = (id: string) =>
      this.store.listSharedRuns(this.tenantId).find((r) => {
        const policy = this.store.getSharedScope(this.tenantId, r.scopeId);
        return (
          r.parentIssueId === id &&
          policy?.installationId === scope.installationId &&
          policy.repositoryId === scope.repositoryId
        );
      });
    const add = (id: string, number: number) => {
      if (mapped(id) || progress.pending.some((p) => p.input.parentIssueId === id)) return;
      const key =
        'watch-' +
        createHash('sha256')
          .update(
            canonicalCrewPayload({
              collaborationId: this.config.collaborationId,
              scopeId: scope.scopeId,
              scopeRevision: scope.revision,
              installationId: scope.installationId,
              repositoryId: scope.repositoryId,
              parentIssueId: id,
              parentIssueNumber: number,
            }),
          )
          .digest('hex');
      progress.pending.push({
        input: {
          contractVersion: '1.0',
          scopeId: scope.scopeId,
          parentIssueId: id,
          parentIssueNumber: number,
          requestId: key,
          correlationId: key,
        },
      });
    };
    const scanIdentity = scope.scopeId + ':' + scope.revision + ':' + credential.id;
    const due =
      !progress.pending.some((candidate) => !candidate.retryAt) &&
      (!this.initialScans.has(scanIdentity) ||
        !progress.scanComplete ||
        hints.length > 0 ||
        !progress.nextScanAt ||
        Date.parse(progress.nextScanAt) <= this.clock.now().getTime());
    let scanError: unknown;
    if (due) {
      fence();
      try {
        await github.verifyRepository(scope);
        fence();
        const firstPage = progress.nextPage ?? 1;
        const observations = captureIssueMetadataBatch(this.store, this.tenantId, scope);
        const chunk =
          typeof github.scanEligibleIssues === 'function'
            ? await github.scanEligibleIssues(scope, scope.eligibleLabel, firstPage, fence)
            : await github.scanIssues(scope, firstPage, fence);
        fence();
        this.initialScans.add(scanIdentity);
        for (const issue of chunk.issues)
          observeIssueMetadata(this.store, this.clock, scope, issue, observations(issue.number));
        if (firstPage === 1) delete progress.configurationConflict;
        for (const issue of chunk.issues)
          if (
            !issue.pullRequest &&
            issue.state === 'open' &&
            issue.labels.includes(scope.eligibleLabel)
          )
            add(issue.id, issue.number);
        progress.scanComplete = chunk.nextPage === undefined;
        if (chunk.nextPage === undefined) {
          delete progress.nextPage;
          progress.nextScanAt = new Date(this.clock.now().getTime() + scanIntervalMs).toISOString();
        } else {
          progress.nextPage = chunk.nextPage;
          delete progress.nextScanAt;
        }
        delete progress.lastError;
      } catch (error) {
        progress.scanComplete = false;
        progress.lastError = error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE';
        scanError = error;
      }
      save();
    }
    // A signed positive hint can be independently revalidated even when a full scan is partial.
    for (const hint of hints) if (hint.issue) add(hint.issue.id, hint.issue.number);
    // Keep only the captured queued deliveries, including those retained for another scope.
    // Arrivals during this evaluation are still unseen and will wake the next pass.
    progress.appliedHints = scopedHints.map((hint) => hint.deliveryId);
    progress.pending.sort((a, b) => a.input.parentIssueNumber - b.input.parentIssueNumber);
    save();
    let dependencyChunk: { issues: GitHubIssue[]; nextPage?: number } | undefined;
    const scanDependencies = async () => {
      if (!dependencyChunk) {
        const observations = captureIssueMetadataBatch(this.store, this.tenantId, scope);
        dependencyChunk = await github.scanIssues(scope, progress.dependencyNextPage ?? 1, fence);
        fence();
        for (const issue of dependencyChunk.issues)
          observeIssueMetadata(this.store, this.clock, scope, issue, observations(issue.number));
        progress.dependencyNextPage = dependencyChunk.nextPage;
        const numbers = new Map(dependencyChunk.issues.map(({ id, number }) => [id, number]));
        // Staggered retry deadlines must not make a candidate miss every useful page.
        // Retain matching numbers even for candidates that will be evaluated later.
        for (const candidate of progress.pending) {
          for (const reference of candidate.dependencyIssues ?? []) {
            const number = numbers.get(reference.id);
            if (number !== undefined) reference.number = number;
          }
        }
      }
      return dependencyChunk;
    };
    let attempted = 0;
    for (const candidate of [...progress.pending]) {
      if (attempted >= budget) break;
      fence();
      if (candidate.retryAt && Date.parse(candidate.retryAt) > this.clock.now().getTime()) continue;
      const uncertain = Boolean(candidate.admissionStarted || candidate.lastError);
      if (mapped(candidate.input.parentIssueId) && !uncertain) {
        progress.pending = progress.pending.filter((p) => p !== candidate);
        save();
        continue;
      }
      try {
        // An unavailable listed parent is scoped separately from global App/auth failures.
        const parent = await this.readObservedIssue(
          scope,
          candidate.input.parentIssueNumber,
          fence,
        );
        fence();
        if (!(await this.blockersSatisfied(scope, parent, candidate, scanDependencies, fence))) {
          candidate.retryAt = new Date(this.clock.now().getTime() + scanIntervalMs).toISOString();
          save();
          continue;
        }
        fence();
        attempted++;
        candidate.admissionStarted = true;
        delete candidate.retryAt;
        save();
        await this.delegated.admit(bearer, candidate.input, scope.revision, fence);
        fence();
        progress.pending = progress.pending.filter((p) => p !== candidate);
        save();
      } catch (error) {
        // Current authority and the leader fence still govern every diagnostic write.
        fence();
        candidate.lastError = error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE';
        progress.lastError = candidate.lastError;
        if (
          error instanceof GitHubIssueUnavailable ||
          error instanceof AutomaticParentIneligible ||
          error instanceof AutomaticAdmissionConflict
        ) {
          // A previous unknown call can have committed. Keep its exact envelope even if the
          // parent is now unavailable; isolate it so unrelated candidates can still progress.
          const retained =
            uncertain ||
            Boolean(mapped(candidate.input.parentIssueId)) ||
            Boolean(
              this.store.getSharedRequest(
                this.tenantId,
                credential.id,
                'admit',
                candidate.input.requestId,
              ),
            );
          if (error instanceof AutomaticAdmissionConflict)
            progress.configurationConflict = { input: candidate.input, lastError: 'CONFLICT' };
          else
            progress.unavailable = {
              input: candidate.input,
              observedAt: this.clock.now().toISOString(),
              lastError: error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'FORBIDDEN',
              retained,
            };
          if (retained)
            candidate.retryAt = new Date(this.clock.now().getTime() + 60000).toISOString();
          else progress.pending = progress.pending.filter((p) => p !== candidate);
          save();
          continue;
        }
        // Unknown results, global authentication failures, rate limits and fencing errors
        // preserve the complete envelope and retain the integration's existing backoff.
        save();
        throw error;
      }
    }
    if (progress.scanComplete && !progress.pending.some((candidate) => !candidate.retryAt)) {
      if (!progress.nextScanAt) {
        progress.nextScanAt = new Date(this.clock.now().getTime() + scanIntervalMs).toISOString();
      }
      if (!progress.configurationConflict && !progress.unavailable) delete progress.lastError;
      save();
    }
    if (
      scanError &&
      (!hints.some((h) => h.issue) ||
        (scanError instanceof GitHubFailure && scanError.code === 'RATE_LIMITED'))
    )
      throw scanError;
    return {
      attempted,
      complete:
        progress.scanComplete && !progress.pending.length && !progress.configurationConflict,
    };
  }
  ingest(
    integrationId: string,
    deliveryId: unknown,
    event: unknown,
    signature: unknown,
    raw: Buffer,
    correlationId?: string,
  ) {
    if (raw.length > 1024 * 1024) throw new PostboxError('BAD_REQUEST', 'webhook body too large');
    const secret = this.config.webhookSecret;
    if (!secret || secret.length === 0 || secret.length > 8192)
      throw new PostboxError('EXTERNAL_UNAVAILABLE', 'webhook integration unavailable');
    if (
      typeof signature !== 'string' ||
      !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature.slice(7), 'hex'),
        createHmac('sha256', secret).update(raw).digest(),
      )
    )
      throw new PostboxError('UNAUTHENTICATED', 'invalid webhook signature');
    if (
      !Value.Check(idSchema, integrationId) ||
      !Value.Check(idSchema, deliveryId) ||
      typeof event !== 'string' ||
      ![
        'issues',
        'issue_comment',
        'installation',
        'installation_repositories',
        'sub_issues',
        'issue_dependencies',
      ].includes(event)
    )
      throw new PostboxError('BAD_REQUEST', 'invalid webhook envelope');
    let body: Record<string, unknown> | undefined;
    try {
      body = object(JSON.parse(raw.toString('utf8')));
    } catch {
      /* sanitized below */
    }
    const installationId = remoteId(object(body?.installation)?.id);
    if (
      !body ||
      !installationId ||
      typeof body.action !== 'string' ||
      !/^[a-z_]{1,128}$/.test(body.action)
    )
      throw new PostboxError('BAD_REQUEST', 'invalid webhook event');
    const scopes = this.store
      .listSharedScopes(this.tenantId)
      .filter((s) => s.integrationId === integrationId && s.enabled);
    const repository = object(body.repository);
    const repositoryId = remoteId(repository?.id);
    if ((!event.startsWith('installation') && !repositoryId) || (repository && !repositoryId))
      throw new PostboxError('BAD_REQUEST', 'invalid webhook repository');
    const bound = scopes.filter(
      (s) =>
        s.installationId === installationId && (!repositoryId || s.repositoryId === repositoryId),
    );
    if (
      !bound.length ||
      (repository?.full_name !== undefined &&
        !bound.some((s) => repository.full_name === `${s.owner}/${s.repository}`))
    )
      throw new PostboxError('FORBIDDEN', 'webhook outside configured scope');
    const digest = createHash('sha256').update(raw).digest('hex');
    const result = this.store.transaction<{
      deliveryId: string;
      state: 'queued' | 'duplicate' | 'conflict';
    }>(() => {
      const current = this.store
        .listSharedScopes(this.tenantId)
        .filter((s) => bound.some((b) => b.scopeId === s.scopeId) && s.enabled);
      if (!current.length) throw new PostboxError('FORBIDDEN', 'webhook authority changed');
      const previous = this.store.getSharedWebhook(
        this.tenantId,
        integrationId,
        deliveryId as string,
      );
      if (previous) {
        if (previous.digest !== digest || previous.event !== event) {
          previous.conflicts = [
            ...(previous.conflicts ?? []).slice(-31),
            {
              digest,
              event,
              receivedAt: this.clock.now().toISOString(),
              ...(correlationId ? { correlationId } : {}),
            },
          ];
          this.store.putSharedWebhook(previous);
          return { deliveryId: deliveryId as string, state: 'conflict' };
        }
        return { deliveryId: deliveryId as string, state: 'duplicate' };
      }
      const issue = object(body.issue);
      const issueId = remoteId(issue?.id);
      const issueNumber = issue?.number;
      this.store.putSharedWebhook({
        tenantId: this.tenantId,
        integrationId,
        deliveryId: deliveryId as string,
        digest,
        event,
        action: body.action as string,
        installationId,
        repositoryIds: [...new Set(current.map((s) => s.repositoryId))],
        receivedAt: this.clock.now().toISOString(),
        state: 'queued',
        ...(issue &&
        issueId &&
        typeof issueNumber === 'number' &&
        Number.isSafeInteger(issueNumber) &&
        issueNumber > 0
          ? {
              issue: { id: issueId, number: issueNumber },
              ...questionWebhookHints(event, body, issue),
            }
          : {}),
        ...(correlationId ? { correlationId } : {}),
      });
      if (
        issueId &&
        typeof issueNumber === 'number' &&
        Number.isSafeInteger(issueNumber) &&
        issueNumber > 0
      ) {
        const now = this.clock.now().toISOString();
        const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId) ?? {
          tenantId: this.tenantId,
          integrationId,
          holder: newId(),
          generation: 0,
          expiresAt: now,
          retries: 0,
        };
        let invalidated = false;
        for (const scope of current) {
          const key = { ...scope, tenantId: this.tenantId, issueNumber };
          const identity = issueMetadataIdentity(key);
          // Several scopes can refer to the same repository issue.
          if (current.find((candidate) => candidate.repositoryId === scope.repositoryId) !== scope)
            continue;
          const metadata = this.store.getIssueMetadata(key);
          const referenced = current.some(
            (candidate) =>
              candidate.repositoryId === scope.repositoryId &&
              this.metadataReferences(candidate).some(
                (reference) =>
                  reference.issueNumber === issueNumber &&
                  (!reference.issueId || reference.issueId === issueId),
              ),
          );
          if (metadata?.issueId !== issueId && !referenced) continue;
          // Hints only invalidate scheduling; their payload can predate an API read.
          if (metadata?.issueId === issueId)
            this.store.putIssueMetadata({ ...metadata, nextRefreshAt: now });
          (lease.issueMetadataVersions ??= {})[identity] =
            (lease.issueMetadataVersions[identity] ?? 0) + 1;
          invalidated = true;
        }
        if (invalidated) this.store.putSharedReconcileLease(lease);
      }
      if ((event === 'issues' && body.action === 'closed') || event === 'issue_dependencies') {
        const lease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
        if (lease) {
          for (const progress of Object.values(lease.watch ?? {})) {
            if (
              progress.installationId === installationId &&
              progress.repositoryId === repositoryId
            )
              for (const candidate of progress.pending) delete candidate.retryAt;
          }
          this.store.putSharedReconcileLease(lease);
        }
      }
      const existingLease = this.store.getSharedReconcileLease(this.tenantId, integrationId);
      if (
        existingLease &&
        existingLease.retries === 0 &&
        existingLease.lastError !== 'RATE_LIMITED' &&
        existingLease.nextAttemptAt
      ) {
        delete existingLease.nextAttemptAt;
        this.store.putSharedReconcileLease(existingLease);
      }
      return { deliveryId: deliveryId as string, state: 'queued' };
    });
    if (result.state === 'conflict') throw new PostboxError('CONFLICT', 'webhook delivery changed');
    if (result.state === 'queued') this.requests.set(integrationId, Symbol());
    this.start();
    if (!this.pending) this.schedule(0);
    return result;
  }
}
