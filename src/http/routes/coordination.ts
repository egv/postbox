import type { FastifyInstance } from 'fastify';
import {
  HeartbeatSchema,
  ReserveRequestSchema,
  type HeartbeatInput,
  type ReserveRequestInput,
} from '../../contracts/coordination';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerCoordinationRoutes(app: FastifyInstance, services: Services): void {
  app.post<{ Body: HeartbeatInput }>(
    '/presence/heartbeat',
    { schema: { body: HeartbeatSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      services.presence.heartbeat(caller, request.body.currentActivity);
      void reply.status(200).send({ ok: true });
    },
  );

  app.get('/presence', (request, reply) => {
    const ctx = resolveAuth(services, request);
    void reply.status(200).send(services.presence.list(ctx.tenantId));
  });

  app.post<{ Body: ReserveRequestInput }>(
    '/reservations',
    { schema: { body: ReserveRequestSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const reservation = services.reservations.reserve(
        caller,
        request.body.path,
        request.body.crewRunId,
      );
      void reply.status(201).send(reservation);
    },
  );

  app.delete<{ Params: { id: string } }>('/reservations/:id', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.reservations.release(caller, request.params.id);
    void reply.status(204).send();
  });
}
