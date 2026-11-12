import { Type } from '@sinclair/typebox';

const id = Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' });
const command = {
  key: id,
  expectedRevision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
};
export const StorageAcquireSchema = Type.Object(
  { runId: id, memberId: Type.Optional(id), kind: Type.Literal('go-build-cache'), ...command },
  { $id: 'StorageAcquire', additionalProperties: false },
);
export const StorageReleaseSchema = Type.Object(
  { leaseId: id, ...command },
  { $id: 'StorageRelease', additionalProperties: false },
);
export const StorageReconcileSchema = Type.Object(
  { poolId: id, ...command },
  { $id: 'StorageReconcile', additionalProperties: false },
);
export const StoragePinSchema = Type.Object(
  {
    poolId: id,
    runId: id,
    reference: Type.String({ minLength: 1, maxLength: 2000 }),
    reason: Type.String({ minLength: 1, maxLength: 2000 }),
    ...command,
  },
  { $id: 'StoragePin', additionalProperties: false },
);
export const StorageEmptySchema = Type.Object(
  {},
  { $id: 'StorageEmpty', additionalProperties: false },
);
