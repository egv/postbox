import { lstat, readFile, realpath } from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { validateRunnerConfiguration, type RunnerConfiguration } from '../adapters/shared-runner';
import { poolInviteContract } from '../contracts/runner-pool';
import {
  sharedCatalog,
  sharedCorrelationId,
  sharedSchema,
  sharedDefinition,
} from '../contracts/shared';
import { conforms } from '../contracts/validation';
import type { SharedOperation } from '../domain/shared';
import { newCorrelationId } from '../domain/ids';

const MAX_BYTES = 1024 * 1024;

async function privateFile(path: string, maxBytes: number): Promise<string> {
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.mode & 0o077 ||
    info.size > maxBytes ||
    (await realpath(path)) !== path ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error('Expected canonical owner-only file');
  return readFile(path, 'utf8');
}

export interface ReadSharedRunnerConfigurationOptions {
  allowEmptyProfiles?: boolean;
}

export async function readSharedRunnerConfiguration(
  path: string,
  options?: ReadSharedRunnerConfigurationOptions,
): Promise<RunnerConfiguration> {
  return validateRunnerConfiguration(
    JSON.parse(await privateFile(path, MAX_BYTES)),
    false,
    options?.allowEmptyProfiles === true,
  );
}

/** This process has no Store or service: each call uses the same authenticated REST listener. */
export function createSharedBridge(config: RunnerConfiguration): Server {
  const server = new Server(
    { name: 'postbox-shared-bridge', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  const shutdown = new AbortController();
  server.onclose = () => shutdown.abort();
  const bundleTools = [
    poolInviteContract.verificationBundleUpload,
    poolInviteContract.verificationBundleRead,
  ];
  type BridgeTool = {
    name: string;
    description: string;
    path: string;
    inputSchema: unknown;
    outputSchema: Parameters<typeof conforms>[0];
    maxRequestBytes: number;
    maxResponseBytes: number;
    timeoutMs: number;
  };
  const errorSchema = sharedDefinition('Error');
  const toolList: BridgeTool[] = [
    ...sharedCatalog.map((tool) => ({
      name: tool.name,
      description: tool.description,
      path: tool.http.path,
      inputSchema: sharedSchema(tool.name.slice('postbox_shared_'.length) as SharedOperation),
      outputSchema: sharedDefinition(tool.outputSchema.$ref.replace('#/$defs/', '')),
      maxRequestBytes: MAX_BYTES,
      maxResponseBytes: MAX_BYTES,
      timeoutMs: 10000,
    })),
    ...bundleTools.map((tool) => ({
      name: tool.tool,
      description: tool.description,
      path: tool.path,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      maxRequestBytes: 'bodyLimit' in tool ? tool.bodyLimit : MAX_BYTES,
      maxResponseBytes: tool.maxResponseBytes,
      timeoutMs: 30000,
    })),
  ];
  const tools = new Map(toolList.map((tool) => [tool.name, tool]));
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolList.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const correlationId =
      sharedCorrelationId(request.params.arguments?.correlationId) ?? newCorrelationId();
    const failure = (code: string, message: string) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ code, message, correlationId }) }],
      isError: true,
    });
    const tool = tools.get(request.params.name);
    if (!tool) return failure('NOT_FOUND', 'unknown tool');
    let bearer: string;
    try {
      // Re-read on every request; neither environment nor tool arguments provide authentication.
      bearer = (await privateFile(config.credentialFile, 8192)).trim();
      if (!bearer || /\s/.test(bearer)) return failure('UNAUTHENTICATED', 'invalid credential');
    } catch {
      return failure('UNAUTHENTICATED', 'invalid credential');
    }
    try {
      const framedRequestBytes = Buffer.byteLength(
        JSON.stringify({
          jsonrpc: '2.0',
          id: extra.requestId,
          method: 'tools/call',
          params: request.params,
        }),
        'utf8',
      );
      if (framedRequestBytes > tool.maxRequestBytes) {
        return failure('INVALID_BODY', 'framed MCP request exceeds size limit');
      }
      const response = await fetch(new URL(tool.path, config.coordinatorUrl), {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(request.params.arguments ?? {}),
        signal: AbortSignal.any([
          shutdown.signal,
          extra.signal,
          AbortSignal.timeout(tool.timeoutMs),
        ]),
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error('invalid coordinator response');
      let bytes = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > tool.maxResponseBytes) throw new Error('invalid coordinator response');
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel();
      }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('invalid coordinator response');
      // Match public JSON Schema code-point bounds while retaining URI/time formats.
      if (!conforms(response.ok ? tool.outputSchema : errorSchema, value, true))
        throw new Error('invalid coordinator response');
      const mcpResult = {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        ...(!response.ok ? { isError: true } : {}),
      };
      const framedResponseBytes = Buffer.byteLength(
        JSON.stringify({
          jsonrpc: '2.0',
          id: extra.requestId,
          result: mcpResult,
        }),
        'utf8',
      );
      if (framedResponseBytes > tool.maxResponseBytes) {
        throw new Error('framed MCP response exceeds size limit');
      }
      return mcpResult;
    } catch {
      // No HTTP result is known. Keep this a transport failure so supervisors can
      // retry the unchanged idempotency envelope, rather than treating it as a denial.
      throw new McpError(ErrorCode.InternalError, 'coordinator response unknown', {
        correlationId,
      });
    }
  });
  return server;
}
