import { describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { MemoryStore } from '../../src/store/memory';
import { buildServices, type Services } from '../../src/services/container';
import { FakeSpawner, type Spawner, type SpawnResult } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { NoopWaker } from '../../src/services/waker';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };

function build(spawner: Spawner, projects: Record<string, string> = {}): Services {
  return buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    new MemoryStore(),
    new FakeClock(),
    spawner,
    new NoopWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(projects),
  );
}

// A spawner that always fails, as `bb thread spawn` does when --project is missing.
class FailingSpawner implements Spawner {
  spawn(): Promise<SpawnResult> {
    return Promise.reject(
      new Error("bb thread spawn (planner) exited 1: error: required option '--project <id>'"),
    );
  }
}

describe('crew spawn: project resolution + failure visibility', () => {
  it('resolves the bb project from the repo path and passes it to the spawn', async () => {
    const spawner = new FakeSpawner();
    const services = build(spawner, { '/tmp/repo-a': 'proj_aaa' });
    await services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/repo-a', isolation: 'shared' },
    });
    expect(spawner.requests[0]?.workingContext.bbProject).toBe('proj_aaa');
  });

  it('prefers an explicit bbProject over resolution', async () => {
    const spawner = new FakeSpawner();
    const services = build(spawner, { '/tmp/repo-a': 'proj_aaa' });
    await services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: '/tmp/repo-a', isolation: 'shared', bbProject: 'proj_explicit' },
    });
    expect(spawner.requests[0]?.workingContext.bbProject).toBe('proj_explicit');
  });

  it('surfaces a failed planner spawn: run fails, member dead, reason on the timeline', async () => {
    const services = build(new FailingSpawner());
    await expect(
      services.crew.start(op, {
        brief: 'x',
        workingContext: { repoPath: '/tmp/np', isolation: 'shared' },
      }),
    ).rejects.toThrow(/--project|spawn/);

    const run = services.crew.listRuns(op)[0]!;
    expect(run.state).toBe('failed'); // not stuck in "planning"
    const planner = services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
    expect(planner.state).toBe('dead');
    const activity = services.crew.listActivity(op, run.id);
    expect(
      activity.some((a) => a.kind === 'member_dead' && /failed to spawn/.test(a.summary)),
    ).toBe(true);
  });
});
