import { afterEach, describe, expect, it } from 'vitest';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';
import { scopeInput, tenant, tokens } from '../helpers/shared-026';

let h: CoordinationHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe.each(['memory', 'sqlite'] as const)('%s scope reviewIndependence policy', (kind) => {
  it('blocks same-user review by default and allows distinct-member same-user review when configured', async () => {
    h = await coordinationHarness(kind);

    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);

    // Default policy (distinct_user): the same user cannot see or claim review_available.
    expect(await h.inbox('a', 'reviewer')).toEqual([]);
    const otherDeliveries = await h.inbox('b', 'reviewer');
    expect(otherDeliveries).toHaveLength(1);

    // Update scope to reviewIndependence: 'distinct_member'.
    const updatedScope = await h.request('scope_put', {
      ...scopeInput('scope-distinct-member'),
      expectedRevision: 1,
      reviewIndependence: 'distinct_member',
    });
    expect(updatedScope.status).toBe(200);
    expect(updatedScope.body.reviewIndependence).toBe('distinct_member');

    // Now the same user/host (with reviewer role) sees review_available and claims under a distinct memberId.
    const sameUserDeliveries = await h.inbox('a', 'reviewer');
    expect(sameUserDeliveries).toHaveLength(1);
    const review = (await h.claim('a', sameUserDeliveries[0]!, 'review'))
      .body as unknown as Assignment;
    expect(review.kind).toBe('review');
    expect(review.memberId).not.toBe(work.memberId);

    const reviewed = await h.request(
      'review',
      await h.reviewInput(review, 'SHIP', 'same-user-ship'),
      tokens.contributor,
    );
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.state).toBe('accepted');

    // Downstream task B is now unlocked because task A was accepted under distinct_member.
    const nextWork = await h.inbox('a', 'worker');
    expect(nextWork.some((item) => item.taskId === h!.ids.b)).toBe(true);
  });

  it('still rejects same-member self-review even when reviewIndependence is distinct_member', async () => {
    h = await coordinationHarness(kind);
    const updatedScope = await h.request('scope_put', {
      ...scopeInput('scope-distinct-member-self'),
      expectedRevision: 1,
      reviewIndependence: 'distinct_member',
    });
    expect(updatedScope.status).toBe(200);

    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);

    const review = (await h.claim('a', (await h.inbox('a', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    const payload = await h.reviewInput(review, 'SHIP', 'forged-same-member-ship');

    // Tamper the stored review assignment to reuse the producer's memberId; review() must still reject it.
    const run = h.store.getSharedRun(tenant, h.runId)!;
    const storedReview = run.coordination!.assignments.find(
      (a) => a.assignmentId === review.assignmentId,
    )!;
    storedReview.memberId = work.memberId;
    h.store.putSharedRun(run);

    const rejected = await h.request('review', payload, tokens.contributor);
    expect(rejected.status).toBe(403);
    expect(rejected.body.code).toBe('FORBIDDEN');
  });
});
