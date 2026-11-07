import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

async function reserve(actor: string, path: string) {
  return h.app.inject({
    method: 'POST',
    url: '/v1/reservations',
    headers: { 'x-postbox-actor': actor },
    payload: { path },
  });
}

async function heartbeat(actor: string) {
  return h.app.inject({
    method: 'POST',
    url: '/v1/presence/heartbeat',
    headers: { 'x-postbox-actor': actor },
    payload: { currentActivity: 'x' },
  });
}

describe('US3: file reservations (FR-027, SC-004)', () => {
  it('denies a conflicting reservation and frees it on release', async () => {
    h = await makeHarness();
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');

    const first = await reserve(a, 'src/auth.ts');
    expect(first.statusCode).toBe(201);
    const reservationId = (first.json() as { id: string }).id;

    const conflict = await reserve(b, 'src/auth.ts');
    expect(conflict.statusCode).toBe(409);
    expect((conflict.json() as { code: string }).code).toBe('RESERVATION_CONFLICT');

    const release = await h.app.inject({
      method: 'DELETE',
      url: `/v1/reservations/${reservationId}`,
      headers: { 'x-postbox-actor': a },
    });
    expect(release.statusCode).toBe(204);

    const afterRelease = await reserve(b, 'src/auth.ts');
    expect(afterRelease.statusCode).toBe(201);
  });

  it("auto-releases a dead holder's reservation via the reaper", async () => {
    h = await makeHarness({ heartbeatIntervalMs: 1000, missedHeartbeatsThreshold: 3 });
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    await heartbeat(a);
    await reserve(a, 'src/shared.ts');

    // A stops heartbeating; advance past the liveness window and reap.
    h.clock.advanceMs(5000);
    const { deadActors } = h.services.reaper.sweep();
    expect(deadActors).toContain(a);

    // B can now reserve the formerly-held path.
    const res = await reserve(b, 'src/shared.ts');
    expect(res.statusCode).toBe(201);
  });
});
