import { loadConfig } from './config/config';
import { systemClock } from './domain/clock';
import { SqliteStore } from './store/sqlite/sqlite-store';
import { buildServices } from './services/container';
import { BbCliSpawner, FakeSpawner } from './services/spawner';
import { BbCliWaker, NoopWaker } from './services/waker';
import { buildApp } from './http/app';
import { createMcpServer } from './mcp/server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_TENANT } from './domain/types';
import { logger } from './obs/logger';

/**
 * Entrypoint. Wires config → store → services → HTTP + MCP. Two modes:
 *   postbox                — run the HTTP server (and, if stdio, an MCP server)
 *   postbox provision <t> <name>  — mint a tenant/actor/credential (multi-user)
 */
async function main(): Promise<void> {
  const config = loadConfig();
  if (config.listenerProfile === 'shared' && process.argv[2] === 'provision')
    throw new Error('legacy provisioning unavailable on shared profile');
  const store = new SqliteStore(config.dbPath);
  // POSTBOX_SPAWNER=none uses a fake spawner that records crew members without
  // launching real bb agents — for demos/dev where you drive the run via the API.
  // The real spawner/waker both drive bb agents via the bb CLI; the fake pair is
  // for demos/dev where the run is driven through the API with no real agents.
  const useFake = process.env.POSTBOX_SPAWNER === 'none';
  const spawner = useFake ? new FakeSpawner() : new BbCliSpawner();
  const waker = useFake ? new NoopWaker() : new BbCliWaker();
  const services = buildServices(config, store, systemClock, spawner, waker);

  const [subcommand, ...rest] = process.argv.slice(2);

  if (subcommand === 'provision') {
    const tenantId = rest[0] ?? DEFAULT_TENANT;
    const displayName = rest[1] ?? 'agent';
    const result = services.credentials.provision(tenantId, displayName);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    store.close();
    return;
  }

  // Background sweepers (unref'd; do not keep the process alive on their own).
  if (config.listenerProfile === 'legacy') {
    services.reaper.start(config.heartbeatIntervalMs);
    services.retention.start(Math.max(config.retentionMs, 60_000));
  }

  // Guard: unauthenticated (local) mode may only be exposed on loopback.
  if (config.authMode === 'local' && config.host !== '127.0.0.1' && config.host !== '::1') {
    throw new Error('local auth mode may only listen on loopback; set AUTH_MODE=multi to expose');
  }
  const app = buildApp(services);
  app.addHook('onClose', async () => {
    services.reaper.stop();
    services.retention.stop();
    await services.crew.stopReviewRecoveryLoop();
  });
  const address = await app.listen({ port: config.port, host: config.host });
  if (config.listenerProfile === 'legacy') {
    services.crew.startReviewRecoveryLoop(config.heartbeatIntervalMs);
  }
  let closeMcp: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    closing ??= (async () => {
      await closeMcp?.();
      await app.close();
      store.close();
    })();
    void closing.catch((err) => {
      logger.error({ err }, 'postbox shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  logger.info(
    { address, port: config.port, host: config.host, authMode: config.authMode },
    'postbox HTTP listening',
  );

  // Serve MCP over stdio when attached to a pipe (e.g. launched by bb/Claude),
  // bound to the actor named in POSTBOX_ACTOR (default tenant in local mode).
  if (config.listenerProfile === 'legacy' && !process.stdin.isTTY) {
    const ctx = {
      tenantId: process.env.POSTBOX_TENANT ?? DEFAULT_TENANT,
      actorId: process.env.POSTBOX_ACTOR ?? null,
    };
    const mcp = createMcpServer(services, ctx);
    closeMcp = () => mcp.close();
    await mcp.connect(new StdioServerTransport());
    logger.info('postbox MCP (stdio) connected');
  }
}

main().catch((err: unknown) => {
  logger.error({ err }, 'postbox failed to start');
  process.exitCode = 1;
});
