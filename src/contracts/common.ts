import { Type, type Static } from '@sinclair/typebox';

/** Structured error envelope returned on every failure (Principle V). */
export const ErrorSchema = Type.Object(
  {
    code: Type.Union([
      Type.Literal('CONSULTATION_UNSUPPORTED'),
      Type.Literal('UNKNOWN_RECIPIENT'),
      Type.Literal('INVALID_BODY'),
      Type.Literal('FORBIDDEN'),
      Type.Literal('UNAUTHENTICATED'),
      Type.Literal('RESERVATION_CONFLICT'),
      Type.Literal('INVALID_PLAN'),
      Type.Literal('NOT_FOUND'),
      Type.Literal('CONFLICT'),
      Type.Literal('INTERNAL'),
    ]),
    message: Type.String(),
    correlationId: Type.Optional(Type.String()),
  },
  { $id: 'Error' },
);
export type ErrorEnvelope = Static<typeof ErrorSchema>;

export const ActorKindSchema = Type.Union([Type.Literal('agent'), Type.Literal('human')]);

export const RegisterActorSchema = Type.Object(
  {
    displayName: Type.String({ minLength: 1 }),
    kind: ActorKindSchema,
  },
  { $id: 'RegisterActor' },
);
export type RegisterActorInput = Static<typeof RegisterActorSchema>;

export const ActorSchema = Type.Object(
  {
    id: Type.String(),
    tenantId: Type.String(),
    displayName: Type.String(),
    kind: ActorKindSchema,
    createdAt: Type.String(),
  },
  { $id: 'Actor' },
);
export type ActorOutput = Static<typeof ActorSchema>;
