import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServices } from '../../src/services/container';
import { loadConfig } from '../../src/config/config';
import { MemoryStore } from '../../src/store/memory';
import { FakeClock } from '../../src/domain/clock';
import { FakeSpawner } from '../../src/services/spawner';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { callTool, callToolExpectError } from '../contract/harness';
import type { OrdinaryConsultationRuntime } from '../../src/domain/ordinary-consultation';
import type { OrdinaryExecution } from '../../specs/031-advisor-council/ordinary-schemas';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(multi = false) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-031-ordinary-transport-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new MemoryStore();
  const runtime = {
    hostId: 'engine',
    verifyTarget: vi.fn(async () => {}),
    catalog: vi.fn(async () => ({
      defaults: { provider: 'fixture', model: 'm', reasoningLevel: 'high' },
      providers: [],
    })),
    spawn: vi.fn(async () => ({ threadId: 'managed' })),
    send: vi.fn(async () => ({ kind: 'sent' as const })),
    get: vi.fn(async () => ({
      threadId: 'managed',
      projectId: 'p',
      environmentId: 'e',
      providerId: 'fixture',
      updatedAt: '1',
      state: 'idle' as const,
      runtimeState: 'idle' as const,
      queuedCount: 0,
      backgroundAgentCount: 0,
      reportedSettings: null,
    })),
    output: vi.fn(async () => null),
    deleteQueued: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  } satisfies OrdinaryConsultationRuntime;
  const services = buildServices(
    loadConfig({ AUTH_MODE: multi ? 'multi' : 'local' }),
    store,
    new FakeClock(),
    new FakeSpawner(),
    undefined,
    undefined,
    undefined,
    undefined,
    runtime,
  );
  cleanups.push(() => {
    services.consultations.dispose();
    store.close();
  });
  const app = buildApp(services);
  await app.ready();
  cleanups.push(() => app.close());
  const mcp = createMcpServer(services, { tenantId: 'default', actorId: 'owner' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await mcp.connect(st);
  const client = new Client({ name: 'ordinary-test', version: '1' });
  await client.connect(ct);
  cleanups.push(() => client.close());
  const body = {
    key: 'p',
    repoPath: dir,
    mode: 'advisor',
    question: 'question',
    scope: 'scope',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'source', identity: 'pin' }],
  };
  return { runtime, services, app, client, body };
}
it('shares execution ownership/replay/stop across actual HTTP and MCP transports', async () => {
  const { app, client, runtime, body } = await fixture();
  const prepare = await app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers: { 'x-postbox-actor': 'owner' },
    payload: body,
  });
  expect(prepare.statusCode, prepare.body).toBe(200);
  const { id } = prepare.json<{ id: string }>();
  const request = { id, projectId: 'p', environmentId: 'e' };
  const started = await callTool<OrdinaryExecution>(client, 'postbox_consultation_start', request);
  expect(started.roster[0]?.threadId).toBe('managed');
  const replay = await app.inject({
    method: 'POST',
    url: '/v1/consultations/start',
    headers: { 'x-postbox-actor': 'owner' },
    payload: request,
  });
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json()).toEqual(started);
  expect(runtime.spawn).toHaveBeenCalledTimes(1);
  const denied = await app.inject({
    method: 'POST',
    url: '/v1/consultations/progress',
    headers: { 'x-postbox-actor': 'other' },
    payload: { id },
  });
  expect(denied.statusCode).toBe(404);
  const stopped = await callTool<OrdinaryExecution>(client, 'postbox_consultation_stop', {
    id,
    key: 's',
    expectedRevision: started.revision,
    reason: 'done',
  });
  expect(stopped.status).toBe('stopped');
  expect(runtime.stop).toHaveBeenCalledTimes(1);
  expect(await callTool(client, 'postbox_consultation_progress', { id })).toEqual(stopped);
});
it('rejects unknown/coerced ordinary input on HTTP and all untrusted MCP labels in multi mode', async () => {
  const local = await fixture();
  const malformed = await local.app.inject({
    method: 'POST',
    url: '/v1/consultations/progress',
    headers: { 'x-postbox-actor': 'owner' },
    payload: { id: 12, extra: 'stripped?' },
  });
  expect(malformed.statusCode).toBe(400);
  const multi = await fixture(true);
  for (const name of ['progress', 'challenge', 'finish', 'stop', 'reconcile'])
    expect(
      (await callToolExpectError(multi.client, `postbox_consultation_${name}`, { id: 'p' })).code,
    ).toBe('FORBIDDEN');
  expect(multi.runtime.get).not.toHaveBeenCalled();
  expect(multi.runtime.spawn).not.toHaveBeenCalled();
});
