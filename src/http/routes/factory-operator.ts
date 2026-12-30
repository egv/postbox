import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sharedCorrelationId } from '../../contracts/shared';
import { factoryOperatorCatalog } from '../../contracts/factory-operator';
import type { FactoryOperatorTool } from '../../contracts/factory-operator';
import { newCorrelationId } from '../../domain/ids';
import type { Services } from '../../services/container';
import { FactoryOperatorService } from '../../services/factory-operator';
import type { FactoryOperatorServiceOptions } from '../../services/factory-operator';
import { applyPrivateNoStoreHeaders } from './portal-http';

/** Every catalog path is `/v1/factory/<tool>`; the prefix scopes the hooks and the 404 below. */
const PREFIX = '/v1/factory';

/**
 * Mirror of the value-level screen in `services/factory-operator.ts`
 * (`SECRET_VALUE_PATTERNS`): the service refuses a credential-shaped correlation id, so the
 * route must never choose one for a response either (SC-003). Keep the two lists in step.
 */
const CREDENTIAL_SHAPED: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|xox[baprs]-|hf_|AIza)[A-Za-z0-9_-]{8,}/,
  /\b[a-z][a-z\d+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i,
  /\b[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/i,
];

/** Node refuses header values outside HTAB, printable ASCII and the Latin-1 block. */
function emittable(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code !== 0x09 && (code < 0x20 || code > 0xff)) return false;
  }
  return true;
}

/**
 * A correlation id this route may hand to the service and echo back. The shared Id contract
 * only bounds length, so a contract-valid id can still be un-emittable as a header (a bare
 * 500 after a committed mutation) or credential-shaped (a refused value echoed to the client).
 */
export function reflectableFactoryCorrelationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    sharedCorrelationId(value) !== undefined &&
    emittable(value) &&
    !CREDENTIAL_SHAPED.some((pattern) => pattern.test(value))
  );
}

const reflectable = reflectableFactoryCorrelationId;

/** `Authorization: Bearer <token>` and nothing else: no query, cookie or legacy fallback. */
function readBearer(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  return typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7).trim()
    : undefined;
}

/**
 * Query strings arrive as text. Only what the tool's own schema declares boolean or
 * numeric is coerced (so a numeric-looking id stays a string); everything else is left
 * for the strict validator to reject.
 */
function queryInput(tool: FactoryOperatorTool, query: unknown): Record<string, unknown> {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return {};
  const properties = (tool.inputSchema as { properties?: Record<string, { type?: unknown }> })
    .properties;
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => {
      const type = properties?.[key]?.type;
      if (typeof value === 'string') {
        if (type === 'boolean' && (value === 'true' || value === 'false'))
          return [key, value === 'true'];
        if ((type === 'integer' || type === 'number') && /^-?\d+$/.test(value))
          return [key, Number(value)];
      }
      return [key, value];
    }),
  );
}

/**
 * FR-003: every `/v1/factory/*` route, generated from the same catalog as the MCP bridge.
 * `FactoryOperatorService` is the only authority; it authenticates the bearer before it
 * touches any input, so nothing here falls back to anonymous or legacy access. Errors are
 * left to the app error handler, which maps `PostboxError` to `{ code, message,
 * correlationId }` with its HTTP status.
 */
export function registerFactoryOperatorRoutes(
  app: FastifyInstance,
  services: Services,
  options: FactoryOperatorService | FactoryOperatorServiceOptions = {},
): void {
  const service =
    options instanceof FactoryOperatorService
      ? options
      : new FactoryOperatorService(services, options);
  void app.register(
    async (scope) => {
      // Set before any handler or body parsing, so every response, errors included, is private.
      scope.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        applyPrivateNoStoreHeaders(reply);
        // The app hook derives this from `x-correlation-id` under the length-only contract.
        // Make it reflectable now, before an early error or the 404 can echo it.
        if (!reflectable(request.correlationId)) request.correlationId = newCorrelationId();
      });
      // A handler may promote a body or query correlation id; echo the final one. Never let
      // an un-emittable value reach the header: Node would turn it into a bare 500.
      scope.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload) => {
        if (!reflectable(request.correlationId)) request.correlationId = newCorrelationId();
        reply.header('x-correlation-id', request.correlationId);
        return payload;
      });
      for (const tool of factoryOperatorCatalog) {
        const route = {
          method: tool.http.method,
          url: tool.http.path.slice(PREFIX.length),
          handler: async (request: FastifyRequest, reply: FastifyReply) => {
            // Like /v1/shared/*: a valid correlation id in the body (or query) wins over the
            // header-derived one, but only once it is known to be reflectable. A requested id
            // that is not (over-long, un-emittable or credential-shaped) is left in the input,
            // where the service's own validation decides its fate, and never reaches a response.
            const source = (tool.http.method === 'GET' ? request.query : request.body) as
              Record<string, unknown> | undefined;
            const promoted = sharedCorrelationId(source?.correlationId);
            if (promoted && reflectable(promoted)) request.correlationId = promoted;
            // Only an absent body (a bodyless POST such as reconcile) defaults to `{}`; a
            // literal `null` or non-object is left for the strict validator to reject.
            const input =
              tool.http.method === 'GET'
                ? queryInput(tool, request.query)
                : request.body === undefined
                  ? {}
                  : request.body;
            // The service audits and logs with the same id the client will see echoed.
            return reply.send(
              await service.execute(tool.name, readBearer(request), input, request.correlationId),
            );
          },
        };
        // Mutations carry a body; reads carry none, so only writes need the body limit.
        scope.route(
          tool.http.method === 'POST'
            ? { ...route, bodyLimit: services.config.maxBodyBytes }
            : route,
        );
      }
      // An unknown sub-path or a wrong method under the prefix gets the same private headers
      // and structured envelope as the app's 404, instead of Fastify's bare default.
      scope.setNotFoundHandler((request, reply) =>
        reply.status(404).send({
          code: 'NOT_FOUND',
          message: 'route not found',
          correlationId: request.correlationId,
        }),
      );
    },
    { prefix: PREFIX },
  );
}
