#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SharedRunner } from '../adapters/shared-runner';
import { readSharedRunnerConfiguration } from '../mcp/shared-bridge';

export async function runSharedRunner(args: string[], signal?: AbortSignal): Promise<void> {
  if (
    ![2, 4].includes(args.length) ||
    args[0] !== '--config' ||
    (args.length === 4 &&
      (args[2] !== '--coordinator-transport' || !['http', 'mcp'].includes(args[3]!)))
  )
    throw new Error(
      'Usage: shared-runner --config <private-config.json> [--coordinator-transport http|mcp]',
    );
  const path = args[1]!;
  const config = await readSharedRunnerConfiguration(path);
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  let runner: SharedRunner | undefined;
  let bridgePid: number | null = null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    if (args[3] === 'mcp') {
      client = new Client({ name: 'postbox-shared-supervisor', version: '0.1.0' });
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          fileURLToPath(new URL('./shared-mcp.ts', import.meta.url)),
          '--config',
          path,
        ],
        env: { TSX_DISABLE_CACHE: '1' },
        stderr: 'ignore',
      });
      await client.connect(transport);
      bridgePid = transport.pid;
      process.stderr.write(
        JSON.stringify({
          event: 'coordinator_bridge_started',
          at: new Date().toISOString(),
          pid: bridgePid,
        }) + '\n',
      );
    }
    runner = new SharedRunner(config, {
      ...(client ? { mcpClient: client } : {}),
      onEvent: (event) => process.stderr.write(JSON.stringify(event) + '\n'),
    });
    await runner.run(signal ?? controller.signal);
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await runner?.stop();
    await client?.close();
    await transport?.close();
    if (bridgePid)
      process.stderr.write(
        JSON.stringify({
          event: 'coordinator_bridge_closed',
          at: new Date().toISOString(),
          pid: bridgePid,
        }) + '\n',
      );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runSharedRunner(process.argv.slice(2)).catch(() => {
    process.stderr.write('Shared runner stopped: invalid configuration or supervisor failure\n');
    process.exitCode = 1;
  });
}
