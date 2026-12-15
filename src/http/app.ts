import { registerConsultationRoutes } from './routes/consultations';
import { sharedCorrelationId } from '../contracts/shared';
import { registerSharedRoutes } from './routes/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { inputError } from '../contracts/crew-input';
import { protectedHttp } from './input-auth';
import { newCorrelationId } from '../domain/ids';
import { PostboxError, httpStatusForCode } from '../domain/errors';
import { logger } from '../obs/logger';
import type { Services } from '../services/container';
import { registerActorRoutes } from './routes/actors';
import { registerMessagingRoutes } from './routes/messaging';
import { registerCoordinationRoutes } from './routes/coordination';
import { registerCrewRoutes } from './routes/crew';
import { registerPreflightRoutes } from './routes/preflight';
import { registerModelsRoutes } from './routes/models';
import { registerTopicRoutes } from './routes/topics';
import { registerRequestReplyRoutes } from './routes/requestreply';
import { registerStorageRoutes } from './routes/storage';
import { registerMissionControlRoutes } from './routes/mission-control';
import { registerMissionControlWebRoutes } from './routes/mission-control-web';
import { registerFactoryPortalRoutes } from './routes/factory-portal';
import { getSharedPortalConfig } from '../config/shared-file';
import { PortalAuthService } from '../services/portal-auth';

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
  }
}

export interface BuildAppOptions {
  forceCloseConnections?: true;
  /** Factory Web Portal identity service (Spec 054); built from the private `portal` block when omitted. */
  portalAuth?: PortalAuthService;
  /** Public coordinator origin; the portal binds its OAuth redirect and browser Origin checks to it. */
  coordinatorUrl?: string;
}

export function buildApp(services: Services, options: BuildAppOptions = {}): FastifyInstance {
  // Portal options are wiring, not Fastify options, and must not reach the server constructor.
  const { portalAuth: providedPortalAuth, coordinatorUrl, ...serverOptions } = options;
  // Fastify's own request logging is disabled; lifecycle logging is done
  // explicitly via the structured `logger` (Principle V), keeping the instance
  // type free of a specialized logger provider.
  const app = Fastify({
    logger: false,
    routerOptions: { maxParamLength: 200 },
    ...serverOptions,
  });

  app.decorateRequest('correlationId', '');
  app.addHook('onRequest', (request, _reply, done) => {
    const header = request.headers['x-correlation-id'];
    request.correlationId =
      services.config.listenerProfile === 'shared'
        ? (sharedCorrelationId(header) ?? newCorrelationId())
        : typeof header === 'string' && header
          ? header
          : newCorrelationId();
    done();
  });

  app.setErrorHandler(
    (error: Error & { validation?: unknown; statusCode?: number }, request, reply) => {
      if (protectedHttp(services, request)) {
        const body = inputError(error, request.routeOptions.url?.endsWith('/:id/plan'));
        void reply.status(httpStatusForCode[body.code]).send(body);
        return;
      }
      if (error instanceof PostboxError) {
        void reply.status(httpStatusForCode[error.code]).send({
          code: error.code,
          message: error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      // Fastify schema validation failure → structured INVALID_BODY (never bare 400).
      if (error.validation) {
        void reply.status(400).send({
          code: services.config.listenerProfile === 'shared' ? 'BAD_REQUEST' : 'INVALID_BODY',
          message: services.config.listenerProfile === 'shared' ? 'invalid request' : error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      // A Fastify error carrying a 4xx status is a client error (bad body, empty
      // JSON, unsupported media type) — surface it as such instead of masking it
      // as a 500 that reads like an engine crash.
      if (
        typeof error.statusCode === 'number' &&
        error.statusCode >= 400 &&
        error.statusCode < 500
      ) {
        void reply.status(error.statusCode).send({
          code: services.config.listenerProfile === 'shared' ? 'BAD_REQUEST' : 'INVALID_BODY',
          message: services.config.listenerProfile === 'shared' ? 'invalid request' : error.message,
          correlationId: request.correlationId,
        });
        return;
      }
      logger.error({ err: error, correlationId: request.correlationId }, 'unhandled error');
      void reply.status(500).send({
        code: 'INTERNAL',
        message: 'internal error',
        correlationId: request.correlationId,
      });
    },
  );

  registerMissionControlWebRoutes(app, services);

  if (services.config.listenerProfile === 'shared') {
    app.addHook('onReady', async () => {
      services.shared?.webhooks.start();
    });
    app.addHook('onClose', async () => {
      await services.shared?.webhooks.stop();
    });
    registerSharedRoutes(app, services);
    registerMissionControlRoutes(app, services, '/v1');
    // Factory Web Portal (Spec 054 FR-004/FR-005): shared profile only, never under `legacy`.
    const portal = services.config.shared
      ? getSharedPortalConfig(services.config.shared)
      : undefined;
    const origin = coordinatorUrl ?? process.env.POSTBOX_POOL_COORDINATOR_URL;
    if (!providedPortalAuth && portal && !origin)
      throw new Error(
        'factory portal is configured but the coordinator origin is unknown; set POSTBOX_POOL_COORDINATOR_URL',
      );
    const portalAuth =
      providedPortalAuth ??
      (portal && services.config.shared && origin
        ? new PortalAuthService({
            store: services.store,
            shared: services.config.shared,
            coordinatorUrl: origin,
          })
        : undefined);
    registerFactoryPortalRoutes(app, { portalAuth, coordinatorUrl: origin });
    app.setNotFoundHandler((request, reply) =>
      reply.status(404).send({
        code: 'NOT_FOUND',
        message: 'route not found',
        correlationId: request.correlationId,
      }),
    );
    return app;
  }

  app.register(
    async (v1) => {
      registerActorRoutes(v1, services);
      registerMessagingRoutes(v1, services);
      registerCoordinationRoutes(v1, services);
      registerCrewRoutes(v1, services);
      registerPreflightRoutes(v1, services);
      registerMissionControlRoutes(v1, services);
      registerConsultationRoutes(v1, services);
      registerModelsRoutes(v1, services);
      registerTopicRoutes(v1, services);
      registerRequestReplyRoutes(v1, services);
      registerStorageRoutes(v1, services);
    },
    { prefix: '/v1' },
  );

  return app;
}
