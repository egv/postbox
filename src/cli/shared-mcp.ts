#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSharedBridge, readSharedRunnerConfiguration } from '../mcp/shared-bridge';

export async function runSharedMcp(args: string[]): Promise<void> {
  let configPath: string | undefined;
  let allowEmptyProfiles = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config') {
      const value = args[i + 1];
      if (configPath !== undefined || !value || value.startsWith('--')) {
        throw new Error('Expected --config <path> [--allow-empty-profiles]');
      }
      configPath = value;
      i += 1;
      continue;
    }
    if (arg === '--allow-empty-profiles') {
      if (allowEmptyProfiles) {
        throw new Error('Expected --config <path> [--allow-empty-profiles]');
      }
      allowEmptyProfiles = true;
      continue;
    }
    throw new Error('Expected --config <path> [--allow-empty-profiles]');
  }
  if (!configPath) throw new Error('Expected --config <path> [--allow-empty-profiles]');
  const server = createSharedBridge(
    await readSharedRunnerConfiguration(configPath, { allowEmptyProfiles }),
  );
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
