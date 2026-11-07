import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const subscribe = (actor: string, topic: string) =>
  h.app.inject({
    method: 'PUT',
    url: `/v1/topics/${topic}/subscriptions`,
    headers: { 'x-postbox-actor': actor },
  });
const publish = (actor: string, topic: string, body: unknown) =>
  h.app.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: { 'x-postbox-actor': actor },
    payload: { destKind: 'topic', dest: topic, body },
  });
const inbox = (actor: string) =>
  h.app.inject({ method: 'GET', url: '/v1/inbox', headers: { 'x-postbox-actor': actor } });

describe('US4: topic publish/subscribe (FR-013/014, SC-003/006)', () => {
  it('fans out an independent, independently-ackable copy to each subscriber', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const c = await h.registerActor('C');
    const d = await h.registerActor('D');
    await subscribe(b, 'builds');
    await subscribe(c, 'builds');

    const sent = await publish(a, 'builds', { status: 'green' });
    expect((sent.json() as { deliveredTo: number }).deliveredTo).toBe(2);

    for (const actor of [b, c]) {
      expect(((await inbox(actor)).json() as { deliveries: unknown[] }).deliveries).toHaveLength(1);
    }
    // D (not subscribed) receives nothing.
    expect(((await inbox(d)).json() as { deliveries: unknown[] }).deliveries).toHaveLength(0);
  });

  it('retains a publish with no subscribers (no error, delivers to nobody)', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const sent = await publish(a, 'empty-topic', { x: 1 });
    expect(sent.statusCode).toBe(201);
    expect((sent.json() as { deliveredTo: number }).deliveredTo).toBe(0);
  });

  it('treats topic names case-insensitively', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    await subscribe(b, 'Builds');
    const sent = await publish(a, 'builds', { ok: true });
    expect((sent.json() as { deliveredTo: number }).deliveredTo).toBe(1);
  });
});
