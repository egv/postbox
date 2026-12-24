import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { buildApp } from '../../src/http/app';
import * as inputAuth from '../../src/http/input-auth';
import { buildServices } from '../../src/services/container';
import { CrewService } from '../../src/services/crew';
import { LivenessReaper } from '../../src/services/reaper';
import { SharedService } from '../../src/services/shared';
import { MemoryStore } from '../../src/store/memory';

const constructed = vi.hoisted(() => ({
  consultations: vi.fn(),
  crew: vi.fn(),
  supervision: vi.fn(),
  input: vi.fn(),
  generatedStorage: vi.fn(),
  preflight: vi.fn(),
  reaper: vi.fn(),
  retention: vi.fn(),
}));

// Delegate to real constructors to observe nested dependencies and callback wiring.
vi.mock('../../src/services/consultations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/consultations')>();
  return {
    ...actual,
    ConsultationsService: class extends actual.ConsultationsService {
      constructor(...args: ConstructorParameters<typeof actual.ConsultationsService>) {
        super(...args);
        constructed.consultations(...args);
      }
    },
  };
});

vi.mock('../../src/services/crew', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/crew')>();
  return {
    ...actual,
    CrewService: class extends actual.CrewService {
      constructor(...args: ConstructorParameters<typeof actual.CrewService>) {
        super(...args);
        constructed.crew(...args);
      }
    },
  };
});

vi.mock('../../src/services/supervision', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/supervision')>();
  return {
    ...actual,
    SupervisionService: class extends actual.SupervisionService {
      constructor(...args: ConstructorParameters<typeof actual.SupervisionService>) {
        super(...args);
        constructed.supervision(...args);
      }
    },
  };
});

vi.mock('../../src/services/crew-input', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/crew-input')>();
  return {
    ...actual,
    CrewInputService: class extends actual.CrewInputService {
      constructor(...args: ConstructorParameters<typeof actual.CrewInputService>) {
        super(...args);
        constructed.input(...args);
      }
    },
  };
});

vi.mock('../../src/services/generated-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/generated-storage')>();
  return {
    ...actual,
    GeneratedStorageService: class extends actual.GeneratedStorageService {
      constructor(...args: ConstructorParameters<typeof actual.GeneratedStorageService>) {
        super(...args);
        constructed.generatedStorage(...args);
      }
    },
  };
});

vi.mock('../../src/services/preflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/preflight')>();
  return {
    ...actual,
    PreflightService: class extends actual.PreflightService {
      constructor(...args: ConstructorParameters<typeof actual.PreflightService>) {
        super(...args);
        constructed.preflight(...args);
      }
    },
  };
});

vi.mock('../../src/services/reaper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/reaper')>();
  return {
    ...actual,
    LivenessReaper: class extends actual.LivenessReaper {
      constructor(...args: ConstructorParameters<typeof actual.LivenessReaper>) {
        super(...args);
        constructed.reaper(...args);
      }
    },
  };
});

vi.mock('../../src/services/retention', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/retention')>();
  return {
    ...actual,
    RetentionService: class extends actual.RetentionService {
      constructor(...args: ConstructorParameters<typeof actual.RetentionService>) {
        super(...args);
        constructed.retention(...args);
      }
    },
  };
});

const apps: FastifyInstance[] = [];
const stores: MemoryStore[] = [];

beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
});

function fixture(listenerProfile: Config['listenerProfile'] = 'shared') {
  const config: Config = {
    ...loadConfig({ AUTH_MODE: 'local' }),
    listenerProfile,
    shared: {
      collaborationId: 'container-test',
      keyId: 'test-key',
      replayKey: Buffer.alloc(32, 7),
      credentials: [
        {
          id: 'operator',
          audience: 'shared-v1',
          tokenHash: createHash('sha256').update('test-token').digest('hex'),
          userId: 'operator',
          poolId: null,
          scopeIds: [],
          permissions: ['operator'],
          repositories: [],
          roles: [],
          capabilities: [],
          workspaces: [],
          maxConcurrent: 1,
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      verifyRepository: vi.fn(),
    },
  };
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock();
  return { services: buildServices(config, store, clock), clock };
}

function expectConstructed(expected: Partial<Record<keyof typeof constructed, number>> = {}) {
  for (const name of Object.keys(constructed) as Array<keyof typeof constructed>)
    expect(constructed[name], name).toHaveBeenCalledTimes(expected[name] ?? 0);
}

describe('shared-profile service container', () => {
  it('starts and closes the shared app without constructing legacy services', async () => {
    const { services } = fixture();
    expectConstructed();
    const app = buildApp(services);
    apps.push(app);
    await app.ready();
    expectConstructed();
    await app.close();
    expectConstructed();
  });

  it('handles shared errors without entering protectedHttp or constructing legacy services', async () => {
    const protectedHttp = vi.spyOn(inputAuth, 'protectedHttp');
    const { services } = fixture();
    const app = buildApp(services);
    apps.push(app);
    // This suffix and proof header would activate the legacy protected error path.
    app.post('/v1/shared/:id/plan', async () => {
      throw new PostboxError('BAD_REQUEST', 'shared plan rejected');
    });
    const headers = { 'x-correlation-id': 'shared-error' };
    const protectedShape = await app.inject({
      method: 'POST',
      url: '/v1/shared/test/plan',
      headers: { ...headers, 'x-postbox-supervisor-proof': 'legacy-proof' },
      payload: { inputContinuationId: 'legacy-continuation' },
    });
    expect(protectedShape.statusCode).toBe(400);
    expect(protectedShape.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'shared plan rejected',
      correlationId: 'shared-error',
    });
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/v1/shared/status',
      headers,
      payload: {},
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({
      code: 'UNAUTHENTICATED',
      correlationId: 'shared-error',
    });
    const malformed = await app.inject({
      method: 'POST',
      url: '/v1/shared/status',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: '{',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({
      code: 'BAD_REQUEST',
      message: 'invalid request',
      correlationId: 'shared-error',
    });
    expect(protectedHttp).not.toHaveBeenCalled();
    expectConstructed();
  });

  it('constructs each service only on direct access and memoizes its instance', () => {
    const { services } = fixture();
    const consultations = services.consultations;
    expect(services.consultations).toBe(consultations);
    expectConstructed({ consultations: 1 });
    const generatedStorage = services.generatedStorage;
    const retention = services.retention;
    const reaper = services.reaper;
    expect(services.generatedStorage).toBe(generatedStorage);
    expect(services.retention).toBe(retention);
    expect(services.reaper).toBe(reaper);
    expectConstructed({ consultations: 1, generatedStorage: 1, retention: 1, reaper: 1 });
    const crew = services.crew;
    expect(services.crew).toBe(crew);
    const preflight = services.preflight;
    expect(services.preflight).toBe(preflight);
    expect(constructed.preflight).toHaveBeenCalledWith(expect.objectContaining({ crew }));
    expectConstructed({
      consultations: 1,
      generatedStorage: 1,
      retention: 1,
      reaper: 1,
      crew: 1,
      input: 1,
      supervision: 1,
      preflight: 1,
    });
  });

  it('resolves preflight dependencies lazily and reuses the same crew for direct callers', () => {
    const { services } = fixture();
    const preflight = services.preflight;
    expectConstructed({ preflight: 1, crew: 1, input: 1, supervision: 1 });
    const crew = services.crew;
    expect(services.preflight).toBe(preflight);
    expect(services.crew).toBe(crew);
    expect(constructed.preflight).toHaveBeenCalledWith(expect.objectContaining({ crew }));
    expectConstructed({ preflight: 1, crew: 1, input: 1, supervision: 1 });
  });

  it('skips legacy callbacks after lazy access and retains shared telemetry wiring', () => {
    const onActorDead = vi.spyOn(LivenessReaper.prototype, 'onActorDead');
    const onCrewTelemetry = vi.spyOn(CrewService.prototype, 'onTelemetryInvalidated');
    const onSharedTelemetry = vi.spyOn(SharedService.prototype, 'onTelemetryInvalidated');
    const { services } = fixture();
    expect(onActorDead).not.toHaveBeenCalled();
    expect(onCrewTelemetry).not.toHaveBeenCalled();
    expectConstructed();
    void services.reaper;
    void services.crew;
    expect(onActorDead).not.toHaveBeenCalled();
    expect(onCrewTelemetry).not.toHaveBeenCalled();
    expect(onSharedTelemetry).toHaveBeenCalledTimes(1);
    const invalidate = vi.spyOn(services.missionControl, 'invalidateStageTelemetry');
    onSharedTelemetry.mock.calls[0]![0]('shared:container-test');
    expect(invalidate).toHaveBeenCalledWith('shared:container-test');
  });

  it('keeps legacy initialization eager and preserves reaping and telemetry callbacks', async () => {
    const onActorDead = vi.spyOn(LivenessReaper.prototype, 'onActorDead');
    const onCrewTelemetry = vi.spyOn(CrewService.prototype, 'onTelemetryInvalidated');
    const onSharedTelemetry = vi.spyOn(SharedService.prototype, 'onTelemetryInvalidated');
    const protectedHttp = vi.spyOn(inputAuth, 'protectedHttp');
    const { services, clock } = fixture('legacy');
    const allConstructed = Object.fromEntries(Object.keys(constructed).map((name) => [name, 1]));
    expectConstructed(allConstructed);
    expect(onActorDead).toHaveBeenCalledTimes(1);
    expect(onCrewTelemetry).toHaveBeenCalledTimes(1);
    expect(onSharedTelemetry).toHaveBeenCalledTimes(1);
    const handleDead = vi.spyOn(services.crew, 'handleActorDead').mockImplementation(() => {});
    const expectedWait = vi.spyOn(services.crew.input, 'expectedWait').mockReturnValue(true);
    const actor = services.actors.register('default', { displayName: 'worker', kind: 'agent' });
    services.presence.heartbeat({ tenantId: 'default', actorId: actor.id });
    clock.advanceMs(services.config.livenessWindowMs + 1);
    expect(services.reaper.sweep().deadActors).toEqual([]);
    expect(expectedWait).toHaveBeenCalledWith(actor.id, 'default');
    expect(handleDead).not.toHaveBeenCalled();
    expectedWait.mockReturnValue(false);
    expect(services.reaper.sweep().deadActors).toEqual([actor.id]);
    expect(handleDead).toHaveBeenCalledTimes(1);
    expect(handleDead).toHaveBeenCalledWith(actor.id, 'default');
    const invalidate = vi.spyOn(services.missionControl, 'invalidateStageTelemetry');
    onCrewTelemetry.mock.calls[0]![0]('default');
    onSharedTelemetry.mock.calls[0]![0]('shared:container-test');
    expect(invalidate.mock.calls).toEqual([['default'], ['shared:container-test']]);
    const app = buildApp(services);
    apps.push(app);
    const error = await app.inject({ method: 'POST', url: '/v1/actors', payload: {} });
    expect(error.statusCode).toBe(400);
    expect(protectedHttp).toHaveBeenCalledTimes(1);
    expectConstructed(allConstructed);
  });
});
