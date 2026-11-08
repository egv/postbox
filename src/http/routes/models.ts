import type { FastifyInstance } from 'fastify';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';
import type { ModelsResponse } from '../../contracts/models';

/**
 * GET /models — the models the operator can pick from in the settings UI
 * (FR-003), served from the configured list (POSTBOX_MODELS) or the curated
 * fallback. Authenticated like every other route; a free-typed model is still
 * accepted elsewhere, this is only the suggestion list.
 */
export function registerModelsRoutes(app: FastifyInstance, services: Services): void {
  app.get('/models', (request, reply) => {
    requireCaller(resolveAuth(services, request));
    const body: ModelsResponse = { models: services.config.models };
    void reply.status(200).send(body);
  });
}
