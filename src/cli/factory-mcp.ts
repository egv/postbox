#!/usr/bin/env node
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createFactoryMcpBridge, validateCoordinatorUrl } from '../mcp/factory-bridge';

export interface FactoryMcpOptions {
  coordinator: URL;
  credentialFile: string;
  printConfig: boolean;
}

const USAGE =
  'Expected --coordinator URL and --credential-file PATH with an optional --print-config';

/** Strict: known flags only, each given once, values never omitted or another flag. */
export function parseFactoryMcpArgs(args: string[]): FactoryMcpOptions {
  const seen = new Map<string, string | true>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index] ?? '';
    if (flag === '--print-config') {
      if (seen.has(flag)) throw new Error(`${flag} may be given only once`);
      seen.set(flag, true);
      continue;
    }
    if (flag !== '--coordinator' && flag !== '--credential-file') throw new Error(USAGE);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    if (seen.has(flag)) throw new Error(`${flag} may be given only once`);
    seen.set(flag, value);
    index++;
  }
  const coordinator = seen.get('--coordinator');
  const credentialFile = seen.get('--credential-file');
  if (typeof coordinator !== 'string' || typeof credentialFile !== 'string') throw new Error(USAGE);
  return {
    coordinator: validateCoordinatorUrl(coordinator),
    credentialFile,
    printConfig: seen.has('--print-config'),
  };
}

/** Pure path and URL formatting: the credential file is never stat'ed, resolved on disk or read. */
export function buildFactoryMcpConfigSnippet(options: {
  coordinator: URL;
  credentialFile: string;
}): string {
  return (
    JSON.stringify(
      {
        mcpServers: {
          'postbox-factory-operator': {
            command: 'postbox',
            args: [
              'factory-mcp',
              '--coordinator',
              validateCoordinatorUrl(options.coordinator.href).origin,
              '--credential-file',
              resolve(options.credentialFile),
            ],
          },
        },
      },
      null,
      2,
    ) + '\n'
  );
}

export async function runFactoryMcp(args: string[]): Promise<void> {
  const options = parseFactoryMcpArgs(args);
  if (options.printConfig) {
    process.stdout.write(buildFactoryMcpConfigSnippet(options));
    return;
  }
  const server = createFactoryMcpBridge({
    coordinatorUrl: options.coordinator,
    credentialFile: options.credentialFile,
  });
  const transport = new StdioServerTransport();
  let finish!: () => void;
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  process.once('SIGTERM', finish);
  process.once('SIGINT', finish);
  process.stdin.once('end', finish);
  try {
    await server.connect(transport);
    await stopped;
  } finally {
    await server.close();
    process.removeListener('SIGTERM', finish);
    process.removeListener('SIGINT', finish);
    process.stdin.removeListener('end', finish);
  }
}

/** esbuild inlines this module into the shipped `postbox` client and rewrites
 * `import.meta.url` to the bundle's own, so a bare URL-equality guard would run a
 * second time inside the bundle. Execute directly only when this file is the entry. */
const entry = process.argv[1];
if (
  entry &&
  basename(entry).replace(/\.[cm]?[jt]s$/, '') === 'factory-mcp' &&
  import.meta.url === pathToFileURL(entry).href
) {
  void runFactoryMcp(process.argv.slice(2)).catch(() => {
    process.stderr.write('Factory MCP stopped: invalid configuration or bridge failure\n');
    process.exitCode = 1;
  });
}
