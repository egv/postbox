import { Type, type Static } from '@sinclair/typebox';

export const SendRequestSchema = Type.Object(
  {
    dest: Type.String({ minLength: 1 }),
    body: Type.Unknown(),
    deadlineSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })),
  },
  { $id: 'SendRequest', additionalProperties: false },
);
export type SendRequestInput = Static<typeof SendRequestSchema>;

export const SendReplySchema = Type.Object(
  {
    correlationId: Type.String({ minLength: 1 }),
    dest: Type.String({ minLength: 1 }),
    body: Type.Unknown(),
  },
  { $id: 'SendReply', additionalProperties: false },
);
export type SendReplyInput = Static<typeof SendReplySchema>;
