import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { MemoryStore } from '../../src/store/memory';
import { buildServices, type Services } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import type { AuthContext } from '../../src/http/auth';
import { createMcpServer } from '../../src/mcp/server';
import { FakeSpawner } from '../../src/services/spawner';

/**
 * Parity harness: one shared services/store instance with both an HTTP app and
 * MCP clients bound to specific actors, so a contract scenario can be exercised
 * over both transports and compared (Principle I, SC-008).
 */
export interface ParityHarness {
  services: Services;
  app: FastifyInstance;
  clock: FakeClock;
  /** An MCP client bound to the given actor context. */
  mcpFor(ctx: AuthContext): Promise<Client>;
  closeAll(): Promise<void>;
}

export async function makeParityHarness(overrides: Partial<Config> = {}): Promise<ParityHarness> {
  const config: Config = { ...loadConfig({ AUTH_MODE: 'local' }), ...overrides };
  const clock = new FakeClock();
  const store = new MemoryStore();
  const services = buildServices(config, store, clock, new FakeSpawner());
  const app = buildApp(services);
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

  const clients: Client[] = [];

  async function mcpFor(ctx: AuthContext): Promise<Client> {
    const server = createMcpServer(services, ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientTransport);
    clients.push(client);
    return client;
  }

  async function closeAll(): Promise<void> {
    try {
      for (const c of clients) await c.close();
    } finally {
      await app.close();
    }
  }

  return { services, app, clock, mcpFor, closeAll };
}

/** Call an MCP tool and parse its JSON text payload (or throw on isError). */
export async function callTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text: string }>;
  const text = content[0]?.text ?? 'null';
  const parsed = JSON.parse(text) as T;
  if (res.isError) {
    throw new Error(`tool ${name} error: ${text}`);
  }
  return parsed;
}

/** Call an MCP tool expecting a structured error; returns the parsed error body. */
export async function callToolExpectError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ code: string; message: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text: string }>;
  const parsed = JSON.parse(content[0]?.text ?? 'null') as { code: string; message: string };
  if (!res.isError) throw new Error(`expected error from ${name}, got ${content[0]?.text}`);
  return parsed;
}
