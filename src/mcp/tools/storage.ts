import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import {
  StorageAcquireSchema,
  StorageReleaseSchema,
  StorageReconcileSchema,
  StoragePinSchema,
  StorageEmptySchema,
} from '../../contracts/storage';
import { PostboxError } from '../../domain/errors';
import { requireCaller } from '../../http/auth';
import type {
  StorageAcquire,
  StorageRelease,
  StoragePinInput,
  StorageReconcile,
} from '../../storage/types';
import type { ToolDef } from './registry';

const definitions: Array<[string, TSchema]> = [
  ['status', StorageEmptySchema],
  ['inventory', StorageEmptySchema],
  ['acquire', StorageAcquireSchema],
  ['release', StorageReleaseSchema],
  ['reconcile', StorageReconcileSchema],
  ['pin', StoragePinSchema],
  ['preview', StorageEmptySchema],
  ['cleanup', StorageEmptySchema],
];
export const storageTools: ToolDef[] = definitions.map(([operation, inputSchema]): ToolDef => ({
  name: `postbox_storage_${operation}`,
  description: `Owned Go cache storage ${operation}; cleanup is unsupported without a real host fence.`,
  inputSchema,
  handler: (services, ctx, args) => {
    const caller = requireCaller(ctx);
    if (!Value.Check(inputSchema, args))
      throw new PostboxError('INVALID_BODY', 'invalid storage input');
    const service = services.generatedStorage;
    switch (operation) {
      case 'status':
        return service.status(caller);
      case 'inventory':
        return service.inventory(caller);
      case 'acquire':
        return service.acquire(caller, args as unknown as StorageAcquire);
      case 'release':
        return service.release(caller, args as unknown as StorageRelease);
      case 'reconcile':
        return service.reconcile(caller, args as unknown as StorageReconcile);
      case 'pin':
        return service.pin(caller, args as unknown as StoragePinInput);
      case 'preview':
        return service.preview(caller);
      case 'cleanup':
        return service.cleanup(caller);
    }
  },
}));
