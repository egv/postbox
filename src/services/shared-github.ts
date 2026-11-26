import { createHash } from 'node:crypto';
import { GitHubFailure, type GitHubClient } from '../adapters/github';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type { Clock } from '../domain/clock';
import type { SharedRunRecord, SharedScopeRecord, SharedProjectionIntent } from '../domain/shared';
import { canonicalCrewPayload, type Store } from '../store/store';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const escapeMarkdown = (value: string) => value.replace(/[\\`*_{}[\]()#+.!|<>@]/g, '\\$&');

/** Durable explicit P1 projection. It never starts another scheduler or treats
 * remote issue/comment state as task acceptance. All I/O is outside store txs. */
export class SharedGitHubProjector {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly github: GitHubClient,
    private readonly tenantId: string,
  ) {}
  async reconcile(
    runId: string,
    authorize: () => void,
    render: (metadata: SharedRunRecord, scope: SharedScopeRecord) => string,
  ) {
    const load = () => {
      const metadata = this.store.getSharedRun(this.tenantId, runId);
      if (!metadata?.projection) throw new PostboxError('NOT_FOUND', 'projection not found');
      const scope = this.store.getSharedScope(this.tenantId, metadata.scopeId)!;
      return { metadata, scope, projection: metadata.projection };
    };
    authorize();
    const initial = load();
    const parent = await this.github.getIssue(initial.scope, initial.projection.parentIssueNumber);
    authorize();
    if (
      parent.id !== initial.metadata.parentIssueId ||
      parent.pullRequest ||
      !parent.labels.includes(initial.scope.eligibleLabel)
    )
      throw new PostboxError('FORBIDDEN', 'parent no longer opted in');
    this.store.transaction(() => {
      authorize();
      const { metadata, scope, projection } = load();
      const body = render(metadata, scope);
      let dashboard = projection.intents.find((i) => i.kind === 'dashboard');
      if (!dashboard) {
        dashboard = {
          key: 'dashboard',
          kind: 'dashboard',
          marker: `<!-- postbox:${this.tenantId}:${runId}:dashboard -->`,
          state: 'pending',
          generation: 0,
          retries: 0,
          desiredRevision: 0,
          payloadHash: digest(''),
        };
        projection.intents.push(dashboard);
      }
      const hash = digest(canonicalCrewPayload({ body: dashboard.marker + '\n' + body }));
      if (
        dashboard.payloadHash !== hash &&
        dashboard.state !== 'blocked' &&
        (dashboard.remoteId || !['sending', 'uncertain'].includes(dashboard.state))
      ) {
        dashboard.body = body;
        dashboard.payloadHash = hash;
        dashboard.desiredRevision = this.store.getCrewRevision(this.tenantId, runId);
        dashboard.state = 'pending';
      }
      this.store.putSharedRun(metadata);
    });
    // Object order is stable: issue identities precede relationships/dashboard.
    const keys = load().projection.intents.map((i) => i.key);
    for (const key of keys) {
      const acquired = this.store.transaction(() => {
        authorize();
        const { metadata, scope, projection } = load();
        const intent = projection.intents.find((i) => i.key === key)!;
        if (intent.kind === 'dashboard') {
          const body = render(metadata, scope);
          const hash = digest(canonicalCrewPayload({ body: intent.marker + '\n' + body }));
          if (
            intent.payloadHash !== hash &&
            intent.state !== 'blocked' &&
            (intent.remoteId || !['sending', 'uncertain'].includes(intent.state))
          ) {
            intent.body = body;
            intent.payloadHash = hash;
            intent.desiredRevision = this.store.getCrewRevision(this.tenantId, runId);
            intent.state = 'pending';
          }
        }
        if (
          (intent.state === 'confirmed' && intent.kind !== 'dashboard') ||
          intent.state === 'blocked' ||
          (intent.nextAttemptAt && Date.parse(intent.nextAttemptAt) > this.clock.now().getTime())
        )
          return undefined;
        const wasUnknown = intent.state === 'uncertain' || intent.state === 'sending';
        // Unknown creates retain their identity and can only be read back.
        // A known dashboard is an idempotent update: fence its previous sender
        // with a fresh durable generation, and verify even a confirmed remote.
        const replace = !wasUnknown || (intent.kind === 'dashboard' && !!intent.remoteId);
        const owner = replace ? newId() : (intent.owner ?? newId());
        intent.owner = owner;
        if (replace) {
          if (intent.generation > 0) intent.retries++;
          intent.generation++;
          intent.state = 'sending';
        }
        this.store.putSharedRun(metadata);
        return { intent: structuredClone(intent), owner, wasUnknown };
      });
      if (!acquired) continue;
      let wrote = false;
      const authorizeWrite = () => {
        this.store.transaction(() => {
          authorize();
          const current = load();
          const saved = current.projection.intents.find((i) => i.key === key)!;
          if (
            saved.owner !== acquired.owner ||
            saved.generation !== acquired.intent.generation ||
            saved.desiredRevision !== acquired.intent.desiredRevision ||
            saved.payloadHash !== acquired.intent.payloadHash ||
            saved.remoteId !== acquired.intent.remoteId ||
            ['confirmed', 'blocked'].includes(saved.state)
          )
            throw new PostboxError('STALE_REVISION', 'projection write superseded');
          wrote = true;
        });
      };
      const staleWrite = (saved: SharedProjectionIntent) => {
        // A dispatched request can reach GitHub after a newer write. Preserve
        // the current desired payload/generation, but never leave it confirmed
        // by an older sender. The next explicit reconcile verifies and repairs
        // the known comment, including after a coordinator restart.
        if (wrote && saved.kind === 'dashboard' && saved.state !== 'blocked') {
          saved.state = 'uncertain';
          saved.lastError = 'STALE_REVISION';
        }
      };
      try {
        authorize();
        const { metadata, scope, projection } = load();
        const { intent, wasUnknown } = acquired;
        const mapping = intent.taskId ? projection.tasks[intent.taskId] : undefined;
        let remoteId: string | undefined;
        let issueNumber: number | undefined;
        if (intent.kind === 'issue') {
          if (mapping!.issueId) {
            remoteId = mapping!.issueId;
            issueNumber = mapping!.issueNumber;
          } else {
            const matches = (await this.github.listIssues(scope)).filter(
              (i) => i.appCreator && i.body.includes(intent.marker) && !i.pullRequest,
            );
            if (matches.length > 1)
              throw new PostboxError('CONFLICT', 'multiple App projection markers');
            let issue = matches[0];
            if (!issue) {
              if (wasUnknown)
                throw new PostboxError('UNCERTAIN', 'unknown issue create has no unique readback');
              if (
                !intent.title ||
                !intent.body ||
                digest(canonicalCrewPayload({ title: intent.title, body: intent.body })) !==
                  intent.payloadHash
              )
                throw new PostboxError('CONFLICT', 'projection payload changed');
              authorize();
              issue = await this.github.createIssue(
                scope,
                intent.title,
                intent.body,
                authorizeWrite,
              );
            }
            if (!issue.appCreator || !issue.body.includes(intent.marker) || issue.pullRequest)
              throw new PostboxError('UNCERTAIN', 'unverified created issue');
            remoteId = issue.id;
            issueNumber = issue.number;
          }
        } else if (intent.kind === 'child' || intent.kind === 'dependency') {
          const target =
            intent.kind === 'child'
              ? { issueId: metadata.parentIssueId, issueNumber: projection.parentIssueNumber }
              : mapping;
          const required =
            intent.kind === 'child' ? mapping : projection.tasks[intent.dependencyId!];
          if (!target?.issueNumber || !required?.issueId)
            throw new PostboxError('DEPENDENCY_BLOCKED', 'projection identity pending');
          if (intent.kind === 'child') {
            const existingParent = await this.github.parent(scope, required.issueNumber!);
            if (existingParent && existingParent.id !== metadata.parentIssueId)
              throw new PostboxError('CONFLICT', 'issue already has another parent');
          }
          const listed = await this.github.relation(scope, target.issueNumber, intent.kind);
          if (!listed.includes(required.issueId)) {
            if (wasUnknown)
              throw new PostboxError('UNCERTAIN', 'unknown relationship awaiting readback');
            this.store.transaction(() => {
              authorize();
              const current = load();
              const saved = current.projection.intents.find((i) => i.key === key)!;
              if (saved.owner !== acquired.owner || saved.generation !== acquired.intent.generation)
                throw new PostboxError('STALE_REVISION', 'projection generation changed');
              saved.payloadHash = digest(
                canonicalCrewPayload(
                  intent.kind === 'child'
                    ? { sub_issue_id: required.issueId }
                    : { issue_id: required.issueId },
                ),
              );
              intent.payloadHash = saved.payloadHash;
              this.store.putSharedRun(current.metadata);
            });
            authorize();
            await this.github.relation(
              scope,
              target.issueNumber,
              intent.kind,
              required.issueId,
              authorizeWrite,
            );
          }
          remoteId = required.issueId;
        } else {
          let comment;
          if (intent.remoteId) {
            comment = await this.github.getComment(scope, intent.remoteId);
            if (!comment.appCreator || !comment.body.startsWith(intent.marker))
              throw new PostboxError('CONFLICT', 'dashboard ownership changed');
          } else {
            const matches = (
              await this.github.comments(scope, projection.parentIssueNumber)
            ).filter((c) => c.appCreator && c.body.startsWith(intent.marker));
            if (matches.length > 1)
              throw new PostboxError('CONFLICT', 'multiple dashboard markers');
            comment = matches[0];
          }
          if (comment && !intent.remoteId) {
            const verifiedId = comment.id;
            this.store.transaction(() => {
              authorize();
              const current = load();
              const saved = current.projection.intents.find((i) => i.key === key)!;
              if (
                saved.owner !== acquired.owner ||
                saved.generation !== intent.generation ||
                saved.desiredRevision !== intent.desiredRevision ||
                saved.payloadHash !== intent.payloadHash ||
                saved.remoteId
              )
                throw new PostboxError('STALE_REVISION', 'dashboard readback superseded');
              // Verified identity permits idempotent PATCH, never another
              // create. Its fresh owner fences other observers/live senders.
              saved.remoteId = verifiedId;
              saved.owner = newId();
              saved.generation++;
              saved.state = 'sending';
              acquired.owner = saved.owner;
              Object.assign(intent, saved);
              this.store.putSharedRun(current.metadata);
            });
          }
          const body = intent.marker + '\n' + intent.body;
          if (!comment) {
            if (wasUnknown)
              throw new PostboxError('UNCERTAIN', 'unknown dashboard create awaiting readback');
            authorize();
            comment = await this.github.writeComment(
              scope,
              projection.parentIssueNumber,
              body,
              undefined,
              authorizeWrite,
            );
          } else if (comment.body !== body) {
            authorize();
            comment = await this.github.writeComment(
              scope,
              projection.parentIssueNumber,
              body,
              comment.id,
              authorizeWrite,
            );
          }
          if (!comment.appCreator || !comment.body.startsWith(intent.marker))
            throw new PostboxError('UNCERTAIN', 'unverified dashboard response');
          remoteId = comment.id;
        }
        this.store.transaction(() => {
          authorize();
          const current = load();
          const saved = current.projection.intents.find((i) => i.key === key)!;
          if (
            saved.owner !== acquired.owner ||
            saved.generation !== acquired.intent.generation ||
            saved.desiredRevision !== acquired.intent.desiredRevision ||
            saved.payloadHash !== acquired.intent.payloadHash
          ) {
            staleWrite(saved);
            this.store.putSharedRun(current.metadata);
            return;
          }
          saved.state = 'confirmed';
          saved.remoteId = remoteId;
          delete saved.lastError;
          delete saved.nextAttemptAt;
          if (intent.kind === 'issue') {
            current.projection.tasks[intent.taskId!]!.issueId = remoteId;
            current.projection.tasks[intent.taskId!]!.issueNumber = issueNumber;
          }
          if (intent.kind === 'dashboard') current.metadata.dashboardCommentId = remoteId;
          this.store.putSharedRun(current.metadata);
        });
      } catch (error) {
        if (error instanceof PostboxError && error.code === 'STALE_REVISION') {
          // An expired leader's dispatched PATCH can land after a newer leader.
          // Retain that observation without confirming or replacing its desired source.
          this.store.transaction(() => {
            const current = load();
            const saved = current.projection.intents.find((i) => i.key === key)!;
            staleWrite(saved);
            if (wrote && saved.kind === 'dashboard') current.metadata.projectionState = 'uncertain';
            this.store.putSharedRun(current.metadata);
          });
          throw error;
        }
        this.store.transaction(() => {
          authorize();
          const current = load();
          const saved = current.projection.intents.find((i) => i.key === key)!;
          if (saved.owner !== acquired.owner || saved.generation !== acquired.intent.generation) {
            staleWrite(saved);
            this.store.putSharedRun(current.metadata);
            return;
          }
          if (saved.state === 'confirmed') return;
          const code = error instanceof PostboxError ? error.code : 'EXTERNAL_UNAVAILABLE';
          saved.lastError = code;
          if (error instanceof GitHubFailure && error.code === 'RATE_LIMITED') {
            saved.state = acquired.wasUnknown ? 'uncertain' : 'pending';
            saved.nextAttemptAt = error.retryAt;
            const lease = this.store.getSharedReconcileLease(
              this.tenantId,
              current.scope.integrationId,
            );
            if (lease) {
              lease.lastError = 'RATE_LIMITED';
              lease.nextAttemptAt =
                error.retryAt ?? new Date(this.clock.now().getTime() + 1000).toISOString();
              this.store.putSharedReconcileLease(lease);
            }
          } else if (
            ['FORBIDDEN', 'CONFLICT', 'UNSUPPORTED_CAPABILITY', 'NOT_FOUND'].includes(code)
          )
            saved.state = 'blocked';
          else if (wrote || acquired.wasUnknown) saved.state = 'uncertain';
          else saved.state = 'pending';
          this.store.putSharedRun(current.metadata);
        });
        if (error instanceof GitHubFailure && error.code === 'RATE_LIMITED') break;
      }
    }
    return this.store.transaction(() => {
      authorize();
      const { metadata, projection } = load();
      const count = (state: SharedProjectionIntent['state']) =>
        projection.intents.filter((i) => i.state === state).length;
      const uncertain = count('uncertain') + count('sending');
      const blocked =
        count('blocked') + Object.keys(metadata.reconciliation?.decisions ?? {}).length;
      const pending = count('pending');
      metadata.projectionState = blocked
        ? 'blocked'
        : uncertain
          ? 'uncertain'
          : pending
            ? 'pending'
            : 'confirmed';
      this.store.putSharedRun(metadata);
      return {
        runId,
        revision: this.store.getCrewRevision(this.tenantId, runId),
        confirmed: count('confirmed'),
        pending,
        uncertain,
        blocked,
      };
    });
  }
}
