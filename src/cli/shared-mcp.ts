#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSharedBridge, readSharedRunnerConfiguration } from '../mcp/shared-bridge';

export async function runSharedMcp(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== '--config') throw new Error('Expected --config');
  const server = createSharedBridge(await readSharedRunnerConfiguration(args[1]!));
  const transport = new StdioServerTransport();
  let finish!: () => void;
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = () => finish();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdin.once('end', stop);
  try {
    await server.connect(transport);
    await stopped;
  } finally {
    await server.close();
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    process.stdin.removeListener('end', stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runSharedMcp(process.argv.slice(2)).catch(() => {
    process.stderr.write('Shared MCP stopped: invalid private configuration or bridge failure\n');
    process.exitCode = 1;
  });
}
