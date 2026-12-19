import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Value } from '@sinclair/typebox/value';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import {
  containsSecretField,
  FactoryOperatorErrorSchema,
  factoryOperatorCatalog,
  type FactoryOperatorTool,
} from '../contracts/factory-operator';
import { sharedCorrelationId } from '../contracts/shared';
import { newCorrelationId } from '../domain/ids';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_CREDENTIAL_BYTES = 8192;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** HTTPS, or loopback HTTP for local tests: an origin with no path, query or credentials. */
export function validateCoordinatorUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Expected a valid coordinator origin');
  }
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(
      'Expected an HTTPS or loopback HTTP coordinator origin without embedded credentials',
    );
  return url;
}

/**
 * Re-read on every call; neither environment nor tool arguments provide authentication.
 * `lstat` rejects symlinks and loose permissions, `realpath` rejects non-canonical paths,
 * `O_NOFOLLOW` closes the lstat→open race, and the descriptor's `fstat` must describe the
 * same single-link owner-only file before any byte is returned. Failures never include
 * file contents.
 */
export async function readOperatorCredential(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Expected an absolute operator credential path');
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    info.size > MAX_CREDENTIAL_BYTES ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error('Expected a canonical owner-only operator credential file');
  if ((await realpath(path)) !== path)
    throw new Error('Expected a canonical owner-only operator credential file');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > MAX_CREDENTIAL_BYTES ||
      stat.dev !== info.dev ||
      stat.ino !== info.ino ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('Expected a canonical owner-only operator credential file');
    // Read one byte past the bound so a file that grew after fstat is still rejected.
    const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_CREDENTIAL_BYTES)
      throw new Error('Expected a canonical owner-only operator credential file');
    const bearer = buffer.subarray(0, bytesRead).toString('utf8').trim();
    if (!/^\S{1,8192}$/.test(bearer)) throw new Error('Expected an operator bearer token');
    return bearer;
  } finally {
    await handle.close();
  }
}

/** Bounded streaming read; an oversized or malformed body is a transport failure. */
async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing coordinator response body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('coordinator response exceeds byte limit');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid coordinator response');
  return value;
}

/** TypeBox validates shape, not content. Fixed-shape fail-closed screen so a
 * misbehaving coordinator can never place a credential, key or PEM into an LLM
 * transcript. Formats follow the repository's existing scrub rules
 * (mission-control-web.ts, red-flags.ts). The lookbehind keeps prefix rules from
 * firing inside base64url tokens, and the one-time invite code is screened out. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{4,}-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}/i,
  /:\/\/[^\s:@/]+:[^\s@/]+@/,
  /(?<![A-Za-z0-9_-])sk-[\w-]{12,}/,
  /(?<![A-Za-z0-9_-])tok_[\w-]{8,}/,
  /(?<![A-Za-z0-9_-])gh[pousr]_[\w-]{12,}/,
  /(?<![A-Za-z0-9_-])github_pat_[\w-]{12,}/,
  /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}/,
  /(?<![A-Za-z0-9_-])xox[baprs]-[\w-]{10,}/,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];
export function containsSecretMaterial(text: string, ...secrets: string[]): boolean {
  for (const secret of secrets)
    if (secret && (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1))))
      return true;
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export interface FactoryMcpBridgeOptions {
  coordinatorUrl: URL;
  credentialFile: string;
}

/** This process has no Store or service: each call re-reads the credential and hits the same
 * authenticated REST listener, so `/v1/factory/*` remains the single authorization point. */
export function createFactoryMcpBridge(options: FactoryMcpBridgeOptions): Server {
  const coordinator = validateCoordinatorUrl(options.coordinatorUrl.href);
  const server = new Server(
    { name: 'postbox-factory-operator', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  const shutdown = new AbortController();
  server.onclose = () => shutdown.abort();
  const tools = new Map<string, FactoryOperatorTool>(
    factoryOperatorCatalog.map((tool) => [tool.name, tool]),
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: factoryOperatorCatalog.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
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
    const args: Record<string, unknown> = request.params.arguments ?? {};
    // Same strict validator as the HTTP route; reject before any network round-trip.
    if (!Value.Check(tool.inputSchema, args)) return failure('BAD_REQUEST', 'invalid arguments');
    if (containsSecretField(args) || containsSecretMaterial(JSON.stringify(args)))
      return failure('BAD_REQUEST', 'arguments contain prohibited secret material');
    let bearer: string;
    try {
      bearer = await readOperatorCredential(options.credentialFile);
    } catch {
      return failure('UNAUTHENTICATED', 'invalid operator credential');
    }
    try {
      const url = new URL(tool.http.path, coordinator);
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearer}`,
        'x-correlation-id': correlationId,
      };
      let body: string | undefined;
      if (tool.http.method === 'GET') {
        for (const [key, value] of Object.entries(args))
          if (value !== undefined) url.searchParams.set(key, String(value));
      } else {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(args);
      }
      const response = await fetch(url, {
        method: tool.http.method,
        redirect: 'error',
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.any([shutdown.signal, extra.signal, AbortSignal.timeout(15_000)]),
      });
      const value = await readBoundedJson(response);
      if (!Value.Check(response.ok ? tool.outputSchema : FactoryOperatorErrorSchema, value))
        throw new Error('invalid coordinator response');
      const { inviteCode } = value as { inviteCode?: unknown };
      // The one-time join code is intentional output; everything around it is screened.
      const text =
        tool.name === 'factory_invite_create' && typeof inviteCode === 'string' && inviteCode
          ? JSON.stringify(value).split(inviteCode).join('<invite-code>')
          : JSON.stringify(value);
      if (containsSecretField(value) || containsSecretMaterial(text, bearer))
        throw new McpError(ErrorCode.InternalError, 'coordinator response rejected', {
          correlationId,
          reason: 'secret-material',
        });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        ...(!response.ok ? { isError: true } : {}),
      };
    } catch (error) {
      if (error instanceof McpError) throw error;
      // No HTTP result is known. Keep this a transport failure so an agent never
      // mistakes an unknown mutation outcome for a denial or a success.
      throw new McpError(ErrorCode.InternalError, 'coordinator response unknown', {
        correlationId,
      });
    }
  });
  return server;
}
