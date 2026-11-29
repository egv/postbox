import type { FastifyInstance } from 'fastify';
import { PREFLIGHT_MAX_BODY_BYTES, PREFLIGHT_PATH } from '../../contracts/preflight-charter';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerPreflightRoutes(app: FastifyInstance, services: Services): void {
  app.post(PREFLIGHT_PATH, { bodyLimit: PREFLIGHT_MAX_BODY_BYTES }, (request) =>
    services.preflight.run(requireCaller(resolveAuth(services, request)), request.body),
  );
}
