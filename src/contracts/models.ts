import { Type, type Static } from '@sinclair/typebox';

/** The models the operator can pick from in the settings UI (FR-003). */
export const ModelsResponseSchema = Type.Object(
  {
    models: Type.Array(Type.String()),
  },
  { $id: 'ModelsResponse', additionalProperties: false },
);
export type ModelsResponse = Static<typeof ModelsResponseSchema>;
