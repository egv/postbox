import type { FastifyInstance } from 'fastify';
import {
  SendReplySchema,
  SendRequestSchema,
  type SendReplyInput,
  type SendRequestInput,
} from '../../contracts/requestreply';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerRequestReplyRoutes(app: FastifyInstance, services: Services): void {
  app.post<{ Body: SendRequestInput }>(
    '/requests',
    { schema: { body: SendRequestSchema } },
    async (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const result = await services.requestReply.request(
        caller,
        request.body.dest,
        request.body.body,
        request.body.deadlineSeconds ?? 30,
      );
      if (result.timedOut) {
        void reply.status(408).send({ timedOut: true, correlationId: result.correlationId });
        return;
      }
      void reply.status(200).send({
        correlationId: result.correlationId,
        senderActorId: result.reply?.senderActorId,
        body: result.reply?.body,
      });
    },
  );

  app.post<{ Body: SendReplyInput }>(
    '/replies',
    { schema: { body: SendReplySchema } },
    (request, reply) => {
      const caller = requireCaller(resolveAuth(services, request));
      const result = services.requestReply.reply(
        caller,
        request.body.correlationId,
        request.body.dest,
        request.body.body,
      );
      void reply.status(201).send(result);
    },
  );
}
