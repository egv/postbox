import type { FastifyInstance } from 'fastify';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerTopicRoutes(app: FastifyInstance, services: Services): void {
  app.put<{ Params: { name: string } }>('/topics/:name/subscriptions', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.topics.subscribe(caller, request.params.name);
    void reply.status(200).send({ ok: true });
  });

  app.delete<{ Params: { name: string } }>('/topics/:name/subscriptions', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    services.topics.unsubscribe(caller, request.params.name);
    void reply.status(204).send();
  });

  app.get('/subscriptions', (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    void reply.status(200).send(services.topics.listSubscriptions(caller));
  });
}
