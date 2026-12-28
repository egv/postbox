import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PostboxError } from '../../domain/errors';
import { newCorrelationId } from '../../domain/ids';
import type { Services } from '../../services/container';
import type {
  FactoryOperatorService,
  FactoryAuthenticatedOperatorTool,
} from '../../services/factory-operator';
import type { AuthenticateFactoryOperator } from '../../services/factory-repositories';
import { PORTAL_SESSION_COOKIE, type PortalAuthService } from '../../services/portal-auth';
import { createPortalSessionGuard } from './factory-portal';
import { reflectableFactoryCorrelationId } from './factory-operator';
import { applyPrivateNoStoreHeaders, readCookieToken } from './portal-http';

const PREFIX = '/v1/portal/factory';

/** Deliberately independent of the catalog: new factory tools are never portal routes by default. */
const operations = [
  ['GET', '/repositories', 'factory_repositories_list'],
  ['GET', '/scopes', 'factory_scopes_list'],
  ['GET', '/repositories/labels', 'factory_repository_labels_list'],
  ['POST', '/repositories/onboard', 'factory_repository_onboard'],
  ['POST', '/scopes/settings', 'factory_scope_settings_update'],
  ['POST', '/repositories/labels/ensure', 'factory_repository_label_ensure'],
  ['POST', '/invites/create', 'factory_invite_create'],
] as const satisfies ReadonlyArray<
  readonly ['GET' | 'POST', string, FactoryAuthenticatedOperatorTool]
>;

/** Browser onboarding uses the same service as bearer clients, with server-owned session authority. */
export function registerPortalFactoryRoutes(
  app: FastifyInstance,
  services: Services,
  factory: FactoryOperatorService,
  portalAuth?: PortalAuthService,
): void {
  const guard = portalAuth ? createPortalSessionGuard(portalAuth) : undefined;
  const contexts = new WeakMap<FastifyRequest, AuthenticateFactoryOperator>();
  void app.register(
    async (scope) => {
      scope.addHook('onRequest', async (request, reply) => {
        applyPrivateNoStoreHeaders(reply, { nosniff: true });
        reply.header('cache-control', 'private, no-store');
        if (!reflectableFactoryCorrelationId(request.correlationId))
          request.correlationId = newCorrelationId();
      });
      scope.addHook('onSend', async (request, reply, payload) => {
        if (!reflectableFactoryCorrelationId(request.correlationId))
          request.correlationId = newCorrelationId();
        reply.header('x-correlation-id', request.correlationId);
        return payload;
      });
      for (const [method, url, tool] of operations) {
        scope.route({
          method,
          url,
          ...(method === 'POST' ? { bodyLimit: services.config.maxBodyBytes } : {}),
          // Gate before parsing bodies or invoking factory operations. Mutation guards validate
          // Origin, cookie signature and CSRF before loading or refreshing durable session state.
          onRequest: async (request) => {
            if (!portalAuth || !guard)
              throw new PostboxError('UNSUPPORTED_CAPABILITY', 'factory portal is not configured');
            const authenticated = await (method === 'POST'
              ? guard.requireMutation(request)
              : guard.requireSession(request));
            if (authenticated.session.role !== 'operator')
              throw new PostboxError('FORBIDDEN', 'factory operator authority required');
            contexts.set(
              request,
              portalAuth.factoryOperatorContext(readCookieToken(request, PORTAL_SESSION_COOKIE)),
            );
          },
          handler: async (request, reply) => {
            const input =
              method === 'GET' ? request.query : request.body === undefined ? {} : request.body;
            const correlation = (input as { correlationId?: unknown } | null)?.correlationId;
            if (reflectableFactoryCorrelationId(correlation)) request.correlationId = correlation;
            return reply.send(
              await factory.executeAuthenticatedOperator(
                tool,
                contexts.get(request)!,
                input,
                request.correlationId,
              ),
            );
          },
        });
      }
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
