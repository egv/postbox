import type { FastifyRequest } from 'fastify';
import { InputError } from '../contracts/crew-input';
import type { Services } from '../services/container';
import { resolveAuth } from './auth';

export function inputAuth(services: Services, request: FastifyRequest) {
  const auth = resolveAuth(services, request);
  const owner = request.headers['x-postbox-supervisor-proof'];
  const member = request.headers['x-postbox-member-proof'];
  if (
    Array.isArray(owner) ||
    Array.isArray(member) ||
    (owner !== undefined && member !== undefined)
  )
    throw new InputError('FORBIDDEN');
  return { ...auth, owner, member };
}

export function protectedHttp(services: Services, request: FastifyRequest): boolean {
  const path = request.routeOptions.url ?? '';
  if (path.startsWith('/v1/crew/input/')) return true;
  const planningControl = path.endsWith('/:id/pause') || path.endsWith('/:id/resume');
  const phase = path.endsWith('/:id/plan')
    ? 'planning'
    : path.endsWith('/:taskId/outcome')
      ? 'worker'
      : path.endsWith('/:taskId/reviews')
        ? 'reviewer'
        : undefined;
  const proofCapable = !!phase || planningControl || path === '/v1/crew/runs/from-thread';
  if (!proofCapable) return false;
  if (
    'x-postbox-supervisor-proof' in request.headers ||
    'x-postbox-member-proof' in request.headers
  )
    return true;
  if (
    phase &&
    request.body &&
    typeof request.body === 'object' &&
    'inputContinuationId' in request.body
  )
    return true;
  if (!phase && !planningControl) return false;
  const params = request.params as { id?: string; taskId?: string };
  if (!params?.id || services.config.authMode !== 'local') return false;
  const run = services.store.getCrewRun('default', params.id);
  if (planningControl && run?.state !== 'planning') return false;
  return (
    !!run &&
    services.crew.isProtectedOutput(
      { tenantId: 'default', actorId: '' },
      params.id,
      phase ?? 'planning',
      params.taskId,
    )
  );
}
