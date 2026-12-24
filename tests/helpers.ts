import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import { MemoryStore } from '../src/store/memory';
import { buildServices, type Services } from '../src/services/container';
import { buildApp } from '../src/http/app';
import { FakeSpawner } from '../src/services/spawner';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeThreadResolver } from '../src/services/thread-resolver';
import type { Waker } from '../src/services/waker';

/** Records wake calls instead of shelling out, so tests can assert on them. */
export class FakeWaker implements Waker {
  readonly wakes: Array<{ bbThreadId: string; reason: string }> = [];
  wake(bbThreadId: string, reason: string): Promise<void> {
    this.wakes.push({ bbThreadId, reason });
    return Promise.resolve();
  }
}

export interface TestHarness {
  app: FastifyInstance;
  services: Services;
  clock: FakeClock;
  spawner: FakeSpawner;
  waker: FakeWaker;
  registerActor(displayName: string): Promise<string>;
}

export async function makeHarness(overrides: Partial<Config> = {}): Promise<TestHarness> {
  const config: Config = { ...loadConfig({ AUTH_MODE: 'local' }), ...overrides };
  const clock = new FakeClock();
  const store = new MemoryStore();
  const spawner = new FakeSpawner();
  const waker = new FakeWaker();
  // Fake resolvers so crew.start never shells `bb`/`git` in tests (from-thread
  // tests reassign services.threadResolver to a seeded fake as needed).
  const services = buildServices(
    config,
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const app = buildApp(services);
  // The harness owns its store; callers dispose the whole fixture through app.close().
  app.addHook('onClose', async () => {
    services.wakeup.close();
    services.crew.supervision.stopMaintenance();
    services.reaper.stop();
    services.retention.stop();
    try {
      services.consultations.dispose();
      await services.crew.stopReviewRecoveryLoop();
    } finally {
      store.close();
    }
  });
  await app.ready();

  async function registerActor(displayName: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName, kind: 'agent' },
    });
    return (res.json() as { id: string }).id;
  }

  return { app, services, clock, spawner, waker, registerActor };
}
