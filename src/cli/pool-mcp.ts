#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { Value } from '@sinclair/typebox/value';
import { readAutomationCredential } from '../config/shared-file';
import { poolInviteContract } from '../contracts/runner-pool';
import { sharedCorrelationId, sharedDefinition } from '../contracts/shared';
import { newCorrelationId } from '../domain/ids';
import { poolHttpUrl, readPoolJson } from './pool-network';

const tools = [
  poolInviteContract.create,
  poolInviteContract.join,
  poolInviteContract.quotaRelease,
  poolInviteContract.assignmentFailure,
  poolInviteContract.planningAuthority,
  poolInviteContract.gitState,
  poolInviteContract.runCharter,
  poolInviteContract.publication,
  poolInviteContract.artifactUpload,
];

export function createPoolBridge(coordinator: URL, credentialFile?: string): Server {
  const server = new Server(
    { name: 'postbox-pool-onboarding', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  const shutdown = new AbortController();
  server.onclose = () => shutdown.abort();
  const errorSchema = sharedDefinition('Error');
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ tool, description, inputSchema }) => ({
      name: tool,
      description,
      inputSchema,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const correlationId =
      sharedCorrelationId(params.arguments?.correlationId) ?? newCorrelationId();
    const failure = (code: string, message: string) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ code, message, correlationId }) }],
      isError: true,
    });
    const tool = tools.find(({ tool: name }) => name === params.name);
    if (!tool) return failure('NOT_FOUND', 'unknown tool');
    const headers = {
      'content-type': 'application/json',
      'x-correlation-id': correlationId,
    } as Record<string, string>;
    if (tool !== poolInviteContract.join && credentialFile) {
      try {
        headers.authorization = `Bearer ${readAutomationCredential(credentialFile)}`;
      } catch {
        return failure('UNAUTHENTICATED', 'invalid pool credential');
      }
    }
    try {
      const response = await fetch(new URL(tool.path, coordinator), {
        method: tool.method,
        redirect: 'error',
        headers,
        body: JSON.stringify(params.arguments ?? {}),
        signal: AbortSignal.any([shutdown.signal, extra.signal, AbortSignal.timeout(15_000)]),
      });
      const value = await readPoolJson(response);
      if (!Value.Check(response.ok ? tool.outputSchema : errorSchema, value))
        throw new Error('Invalid coordinator response');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        ...(!response.ok ? { isError: true } : {}),
      };
    } catch {
      throw new McpError(ErrorCode.InternalError, 'coordinator response unknown', {
        correlationId,
      });
    }
  });
  return server;
}

export async function runPoolMcp(args: string[]): Promise<void> {
  const [flag, endpoint, credentialFlag, credentialFile] = args;
  if (
    flag !== '--coordinator' ||
    !endpoint ||
    (args.length !== 2 &&
      (args.length !== 4 || credentialFlag !== '--credential-file' || !credentialFile))
  )
    throw new Error('Expected --coordinator URL with an optional --credential-file path');
  const coordinator = poolHttpUrl(endpoint);
  if (coordinator.pathname !== '/') throw new Error('Expected a coordinator origin');
  const server = createPoolBridge(coordinator, credentialFile);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runPoolMcp(process.argv.slice(2)).catch(() => {
    process.stderr.write('Pool MCP stopped: invalid configuration or bridge failure\n');
    process.exitCode = 1;
  });
}
