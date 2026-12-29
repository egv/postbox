import type { GitHubIssue } from '../adapters/github';
import type { Clock } from '../domain/clock';
import {
  MAX_ISSUE_BODY_EXCERPT_LENGTH,
  MAX_ISSUE_TITLE_LENGTH,
  type IssueMetadataKey,
  type IssueMetadataRecord,
} from '../domain/issue-metadata';
import type { SharedScopeRecord } from '../domain/shared';
import { canonicalCrewPayload, type Store } from '../store/store';

/** Display observations expire independently of admission and eligibility reads. */
export const ISSUE_METADATA_TTL_MS = 5 * 60_000;
const MAX_LABELS = 100;
const MAX_LABEL_LENGTH = 128;

type MetadataScope = Pick<SharedScopeRecord, 'integrationId' | 'installationId' | 'repositoryId'>;

export interface IssueMetadataObservation {
  key: IssueMetadataKey;
  version: number;
  /** Single-resource reads also fence against writes made without a reconcile lease. */
  snapshot?: IssueMetadataRecord;
  batch?: boolean;
}

export function issueMetadataIdentity(
  key: Pick<IssueMetadataKey, 'installationId' | 'repositoryId' | 'issueNumber'>,
): string {
  return `${key.installationId}:${key.repositoryId}:${key.issueNumber}`;
}

function metadataKey(
  tenantId: string,
  scope: MetadataScope,
  issueNumber: number,
): IssueMetadataKey {
  return {
    tenantId,
    integrationId: scope.integrationId,
    installationId: scope.installationId,
    repositoryId: scope.repositoryId,
    issueNumber,
  };
}

/** Capture before awaiting a remote read, then observe only after its authorization fence. */
export function captureIssueMetadataObservation(
  store: Store,
  tenantId: string,
  scope: MetadataScope,
  issueNumber: number,
): IssueMetadataObservation {
  const key = metadataKey(tenantId, scope, issueNumber);
  return {
    key,
    version:
      store.getSharedReconcileLease(tenantId, scope.integrationId)?.issueMetadataVersions?.[
        issueMetadataIdentity(key)
      ] ?? 0,
    snapshot: store.getIssueMetadata(key),
  };
}

/** Discovery is leased; capture its generations before issue numbers arrive in a page. */
export function captureIssueMetadataBatch(
  store: Store,
  tenantId: string,
  scope: MetadataScope,
): (issueNumber: number) => IssueMetadataObservation {
  const versions = {
    ...store.getSharedReconcileLease(tenantId, scope.integrationId)?.issueMetadataVersions,
  };
  return (issueNumber) => {
    const key = metadataKey(tenantId, scope, issueNumber);
    return { key, version: versions[issueMetadataIdentity(key)] ?? 0, batch: true };
  };
}

function boundedText(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

/** Store bounded display data only; callers continue using the fresh issue for authority. */
export function observeIssueMetadata(
  store: Store,
  clock: Clock,
  scope: MetadataScope,
  issue: GitHubIssue,
  observation: IssueMetadataObservation,
): boolean {
  const { key } = observation;
  if (
    key.integrationId !== scope.integrationId ||
    key.installationId !== scope.installationId ||
    key.repositoryId !== scope.repositoryId ||
    issue.number !== key.issueNumber ||
    !Number.isSafeInteger(issue.number) ||
    issue.number <= 0 ||
    !issue.id ||
    issue.pullRequest ||
    (issue.state !== 'open' && issue.state !== 'closed')
  )
    return false;
  const state = issue.state;
  return store.transaction(() => {
    const lease = store.getSharedReconcileLease(key.tenantId, key.integrationId);
    const id = issueMetadataIdentity(key);
    if ((lease?.issueMetadataVersions?.[id] ?? 0) !== observation.version) return false;
    if (
      !observation.batch &&
      canonicalCrewPayload(store.getIssueMetadata(key) ?? null) !==
        canonicalCrewPayload(observation.snapshot ?? null)
    )
      return false;
    const fetchedAt = clock.now().toISOString();
    store.putIssueMetadata({
      ...key,
      issueId: issue.id,
      title: boundedText(issue.title, MAX_ISSUE_TITLE_LENGTH),
      state,
      htmlUrl: issue.htmlUrl && issue.htmlUrl.length <= 2048 ? issue.htmlUrl : '',
      labels: issue.labels
        .slice(0, MAX_LABELS)
        .map((label) => boundedText(label, MAX_LABEL_LENGTH)),
      bodyExcerpt: boundedText(issue.body, MAX_ISSUE_BODY_EXCERPT_LENGTH),
      fetchedAt,
      nextRefreshAt: new Date(clock.now().getTime() + ISSUE_METADATA_TTL_MS).toISOString(),
    });
    if (lease) {
      (lease.issueMetadataVersions ??= {})[id] = observation.version + 1;
      (lease.issueMetadataObservedVersions ??= {})[id] = observation.version + 1;
      if (lease.issueMetadataRetryAt) delete lease.issueMetadataRetryAt[id];
      store.putSharedReconcileLease(lease);
    }
    return true;
  });
}
