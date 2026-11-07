import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

describe('US2: long-poll receive (FR-010)', () => {
  it('returns promptly when a message arrives during the wait', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');

    const pending = h.app.inject({
      method: 'GET',
      url: '/v1/inbox?wait=30',
      headers: { 'x-postbox-actor': b },
    });

    // Send shortly after the long-poll begins.
    setTimeout(() => {
      void h.app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { 'x-postbox-actor': a },
        payload: { destKind: 'actor', dest: b, body: { ping: true } },
      });
    }, 20);

    const started = Date.now();
    const res = await pending;
    const elapsed = Date.now() - started;
    expect((res.json() as { deliveries: unknown[] }).deliveries).toHaveLength(1);
    expect(elapsed).toBeLessThan(5000);
  });

  it('returns empty after timeout when no message arrives', async () => {
    h = await makeHarness();
    const b = await h.registerActor('B');
    const res = await h.app.inject({
      method: 'GET',
      url: '/v1/inbox?wait=1',
      headers: { 'x-postbox-actor': b },
    });
    expect((res.json() as { deliveries: unknown[] }).deliveries).toHaveLength(0);
  });
});
