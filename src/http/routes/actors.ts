import type { FastifyInstance } from 'fastify';
import { RegisterActorSchema, type RegisterActorInput } from '../../contracts/common';
import type { Services } from '../../services/container';
import { resolveAuth } from '../auth';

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
}
