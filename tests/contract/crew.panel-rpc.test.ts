import { afterEach, expect, it, vi } from 'vitest';
import { createCoordinationRpc } from '../../bb-plugin-postbox/lib/coordination-rpc';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});
it('panel RPC delegates request and decision to the engine and returns structured errors', async () => {
  h = await makeHarness();
  const op = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(op, {
    brief: 'panel rpc',
    workingContext: { repoPath: '/tmp/fixture', isolation: 'shared' },
  });
  const planner = h.services.store
    .listCrewMembers(run.id)
    .find((member) => member.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'a', description: 'a' },
  ]);
  const fetchEngine = async (path: string, init: { method: string; body: unknown }) => {
    const result = await h.app.inject({
      method: init.method as 'POST',
      url: `/v1${path}`,
      headers: { 'x-postbox-actor': 'operator', 'content-type': 'application/json' },
      payload: JSON.stringify(init.body),
    });
    return result.statusCode < 400
      ? { ok: true as const, data: result.json() }
      : {
          ok: false as const,
          error: { code: 'engineError' as const, message: result.json().message },
        };
  };
  const rpc = createCoordinationRpc(fetchEngine);
  const request = await rpc.requestChange({
    runId: run.id,
    key: 'r',
    affectedTaskIds: [`${run.id}:a`],
    scopeRationale: 'bounded',
    reason: 'decision needed',
    references: [],
    evidence: [],
    requiresDecision: true,
  });
  expect(request.ok).toBe(true);
  const decision = {
    runId: run.id,
    requestId: 'r',
    key: 'd',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize' as const,
    guidance: 'approved',
    affectedTaskIds: [`${run.id}:a`],
  };
  const accepted = await rpc.decideChange(decision);
  expect(accepted).toMatchObject({ ok: true, data: { status: 'pending' } });
  expect(await rpc.decideChange(decision)).toEqual(accepted);
  const stale = await rpc.decideChange({ ...decision, key: 'different' });
  expect(stale).toMatchObject({ ok: false, error: { code: 'engineError' } });
});

it('keeps a definite HTTP conflict distinct from uncertain network failure', async () => {
  const { createEngineFetch } = await import('../../bb-plugin-postbox/lib/coordination-rpc');
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'CONFLICT', message: 'stale revision' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    )
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const engine = createEngineFetch('http://postbox', '');
    expect(await engine('/crew/runs/run/decision', { method: 'POST', body: {} })).toMatchObject({
      ok: false,
      error: { code: 'engineError', status: 409, message: 'stale revision' },
    });
    expect(await engine('/crew/runs/run/decision', { method: 'POST', body: {} })).toMatchObject({
      ok: false,
      error: { code: 'unreachable' },
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
