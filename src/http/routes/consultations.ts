import type { FastifyInstance } from 'fastify';
import {
  consultationOperations,
  PreparationSchema,
} from '../../../specs/031-advisor-council/schemas';
import type { Services } from '../../services/container';
import { resolveAuth, requireCaller } from '../auth';

export function registerConsultationRoutes(app: FastifyInstance, services: Services): void {
  for (const [name, operation] of Object.entries(consultationOperations)) {
    const key = name as keyof typeof consultationOperations;
    app.post(
      `/consultations/${key}`,
      {
        bodyLimit: 32768,
        errorHandler(error, request, reply) {
          if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
            void reply.status(400).send({
              code: 'INVALID_BODY',
              message: 'consultation input exceeds 32KiB',
              correlationId: request.correlationId,
            });
            return;
          }
          throw error;
        },
        // Validate in the shared service: Ajv must not strip/coerce any input.
        schema: {
          body: operation.schema,
          ...(key === 'start' ? {} : { response: { 200: PreparationSchema } }),
        },
        validatorCompiler: () => () => true,
      },
      (request) =>
        services.consultations[key](requireCaller(resolveAuth(services, request)), request.body),
    );
  }
}
