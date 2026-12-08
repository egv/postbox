import { registerConsultationRoutes } from './routes/consultations';
import { sharedCorrelationId } from '../contracts/shared';
import { registerSharedRoutes } from './routes/shared';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { requireCaller, resolveAuth } from './auth';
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
import { registerDoctorRoutes } from './routes/doctor';
import { registerPreflightRoutes } from './routes/preflight';
import { registerModelsRoutes } from './routes/models';
import { registerTopicRoutes } from './routes/topics';
import { registerRequestReplyRoutes } from './routes/requestreply';
import { registerStorageRoutes } from './routes/storage';
import { registerMissionControlRoutes } from './routes/mission-control';
import { registerMissionControlWebRoutes } from './routes/mission-control-web';

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
  }
}

function isCrewStart(request: FastifyRequest): boolean {
  const path = request.routeOptions.url;
  return (
    request.method === 'POST' && (path === '/v1/crew/runs' || path === '/v1/crew/runs/from-thread')
  );
}

export function buildApp(
  services: Services,
  options: { forceCloseConnections?: true } = {},
): FastifyInstance {
  // Fastify's own request logging is disabled; lifecycle logging is done
  // explicitly via the structured `logger` (Principle V), keeping the instance
  // type free of a specialized logger provider.
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 200 }, ...options });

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
        // Native starts keep their protected error shape when drain holds admission.
        const body =
          isCrewStart(request) &&
          error instanceof PostboxError &&
          error.code === 'CONFLICT' &&
          error.message === 'engine is draining for maintenance'
            ? { code: error.code, message: error.message, detail: 'coordination_hold' }
            : inputError(error, request.routeOptions.url?.endsWith('/:id/plan'));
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
      v1.addHook('preHandler', async (request) => {
        if (!isCrewStart(request)) return;
        requireCaller(resolveAuth(services, request));
        services.doctor.assertRunAdmissionAllowed();
      });
      registerActorRoutes(v1, services);
      registerMessagingRoutes(v1, services);
      registerCoordinationRoutes(v1, services);
      registerCrewRoutes(v1, services);
      registerDoctorRoutes(v1, services);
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
