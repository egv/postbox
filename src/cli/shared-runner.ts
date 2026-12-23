#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SharedRunner } from '../adapters/shared-runner';
import {
  loadVerificationInstallation,
  type LoadedVerificationInstallation,
} from '../config/verification-installation';
import { readSharedRunnerConfiguration } from '../mcp/shared-bridge';

const USAGE =
  'Usage: shared-runner --config <private-config.json> [--coordinator-transport http|mcp] [--verification-config <private-verification-config.json>]';

interface ParsedArgs {
  configPath: string;
  transport: 'http' | 'mcp';
  verificationConfigPath?: string;
}

function parseSharedRunnerArgs(args: string[]): ParsedArgs {
  let configPath: string | undefined;
  let transport: 'http' | 'mcp' | undefined;
  let verificationConfigPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config') {
      const value = args[i + 1];
      if (configPath !== undefined || !value || value.startsWith('--')) {
        throw new Error(USAGE);
      }
      configPath = value;
      i += 1;
      continue;
    }
    if (arg === '--coordinator-transport') {
      const value = args[i + 1];
      if (transport !== undefined || (value !== 'http' && value !== 'mcp')) {
        throw new Error(USAGE);
      }
      transport = value;
      i += 1;
      continue;
    }
    if (arg === '--verification-config') {
      const value = args[i + 1];
      if (verificationConfigPath !== undefined || !value || value.startsWith('--')) {
        throw new Error(USAGE);
      }
      verificationConfigPath = value;
      i += 1;
      continue;
    }
    throw new Error(USAGE);
  }

  if (!configPath) throw new Error(USAGE);
  return {
    configPath,
    transport: transport ?? 'http',
    ...(verificationConfigPath !== undefined ? { verificationConfigPath } : {}),
  };
}

export async function runSharedRunner(args: string[], signal?: AbortSignal): Promise<void> {
  const parsed = parseSharedRunnerArgs(args);
  const config =
    parsed.verificationConfigPath === undefined
      ? await readSharedRunnerConfiguration(parsed.configPath)
      : await readSharedRunnerConfiguration(parsed.configPath, { allowEmptyProfiles: true });

  let verification: LoadedVerificationInstallation | undefined;
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  let runner: SharedRunner | undefined;
  let bridgePid: number | null = null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    if (parsed.verificationConfigPath !== undefined) {
      verification = loadVerificationInstallation(parsed.verificationConfigPath, {
        scopeId: config.scopeId,
        hostId: config.hostId,
        credentialFile: config.credentialFile,
        hasProviderProfiles: config.profiles.length > 0,
        checkoutRoots: config.workspaces.map((workspace) => workspace.root),
      });
      if (config.profiles.length === 0 && verification.mode !== 'verifier_executor') {
        throw new Error('Empty profiles require verifier_executor verification configuration');
      }
      if (config.profiles.length > 0 && verification.mode === 'verifier_executor') {
        throw new Error('Provider profiles cannot cohabit with verifier_executor configuration');
      }
    }

    if (parsed.transport === 'mcp') {
      client = new Client({ name: 'postbox-shared-supervisor', version: '0.1.0' });
      const allowEmptyBridge =
        config.profiles.length === 0 && verification?.mode === 'verifier_executor';
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          fileURLToPath(new URL('./shared-mcp.ts', import.meta.url)),
          '--config',
          parsed.configPath,
          ...(allowEmptyBridge ? ['--allow-empty-profiles'] : []),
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
      ...(verification
        ? {
            verificationReadiness: verification.verificationReadiness,
            ...(verification.verificationExecutor
              ? { verificationExecutor: verification.verificationExecutor }
              : {}),
          }
        : {}),
      onEvent: (event) => process.stderr.write(JSON.stringify(event) + '\n'),
    });
    await runner.run(signal ?? controller.signal);
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    try {
      await runner?.stop();
    } finally {
      try {
        await client?.close();
      } finally {
        try {
          await transport?.close();
        } finally {
          verification?.dispose();
        }
      }
    }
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
