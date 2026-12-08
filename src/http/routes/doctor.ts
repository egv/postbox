import type { Static, TSchema } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import {
  CrewDrainRequestSchema,
  DoctorQuerySchema,
  DoctorRepairRequestSchema,
} from '../../contracts/doctor';
import { conforms } from '../../contracts/validation';
import type { DoctorScope } from '../../domain/doctor';
import { PostboxError } from '../../domain/errors';
import type { Services } from '../../services/container';
import { isSharedTenant } from '../../services/shared-access';
import { resolveAuth, type AuthContext } from '../auth';

export function doctorTenant({ tenantId }: AuthContext): string {
  if (isSharedTenant(tenantId))
    throw new PostboxError('FORBIDDEN', 'shared resources require dedicated authorization');
  return tenantId;
}

export function parseDoctorRequest<Schema extends TSchema>(
  schema: Schema,
  input: unknown,
): Static<Schema> {
  if (!conforms(schema, input)) throw new PostboxError('INVALID_BODY', 'invalid doctor request');
  return input as Static<Schema>;
}

export function doctorQueryOptions(input: unknown) {
  const { scope, repoPath } = parseDoctorRequest(DoctorQuerySchema, input);
  const scopes = typeof scope === 'string' ? (scope.split(',') as DoctorScope[]) : scope;
  return { scopes, repoPath };
}

export function drainRequest(input: unknown) {
  const { action = 'status', reason } = parseDoctorRequest(CrewDrainRequestSchema, input);
  return { action, reason };
}

export function registerDoctorRoutes(app: FastifyInstance, services: Services): void {
  app.get('/doctor', (request) => {
    const tenantId = doctorTenant(resolveAuth(services, request));
    return services.doctor.diagnose(tenantId, doctorQueryOptions(request.query));
  });

  app.post('/doctor/repair', (request) => {
    const tenantId = doctorTenant(resolveAuth(services, request));
    return services.doctor.repair(
      tenantId,
      parseDoctorRequest(DoctorRepairRequestSchema, request.body),
    );
  });

  app.get('/crew/drain', (request) =>
    services.doctor.getDrainStatus(doctorTenant(resolveAuth(services, request))),
  );

  app.post('/crew/drain', (request) => {
    const tenantId = doctorTenant(resolveAuth(services, request));
    const input = request.body === undefined ? {} : request.body;
    return services.doctor.updateDrain(tenantId, drainRequest(input));
  });
}
