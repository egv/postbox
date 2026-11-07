import type { FastifyInstance } from 'fastify';
import {
  AckRequestSchema,
  InboxQuerySchema,
  SendMessageSchema,
  type AckRequestInput,
  type SendMessageInput,
} from '../../contracts/messaging';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

interface InboxQuery {
  wait?: number;
  limit?: number;
}

export function registerMessagingRoutes(app: FastifyInstance, services: Services): void {
  app.post<{ Body: SendMessageInput }>(
    '/messages',
    { schema: { body: SendMessageSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const result = services.bus.send(caller, {
        destKind: request.body.destKind,
        dest: request.body.dest,
        body: request.body.body,
        ...(request.body.headers ? { headers: request.body.headers } : {}),
        ...(request.body.idempotencyKey ? { idempotencyKey: request.body.idempotencyKey } : {}),
      });
      void reply.status(201).send(result);
    },
  );

  app.get<{ Querystring: InboxQuery }>(
    '/inbox',
    { schema: { querystring: InboxQuerySchema } },
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const wait = request.query.wait ?? 0;
      const limit = request.query.limit ?? 50;
      const deliveries = await services.bus.fetch(caller, wait, limit);
      void reply.status(200).send({ deliveries });
    },
  );

  app.post<{ Body: AckRequestInput }>(
    '/inbox/ack',
    { schema: { body: AckRequestSchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const acknowledged = services.bus.ack(caller, request.body.messageIds);
      void reply.status(200).send({ acknowledged });
    },
  );
}
