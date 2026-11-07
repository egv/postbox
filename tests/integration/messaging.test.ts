import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

async function send(actor: string, payload: unknown) {
  return h.app.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-postbox-actor': actor },
    payload: payload as object,
  });
}

async function inbox(actor: string, query = '') {
  return h.app.inject({
    method: 'GET',
    url: `/v1/inbox${query}`,
    headers: { 'x-postbox-actor': actor },
  });
}

describe('US2: direct messaging + ack', () => {
  it('delivers a direct message and acks it (offline-tolerant)', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');

    // B is "offline" (not polling) when A sends.
    const sent = await send(a, { destKind: 'actor', dest: b, body: { hello: 'world' } });
    expect(sent.statusCode).toBe(201);
    const { messageId, deliveredTo } = sent.json() as { messageId: string; deliveredTo: number };
    expect(deliveredTo).toBe(1);

    const got = await inbox(b);
    const { deliveries } = got.json() as {
      deliveries: Array<{ message: { id: string; senderActorId: string; body: unknown } }>;
    };
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.message.senderActorId).toBe(a);
    expect(deliveries[0]!.message.body).toEqual({ hello: 'world' });

    const ack = await h.app.inject({
      method: 'POST',
      url: '/v1/inbox/ack',
      headers: { 'x-postbox-actor': b },
      payload: { messageIds: [messageId] },
    });
    expect((ack.json() as { acknowledged: string[] }).acknowledged).toEqual([messageId]);

    const after = await inbox(b);
    expect((after.json() as { deliveries: unknown[] }).deliveries).toHaveLength(0);
  });

  it('dedupes sends sharing an idempotency key', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const first = await send(a, {
      destKind: 'actor',
      dest: b,
      body: { n: 1 },
      idempotencyKey: 'k1',
    });
    const second = await send(a, {
      destKind: 'actor',
      dest: b,
      body: { n: 2 },
      idempotencyKey: 'k1',
    });
    expect((first.json() as { messageId: string }).messageId).toBe(
      (second.json() as { messageId: string }).messageId,
    );
    const got = await inbox(b);
    expect((got.json() as { deliveries: unknown[] }).deliveries).toHaveLength(1);
  });

  it('rejects unknown recipient and oversize body', async () => {
    h = await makeHarness({ maxBodyBytes: 64 });
    const a = await h.registerActor('A');
    const unknown = await send(a, { destKind: 'actor', dest: 'nope', body: {} });
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as { code: string }).code).toBe('UNKNOWN_RECIPIENT');

    const b = await h.registerActor('B');
    const big = await send(a, { destKind: 'actor', dest: b, body: { blob: 'x'.repeat(200) } });
    expect(big.statusCode).toBe(400);
    expect((big.json() as { code: string }).code).toBe('INVALID_BODY');
  });

  it("forbids acking another actor's copy and is idempotent on re-ack", async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const c = await h.registerActor('C');
    const sent = await send(a, { destKind: 'actor', dest: b, body: {} });
    const messageId = (sent.json() as { messageId: string }).messageId;

    const forbidden = await h.app.inject({
      method: 'POST',
      url: '/v1/inbox/ack',
      headers: { 'x-postbox-actor': c },
      payload: { messageIds: [messageId] },
    });
    expect(forbidden.statusCode).toBe(403);
    expect((forbidden.json() as { code: string }).code).toBe('FORBIDDEN');

    const ackPayload = { messageIds: [messageId] };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ack = await h.app.inject({
        method: 'POST',
        url: '/v1/inbox/ack',
        headers: { 'x-postbox-actor': b },
        payload: ackPayload,
      });
      expect((ack.json() as { acknowledged: string[] }).acknowledged).toEqual([messageId]);
    }
  });
});
