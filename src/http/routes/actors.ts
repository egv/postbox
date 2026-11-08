import type { FastifyInstance } from 'fastify';
import { RegisterActorSchema, type RegisterActorInput } from '../../contracts/common';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerActorRoutes(app: FastifyInstance, services: Services): void {
  app.post<{ Body: RegisterActorInput }>(
    '/actors',
    { schema: { body: RegisterActorSchema } },
    (request, reply) => {
      const ctx = resolveAuth(services, request);
      const actor = services.actors.register(ctx.tenantId, request.body);
      void reply.status(201).send(actor);
    },
  );

  // Feature 002 reads.
  app.get('/actors', (request, reply) => {
    const ctx = resolveAuth(services, request);
    void reply.status(200).send(services.actors.list(ctx.tenantId));
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: number } }>(
    '/actors/:id/inbox',
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const limit = Math.min(Math.max(request.query.limit ?? 50, 1), 200);
      void reply.status(200).send(services.bus.readActorInbox(caller, request.params.id, limit));
    },
  );
}
