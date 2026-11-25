import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCrewTools } from '../../bb-plugin-postbox/crew-tools';
import plugin from '../../bb-plugin-postbox/server';
import { startFakeCommittedService } from './committed-service';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner } from '../../src/services/spawner';
import { createSupervisorProofAuthority } from '../../src/services/supervisor-proof';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { FakeWaker } from '../../tests/helpers';

const context = { threadId: 'thr_response_owner', projectId: 'prj_response_owner', signal: new AbortController().signal };
const owner = { tenantId: 'default', actorId: `postbox-supervisor:${context.threadId}` };
type Damage = 'read_failure' | 'null' | 'missing_id' | 'wrong_supervision' | 'legacy' | 'non_timestamp' | 'impossible_day' | 'accepted';

describe.each(['memory', 'sqlite'] as const)('029 committed start response %s', (backend) => {
  let directory: string;
  let store: Store;
  let spawner: FakeSpawner;
  let services: ReturnType<typeof buildServices>;
  let app: ReturnType<typeof buildApp>;
  let authority: ReturnType<typeof createSupervisorProofAuthority>;
  let host: ReturnType<typeof createFakePluginHost>;
  let baseUrl: string;
  let posts: number;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-029-response-'));
    store = backend === 'memory' ? new MemoryStore() : new SqliteStore(join(directory, 'synthetic.sqlite'));
    spawner = new FakeSpawner();
    const clock = new FakeClock();
    authority = createSupervisorProofAuthority(store, clock);
    services = buildServices(loadConfig({ AUTH_MODE: 'local' }), store, clock, spawner, new FakeWaker(),
      new FakeThreadResolver({ [context.threadId]: directory }, [], false, { [context.threadId]: context.projectId }),
      new FakeProjectResolver(), { verify: authority.verify, wake: async () => {} });
    app = buildApp(services);
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    host = createFakePluginHost({ pluginId: 'postbox', dataDir: join(directory, 'host'),
      settings: { engineBaseUrl: baseUrl, organizeCrewThreads: false, hideCrewThreads: false } });
    posts = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await host.harness.lifecycle.dispose();
    services.crew.supervision.stopMaintenance();
    authority.close();
    await services.crew.stopReviewRecoveryLoop();
    await app.close();
    if (store instanceof SqliteStore) store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function damageResponse(damage: Damage, path: string) {
    const actualFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const response = await actualFetch(input, init);
      if (new URL(String(input)).pathname !== path || init?.method !== 'POST') return response;
      posts++;
      expect(response.status).toBe(201);
      const correct = await response.json() as Record<string, unknown>;
      expect(store.listCrewRuns('default')).toHaveLength(1);
      if (damage === 'read_failure') return new Response(new ReadableStream({ start(controller) {
        controller.error(new TypeError('synthetic response body interrupted after committed headers'));
      } }), { status: 201 });
      let body: unknown = null;
      if (damage === 'non_timestamp') body = { ...correct, createdAt: '0' };
      if (damage === 'impossible_day') body = { ...correct, createdAt: '2026-02-30T12:00:00.000Z' };
      if (damage === 'accepted') body = correct;
      if (damage === 'missing_id') body = { ...correct, id: undefined };
      if (damage === 'wrong_supervision') body = { ...correct, supervision: correct.supervision === 'supervised' ? 'unbound' : 'supervised' };
      if (damage === 'legacy') {
        const { id, state, createdAt } = correct;
        body = { id, state, createdAt };
      }
      return new Response(JSON.stringify(body), { status: damage === 'accepted' ? 202 : 201, headers: { 'content-type': 'application/json' } });
    });
  }

  it.each(['read_failure', 'null', 'missing_id', 'wrong_supervision', 'non_timestamp', 'impossible_day', 'accepted'] as const)('native refuses incomplete committed receipt: %s', async (damage) => {
    registerCrewTools(host.bb, { baseUrl, token: '', issueSupervisorProof: authority.issue });
    damageResponse(damage, '/v1/crew/runs/from-thread');
    const result = await host.harness.behavior.callAgentTool('postbox_start_crew',
      { brief: 'committed native response fixture', supervision: 'required' }, context);
    expect(result).toMatchObject({ isError: true });
    const text = JSON.stringify(result);
    expect(text).toContain('non-idempotent');
    expect(text).toContain('postbox_supervision');
    expect(text).not.toContain('Started crew run');
    expect(text).not.toContain('(unknown)');
    expect(posts).toBe(1);
    expect(spawner.requests).toHaveLength(1);
    const run = store.listCrewRuns('default')[0]!;
    const query = services.crew.supervision.query(owner, authority.issue(context), {});
    expect(query.runs).toEqual([expect.objectContaining({ id: run.id, state: 'planning' })]);
  });

  it.each(['read_failure', 'null', 'missing_id', 'wrong_supervision', 'non_timestamp', 'impossible_day', 'accepted'] as const)('CLI refuses incomplete committed receipt: %s', async (damage) => {
    await plugin(host.bb);
    await startFakeCommittedService(host);
    damageResponse(damage, '/v1/crew/runs');
    const result = await host.harness.behavior.runCli(['crew', 'committed CLI response fixture',
      '--repo', directory, '--project', context.projectId], context);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('non-idempotent');
    expect(result.stdout ?? '').not.toContain('Started crew run');
    expect(posts).toBe(1);
    expect(spawner.requests).toHaveLength(1);
    expect(store.listCrewRuns('default')).toHaveLength(1);
  });

  it('native retains required supervised success with a valid receipt', async () => {
    registerCrewTools(host.bb, { baseUrl, token: '', issueSupervisorProof: authority.issue });
    const result = await host.harness.behavior.callAgentTool('postbox_start_crew',
      { brief: 'valid native response fixture', supervision: 'required' }, context);
    expect(typeof result).toBe('string');
    expect(result).toContain(store.listCrewRuns('default')[0]!.id);
    expect(result).toContain('supervision=supervised');
    expect(spawner.requests).toHaveLength(1);
  });

  it('native accepts a valid legacy external receipt as explicitly unbound', async () => {
    registerCrewTools(host.bb, { baseUrl, token: '' });
    damageResponse('legacy', '/v1/crew/runs/from-thread');
    const result = await host.harness.behavior.callAgentTool('postbox_start_crew',
      { brief: 'legacy external native response fixture' }, context);
    expect(typeof result).toBe('string');
    expect(result).toContain(store.listCrewRuns('default')[0]!.id);
    expect(result).toContain('supervision=unbound');
    expect(posts).toBe(1);
    expect(spawner.requests).toHaveLength(1);
  });

  it('CLI accepts a valid legacy external receipt as explicitly unbound', async () => {
    await plugin(host.bb);
    await startFakeCommittedService(host);
    damageResponse('legacy', '/v1/crew/runs');
    const result = await host.harness.behavior.runCli(['crew', 'legacy external CLI response fixture',
      '--repo', directory, '--project', context.projectId], context);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(store.listCrewRuns('default')[0]!.id);
    expect(result.stdout).toContain('supervision=unbound');
    expect(posts).toBe(1);
    expect(spawner.requests).toHaveLength(1);
  });
});
