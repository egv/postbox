import { Type, type Static } from '@sinclair/typebox';

export const SendMessageSchema = Type.Object(
  {
    destKind: Type.Union([Type.Literal('actor'), Type.Literal('topic')]),
    dest: Type.String({ minLength: 1 }),
    body: Type.Unknown(),
    headers: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  },
  { $id: 'SendMessage', additionalProperties: false },
);
export type SendMessageInput = Static<typeof SendMessageSchema>;

export const SendResultSchema = Type.Object(
  {
    messageId: Type.String(),
    correlationId: Type.String(),
    deliveredTo: Type.Integer(),
  },
  { $id: 'SendResult' },
);

export const AckRequestSchema = Type.Object(
  {
    messageIds: Type.Array(Type.String(), { minItems: 1 }),
  },
  { $id: 'AckRequest', additionalProperties: false },
);
export type AckRequestInput = Static<typeof AckRequestSchema>;

export const AckResultSchema = Type.Object(
  { acknowledged: Type.Array(Type.String()) },
  { $id: 'AckResult' },
);

export const InboxQuerySchema = Type.Object({
  wait: Type.Optional(Type.Integer({ minimum: 0, maximum: 60 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

/** An actor list item (feature 002 read). */
export const ActorSummarySchema = Type.Object(
  {
    id: Type.String(),
    displayName: Type.String(),
    kind: Type.Union([Type.Literal('agent'), Type.Literal('human')]),
  },
  { $id: 'ActorSummary' },
);
export type ActorSummary = Static<typeof ActorSummarySchema>;

/** A row in a per-actor inbox browse (feature 002 read). */
export const InboxItemViewSchema = Type.Object(
  {
    deliveryId: Type.String(),
    messageId: Type.String(),
    senderActorId: Type.String(),
    type: Type.Union([
      Type.Literal('message'),
      Type.Literal('request'),
      Type.Literal('reply'),
      Type.Literal('event'),
    ]),
    bodyPreview: Type.String(),
    body: Type.Unknown(),
    state: Type.Union([
      Type.Literal('pending'),
      Type.Literal('acknowledged'),
      Type.Literal('aged_out'),
    ]),
    createdAt: Type.String(),
  },
  { $id: 'InboxItemView' },
);
export type InboxItemView = Static<typeof InboxItemViewSchema>;
