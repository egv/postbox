import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

async function heartbeat(actor: string, activity: string) {
  return h.app.inject({
    method: 'POST',
    url: '/v1/presence/heartbeat',
    headers: { 'x-postbox-actor': actor },
    payload: { currentActivity: activity },
  });
}

describe('US3: presence/mesh (FR-026)', () => {
  it('lists online peers with their current activity', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    await heartbeat(a, 'editing auth.ts');
    await heartbeat(b, 'writing tests');

    const res = await h.app.inject({
      method: 'GET',
      url: '/v1/presence',
      headers: { 'x-postbox-actor': a },
    });
    const list = res.json() as Array<{ actorId: string; currentActivity?: string }>;
    expect(list).toHaveLength(2);
    expect(list.find((p) => p.actorId === a)?.currentActivity).toBe('editing auth.ts');
  });

  it('drops an actor from the online list after the liveness window elapses', async () => {
    h = await makeHarness({ heartbeatIntervalMs: 1000, missedHeartbeatsThreshold: 3 });
    const a = await h.registerActor('A');
    await heartbeat(a, 'working');

    // Within the window (3 * 1000ms): still online.
    h.clock.advanceMs(2000);
    let res = await h.app.inject({
      method: 'GET',
      url: '/v1/presence',
      headers: { 'x-postbox-actor': a },
    });
    expect((res.json() as unknown[]).length).toBe(1);

    // Past the window: offline.
    h.clock.advanceMs(2000);
    res = await h.app.inject({
      method: 'GET',
      url: '/v1/presence',
      headers: { 'x-postbox-actor': a },
    });
    expect((res.json() as unknown[]).length).toBe(0);
  });
});
