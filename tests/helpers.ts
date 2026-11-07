import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import { MemoryStore } from '../src/store/memory';
import { buildServices, type Services } from '../src/services/container';
import { buildApp } from '../src/http/app';
import { FakeSpawner } from '../src/services/spawner';

export interface TestHarness {
  app: FastifyInstance;
  services: Services;
  clock: FakeClock;
  spawner: FakeSpawner;
  registerActor(displayName: string): Promise<string>;
}

export async function makeHarness(overrides: Partial<Config> = {}): Promise<TestHarness> {
  const config: Config = { ...loadConfig({ AUTH_MODE: 'local' }), ...overrides };
  const clock = new FakeClock();
  const store = new MemoryStore();
  const spawner = new FakeSpawner();
  const services = buildServices(config, store, clock, spawner);
  const app = buildApp(services);
  await app.ready();

  async function registerActor(displayName: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/actors',
      payload: { displayName, kind: 'agent' },
    });
    return (res.json() as { id: string }).id;
  }

  return { app, services, clock, spawner, registerActor };
}
