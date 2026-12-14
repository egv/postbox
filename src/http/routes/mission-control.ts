import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CrewHistoryQuerySchema,
  CrewHistoryResponseSchema,
  CrewStatsQuerySchema,
  CrewStatsResponseSchema,
  MissionControlBoardParams,
  MissionControlQuerySchema,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  type CrewHistoryQuery,
  type CrewStatsQuery,
  type MissionControlQuery,
} from '../../contracts/mission-control';
import { PostboxError } from '../../domain/errors';
import type { Services } from '../../services/container';
import { resolveAuth } from '../auth';

export function registerMissionControlRoutes(
  app: FastifyInstance,
  services: Services,
  prefix = '',
): void {
  const isShared = services.config.listenerProfile === 'shared';
  const audience = (request: FastifyRequest) => {
    if (!isShared) return { tenantId: resolveAuth(services, request).tenantId, scopes: undefined };
    if (!services.shared) throw new PostboxError('INTERNAL', 'shared service is unavailable');
    const auth = request.headers.authorization;
    return services.shared.missionControlAccess(
      typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined,
    );
  };

  app.get<{ Querystring: MissionControlQuery }>(
    `${prefix}/crew/now`,
    {
      schema: {
        querystring: MissionControlQuerySchema,
        response: { 200: MissionControlSnapshotSchema },
      },
    },
    (request, reply) => {
      const { tenantId, scopes } = audience(request);
      return reply
        .header('cache-control', 'no-store')
        .send(services.missionControl.getNow(tenantId, request.query, scopes));
    },
  );
  app.get<{ Querystring: CrewHistoryQuery }>(
    `${prefix}/crew/history`,
    {
      schema: {
        querystring: CrewHistoryQuerySchema,
        response: { 200: CrewHistoryResponseSchema },
      },
    },
    (request, reply) => {
      const { tenantId, scopes } = audience(request);
      return reply
        .header('cache-control', 'no-store')
        .send(services.missionControl.listHistoryRuns(tenantId, request.query, scopes));
    },
  );
  app.get<{ Params: { id: string } }>(
    `${prefix}/crew/runs/:id/board`,
    { schema: { params: MissionControlBoardParams, response: { 200: RunBoardProjectionSchema } } },
    (request, reply) => {
      const { tenantId, scopes } = audience(request);
      return reply
        .header('cache-control', 'no-store')
        .send(services.missionControl.getBoard(tenantId, request.params.id, scopes));
    },
  );
  if (!isShared) {
    app.get<{ Querystring: CrewStatsQuery }>(
      `${prefix}/crew/stats`,
      { schema: { querystring: CrewStatsQuerySchema, response: { 200: CrewStatsResponseSchema } } },
      (request, reply) => {
        const { tenantId } = audience(request);
        return reply
          .header('cache-control', 'no-store')
          .send(services.missionControl.getStats(tenantId, request.query));
      },
    );
  }
}
