import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

describe('US5: request/reply with correlation (FR-014, SC-006)', () => {
  it('resolves with the correlated reply sent before the deadline', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');

    const pending = h.app.inject({
      method: 'POST',
      url: '/v1/requests',
      headers: { 'x-postbox-actor': a },
      payload: { dest: b, body: { q: 'ready?' }, deadlineSeconds: 10 },
    });

    // B reads its inbox to learn the correlationId, then replies.
    setTimeout(() => {
      void (async () => {
        const got = await h.app.inject({
          method: 'GET',
          url: '/v1/inbox',
          headers: { 'x-postbox-actor': b },
        });
        const msg = (got.json() as { deliveries: Array<{ message: { correlationId: string } }> })
          .deliveries[0]!.message;
        await h.app.inject({
          method: 'POST',
          url: '/v1/replies',
          headers: { 'x-postbox-actor': b },
          payload: { correlationId: msg.correlationId, dest: a, body: { a: 'yes' } },
        });
      })();
    }, 20);

    const res = await pending;
    expect(res.statusCode).toBe(200);
    const body = res.json() as { body: { a: string }; senderActorId: string };
    expect(body.body).toEqual({ a: 'yes' });
    expect(body.senderActorId).toBe(b);
  });

  it('returns a distinct timeout result when no reply arrives', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/requests',
      headers: { 'x-postbox-actor': a },
      payload: { dest: b, body: { q: 'hi' }, deadlineSeconds: 1 },
    });
    expect(res.statusCode).toBe(408);
    expect((res.json() as { timedOut: boolean }).timedOut).toBe(true);
  });
});
