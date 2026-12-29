import { afterEach, describe, expect, it } from 'vitest';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import {
  captureIssueMetadataBatch,
  captureIssueMetadataObservation,
  ISSUE_METADATA_TTL_MS,
  issueMetadataIdentity,
  observeIssueMetadata,
} from '../../src/services/issue-metadata';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'tenant';
const scope = { integrationId: 'integration', installationId: '10', repositoryId: '20' };
const issue: GitHubIssue = {
  id: '1001',
  number: 1,
  title: 'Title',
  body: 'Body',
  labels: ['postbox'],
  state: 'open',
  htmlUrl: 'https://github.com/owner/repo/issues/1',
  pullRequest: false,
  appCreator: false,
};
const stores: MemoryStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
function fixture() {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock();
  store.putSharedReconcileLease({
    tenantId,
    integrationId: scope.integrationId,
    holder: 'holder',
    generation: 1,
    expiresAt: clock.now().toISOString(),
    retries: 0,
  });
  const capture = () => captureIssueMetadataObservation(store, tenantId, scope, issue.number);
  const observe = (value = issue, token = capture()) =>
    observeIssueMetadata(store, clock, scope, value, token);
  return { store, clock, capture, observe };
}

describe('authorized issue metadata observations', () => {
  it('sets an inclusive persisted TTL and advances fetchedAt on every successful observation', () => {
    const { store, clock, capture, observe } = fixture();
    expect(observe()).toBe(true);
    const first = store.getIssueMetadata(capture().key)!;
    expect(first.nextRefreshAt).toBe(
      new Date(clock.now().getTime() + ISSUE_METADATA_TTL_MS).toISOString(),
    );
    clock.advanceMs(ISSUE_METADATA_TTL_MS - 1);
    expect(
      store.listDueIssueMetadata(tenantId, scope.integrationId, clock.now().toISOString(), 1),
    ).toEqual([]);
    clock.advanceMs(1);
    expect(
      store.listDueIssueMetadata(tenantId, scope.integrationId, clock.now().toISOString(), 1),
    ).toEqual([first]);
    expect(observe()).toBe(true);
    expect(store.getIssueMetadata(capture().key)).toMatchObject({
      fetchedAt: clock.now().toISOString(),
      nextRefreshAt: new Date(clock.now().getTime() + ISSUE_METADATA_TTL_MS).toISOString(),
    });
  });

  it('bounds copied payloads without splitting surrogate pairs or mutating input', () => {
    const { store, capture, observe } = fixture();
    const value = {
      ...issue,
      title: 't'.repeat(1023) + '😀',
      body: 'b'.repeat(4095) + '😀',
      labels: Array.from({ length: 110 }, (_, index) => `${index}`.padEnd(200, 'l')),
    };
    const original = structuredClone(value);
    expect(observe(value)).toBe(true);
    expect(value).toEqual(original);
    const saved = store.getIssueMetadata(capture().key)!;
    expect(saved.title).toHaveLength(1023);
    expect(saved.bodyExcerpt).toHaveLength(4095);
    expect(saved.labels).toHaveLength(100);
    expect(saved.labels.every((label) => label.length <= 128)).toBe(true);
    expect(saved.htmlUrl).toBe(issue.htmlUrl);
  });

  it('rejects a response superseded by a same-clock observation or invalidation', () => {
    const { store, capture, observe } = fixture();
    expect(observe()).toBe(true);
    const old = capture();
    expect(observe({ ...issue, title: 'Newer' })).toBe(true);
    expect(
      store.getSharedReconcileLease(tenantId, scope.integrationId)?.issueMetadataObservedVersions?.[
        issueMetadataIdentity(old.key)
      ],
    ).toBeGreaterThan(old.version);
    expect(observe({ ...issue, title: 'Late' }, old)).toBe(false);
    const beforeInvalidation = capture();
    const lease = store.getSharedReconcileLease(tenantId, scope.integrationId)!;
    const id = issueMetadataIdentity(beforeInvalidation.key);
    lease.issueMetadataVersions![id] = lease.issueMetadataVersions![id]! + 1;
    store.putSharedReconcileLease(lease);
    expect(
      store.getSharedReconcileLease(tenantId, scope.integrationId)?.issueMetadataObservedVersions?.[
        id
      ],
    ).toBe(beforeInvalidation.version);
    expect(observe({ ...issue, title: 'Invalidated' }, beforeInvalidation)).toBe(false);
    expect(store.getIssueMetadata(capture().key)?.title).toBe('Newer');
  });

  it('captures invalidation generations before a batch whose issue numbers are not yet known', () => {
    const { store, clock, capture, observe } = fixture();
    const batch = captureIssueMetadataBatch(store, tenantId, scope);
    expect(observe({ ...issue, title: 'Newer' })).toBe(true);
    expect(observeIssueMetadata(store, clock, scope, issue, batch(1))).toBe(false);
    expect(store.getIssueMetadata(capture().key)?.title).toBe('Newer');
  });

  it('clears a persisted failed-read retry after a successful authorized observation', () => {
    const { store, capture, observe } = fixture();
    const lease = store.getSharedReconcileLease(tenantId, scope.integrationId)!;
    const id = issueMetadataIdentity(capture().key);
    lease.issueMetadataRetryAt = { [id]: '2027-01-01T00:00:00.000Z' };
    store.putSharedReconcileLease(lease);
    expect(observe()).toBe(true);
    expect(
      store.getSharedReconcileLease(tenantId, scope.integrationId)?.issueMetadataRetryAt?.[id],
    ).toBeUndefined();
  });

  it('keeps observations useful when a browser URL is absent or exceeds the display bound', () => {
    const { store, capture, observe } = fixture();
    expect(observe({ ...issue, htmlUrl: undefined })).toBe(true);
    expect(store.getIssueMetadata(capture().key)?.htmlUrl).toBe('');
    expect(observe({ ...issue, htmlUrl: 'u'.repeat(2049) })).toBe(true);
    expect(store.getIssueMetadata(capture().key)?.htmlUrl).toBe('');
  });

  it('ignores pull requests, mismatched numbers, and invalid issue states', () => {
    const { store, capture, observe } = fixture();
    expect(observe({ ...issue, pullRequest: true })).toBe(false);
    expect(observe({ ...issue, number: 2 })).toBe(false);
    expect(observe({ ...issue, state: 'unknown' })).toBe(false);
    expect(store.getIssueMetadata(capture().key)).toBeUndefined();
  });
});
