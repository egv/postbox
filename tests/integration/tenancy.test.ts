import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

function send(token: string | null, dest: string) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return h.app.inject({
    method: 'POST',
    url: '/v1/messages',
    headers,
    payload: { destKind: 'actor', dest, body: { hi: true } },
  });
}

describe('US6: multi-user isolation + auth (FR-031/032/033, SC-007)', () => {
  it('denies cross-tenant addressing and rejects missing/invalid credentials', async () => {
    h = await makeHarness({ authMode: 'multi' });
    const t1a = h.services.credentials.provision('tenant-1', 'A');
    const t1b = h.services.credentials.provision('tenant-1', 'B');
    const t2c = h.services.credentials.provision('tenant-2', 'C');

    // Same tenant: A → B succeeds.
    const ok = await send(t1a.token, t1b.actorId);
    expect(ok.statusCode).toBe(201);

    // Cross tenant: A (tenant-1) → C (tenant-2) is denied (C invisible to tenant-1).
    const cross = await send(t1a.token, t2c.actorId);
    expect(cross.statusCode).toBe(400);
    expect((cross.json() as { code: string }).code).toBe('UNKNOWN_RECIPIENT');

    // Missing credential → UNAUTHENTICATED before any side effect.
    const noauth = await send(null, t1b.actorId);
    expect(noauth.statusCode).toBe(401);
    expect((noauth.json() as { code: string }).code).toBe('UNAUTHENTICATED');

    // Invalid credential → UNAUTHENTICATED.
    const bad = await send('not-a-real-token', t1b.actorId);
    expect(bad.statusCode).toBe(401);
  });

  it('local mode keeps working without credentials (additive multi-user)', async () => {
    h = await makeHarness(); // local
    const a = await h.registerActor('A');
    const b = await h.registerActor('B');
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-postbox-actor': a },
      payload: { destKind: 'actor', dest: b, body: {} },
    });
    expect(res.statusCode).toBe(201);
  });
});
