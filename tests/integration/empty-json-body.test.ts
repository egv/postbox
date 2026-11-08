import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

// Regression: a bodyless POST that still advertises `content-type: application/json`
// makes Fastify throw FST_ERR_CTP_EMPTY_JSON_BODY (statusCode 400). The engine must
// surface that as a client error, NOT mask it as a 500 INTERNAL that reads like a
// crash — this is exactly what stalled a worker's crew_claim_task in dogfooding.
describe('empty JSON body on a bodyless POST is a client error, not INTERNAL', () => {
  it('returns a 4xx (never 500 INTERNAL) when body is empty but content-type is JSON', async () => {
    h = await makeHarness();
    const res = await h.app.inject({
      method: 'POST',
      // A real crew POST route; the exact run need not exist — body parsing runs first.
      url: '/v1/crew/runs/01ABCDEF0123456789ABCDEFGH/tasks/claim',
      headers: { 'x-postbox-actor': 'operator', 'content-type': 'application/json' },
      payload: '',
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect((res.json() as { code: string }).code).not.toBe('INTERNAL');
  });
});
