import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

// Regression for the push-time security review.
describe('security: reply spoofing is rejected (sender/correlation binding)', () => {
  it('a third actor cannot satisfy a request with a forged reply; the real responder can', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A'); // requester
    const b = await h.registerActor('B'); // intended responder
    const c = await h.registerActor('C'); // attacker

    // Start the lazy injection immediately, then wait for observable delivery.
    // A fixed delay can expire before the request reaches B under suite load.
    const pending = h.app
      .inject({
        method: 'POST',
        url: '/v1/requests',
        headers: { 'x-postbox-actor': a },
        payload: { dest: b, body: { q: 'ready?' }, deadlineSeconds: 10 },
      })
      .then((response) => response);

    // A's correlation id is observable to anyone who can read A's traffic;
    // simulate a leak by reading B's inbox for it.
    const got = await h.app.inject({
      method: 'GET',
      url: '/v1/inbox?wait=1',
      headers: { 'x-postbox-actor': b },
    });
    const deliveries = (got.json() as { deliveries: Array<{ message: { correlationId: string } }> })
      .deliveries;
    expect(deliveries).toHaveLength(1);
    const correlationId = deliveries[0]!.message.correlationId;

    // Attacker C forges a reply with the leaked correlation id → must NOT be
    // accepted as the answer (wrong sender).
    await h.app.inject({
      method: 'POST',
      url: '/v1/replies',
      headers: { 'x-postbox-actor': c },
      payload: { correlationId, dest: a, body: { a: 'SPOOFED' } },
    });
    // The genuine responder B replies → this is the one A must accept.
    await h.app.inject({
      method: 'POST',
      url: '/v1/replies',
      headers: { 'x-postbox-actor': b },
      payload: { correlationId, dest: a, body: { a: 'genuine' } },
    });

    const res = await pending;
    expect(res.statusCode).toBe(200);
    const body = res.json() as { body: { a: string }; senderActorId: string };
    expect(body.senderActorId).toBe(b);
    expect(body.body).toEqual({ a: 'genuine' });
  });
});

describe('security: /actors/:id/inbox is not an IDOR in multi mode', () => {
  it('denies reading another actor’s inbox when identity is authenticated', async () => {
    h = await makeHarness({ authMode: 'multi' });
    const a = h.services.credentials.provision('tenant-1', 'A');
    const b = h.services.credentials.provision('tenant-1', 'B');

    // A reads its own inbox: allowed.
    const own = await h.app.inject({
      method: 'GET',
      url: `/v1/actors/${a.actorId}/inbox`,
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(own.statusCode).toBe(200);

    // A tries to read B's inbox: forbidden (IDOR closed).
    const other = await h.app.inject({
      method: 'GET',
      url: `/v1/actors/${b.actorId}/inbox`,
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(other.statusCode).toBe(403);
    expect((other.json() as { code: string }).code).toBe('FORBIDDEN');
  });

  it('local mode (loopback, self-asserted actor) still allows the operator panel to browse inboxes', async () => {
    h = await makeHarness(); // local
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const res = await h.app.inject({
      method: 'GET',
      url: `/v1/actors/${b}/inbox`,
      headers: { 'x-postbox-actor': a },
    });
    expect(res.statusCode).toBe(200);
  });
});
