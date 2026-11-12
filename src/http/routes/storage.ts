import type { FastifyInstance } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { PostboxError } from '../../domain/errors';
import {
  StorageAcquireSchema,
  StorageReleaseSchema,
  StorageReconcileSchema,
  StoragePinSchema,
  StorageEmptySchema,
} from '../../contracts/storage';
import type {
  StorageAcquire,
  StorageRelease,
  StoragePinInput,
  StorageReconcile,
} from '../../storage/types';
import type { Services } from '../../services/container';
import { requireCaller, resolveAuth } from '../auth';

export function registerStorageRoutes(app: FastifyInstance, services: Services): void {
  app.get('/storage/status', (request) =>
    services.generatedStorage.status(requireCaller(resolveAuth(services, request))),
  );
  app.get('/storage/inventory', (request) =>
    services.generatedStorage.inventory(requireCaller(resolveAuth(services, request))),
  );
  const definitions = [
    ['acquire', StorageAcquireSchema],
    ['release', StorageReleaseSchema],
    ['reconcile', StorageReconcileSchema],
    ['pin', StoragePinSchema],
    ['preview', StorageEmptySchema],
    ['cleanup', StorageEmptySchema],
  ] as const;
  for (const [operation, schema] of definitions) {
    // Validate the raw JSON ourselves: Fastify's default removeAdditional can
    // otherwise silently strip a dangerous path/force input before validation.
    app.post(`/storage/${operation}`, async (request) => {
      const caller = requireCaller(resolveAuth(services, request));
      if (!Value.Check(schema, request.body))
        throw new PostboxError('INVALID_BODY', 'invalid storage input');
      const service = services.generatedStorage;
      switch (operation) {
        case 'acquire':
          return service.acquire(caller, request.body as StorageAcquire);
        case 'release':
          return service.release(caller, request.body as StorageRelease);
        case 'reconcile':
          return service.reconcile(caller, request.body as StorageReconcile);
        case 'pin':
          return service.pin(caller, request.body as StoragePinInput);
        case 'preview':
          return service.preview(caller);
        case 'cleanup':
          return service.cleanup(caller);
      }
    });
  }
}
