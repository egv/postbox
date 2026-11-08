import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller, type CrewRole } from '../../src/domain/types';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };

describe('003: resolve crew member by bb thread id (identity primitive)', () => {
  it('maps a spawned member thread id → member (role + run), 404 for unknown', async () => {
    h = await makeHarness();
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/s', isolation: 'shared' },
    });
    // FakeSpawner assigns bbThreadId = fake-thread-N; the planner is the first spawn.
    const planner = h.services.store
      .listCrewMembers(run.id)
      .find((m) => m.role === ('planner' as CrewRole))!;
    expect(planner.bbThreadId).toBeTruthy();

    const resolved = h.services.crew.memberByThreadId(op, planner.bbThreadId!);
    expect(resolved?.id).toBe(planner.id);
    expect(resolved?.role).toBe('planner');

    // Over HTTP too.
    const res = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/members/by-thread/${planner.bbThreadId}`,
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { role: string }).role).toBe('planner');

    const missing = await h.app.inject({
      method: 'GET',
      url: '/v1/crew/members/by-thread/nope',
      headers: { 'x-postbox-actor': 'operator' },
    });
    expect(missing.statusCode).toBe(404);
  });
});
