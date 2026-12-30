import type { FastifyInstance } from 'fastify';
import { sharedCatalog, sharedCorrelationId } from '../../contracts/shared';
import { PostboxError, httpStatusForCode } from '../../domain/errors';
import type { SharedOperation } from '../../domain/shared';
import type { Services } from '../../services/container';
import { PoolInvitesService } from '../../services/pool-invites';
import { registerAssignmentFailureRoute } from './pool-join';

/** Authentication plus the same strict service validator as MCP; no legacy routes. */
export function registerSharedRoutes(app: FastifyInstance, services: Services): void {
  if (services.config.shared)
    registerAssignmentFailureRoute(
      app,
      new PoolInvitesService({
        shared: services.config.shared,
        store: services.store,
        clock: services.clock,
        bus: services.bus,
        wakeup: services.wakeup,
      }),
    );
  void app.register(async (webhook) => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser('application/json', (_request, body, done) => {
      // Drain finite oversized uploads without retaining them, so clients receive
      // a structured rejection instead of a connection reset during their write.
      let bytes = 0;
      let finished = false;
      const chunks: Buffer[] = [];
      const deadline = setTimeout(() => body.destroy(new Error('webhook body deadline')), 10000);
      deadline.unref();
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        if (error || bytes > 1024 * 1024)
          done(new PostboxError('BAD_REQUEST', 'invalid webhook body'));
        else done(null, Buffer.concat(chunks));
      };
      body.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= 1024 * 1024) chunks.push(chunk);
      });
      body.once('end', () => finish());
      body.once('error', finish);
    });
    webhook.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
      const code =
        error instanceof PostboxError
          ? error.code
          : error.statusCode && error.statusCode < 500
            ? 'BAD_REQUEST'
            : 'INTERNAL';
      const status = httpStatusForCode[code];
      void reply.status(status).send({
        code,
        message:
          error instanceof PostboxError
            ? error.message
            : code === 'BAD_REQUEST'
              ? 'invalid webhook body'
              : 'internal error',
        correlationId: request.correlationId,
      });
    });
    webhook.post<{ Params: { integrationId: string } }>(
      '/v1/shared/webhooks/github/:integrationId',
      async (request, reply) => {
        if (!services.shared || !Buffer.isBuffer(request.body))
          throw new PostboxError('BAD_REQUEST', 'invalid webhook body');
        const result = services.shared.webhooks.ingest(
          request.params.integrationId,
          request.headers['x-github-delivery'],
          request.headers['x-github-event'],
          request.headers['x-hub-signature-256'],
          request.body,
          request.correlationId,
        );
        return reply.status(202).send(result);
      },
    );
  });
  for (const tool of sharedCatalog) {
    const operation = tool.name.slice('postbox_shared_'.length) as SharedOperation;
    app.post(tool.http.path, { bodyLimit: services.config.maxBodyBytes }, async (request) => {
      const body = request.body as Record<string, unknown> | undefined;
      const correlationId = sharedCorrelationId(body?.correlationId);
      if (correlationId) request.correlationId = correlationId;
      const authorization = request.headers.authorization;
      const bearer =
        typeof authorization === 'string' && authorization.startsWith('Bearer ')
          ? authorization.slice(7).trim()
          : undefined;
      if (!services.shared) throw new PostboxError('INTERNAL', 'shared service is unavailable');
      return services.shared.execute(operation, bearer, request.body);
    });
  }
}
