import { Type, type Static } from '@sinclair/typebox';

export const HeartbeatSchema = Type.Object(
  {
    currentActivity: Type.Optional(Type.String()),
    phase: Type.Optional(
      Type.Union([
        Type.Literal('idle'),
        Type.Literal('reading'),
        Type.Literal('editing'),
        Type.Literal('testing'),
        Type.Literal('reviewing'),
        Type.Literal('pushing'),
      ]),
    ),
    summary: Type.Optional(Type.String({ maxLength: 120 })),
    lastProgressAt: Type.Optional(Type.String({ minLength: 1 })),
  },
  { $id: 'Heartbeat', additionalProperties: false },
);
export type HeartbeatInput = Static<typeof HeartbeatSchema>;

export const PresenceSchema = Type.Object(
  {
    actorId: Type.String(),
    online: Type.Boolean(),
    currentActivity: Type.Optional(Type.String()),
    lastHeartbeatAt: Type.String(),
  },
  { $id: 'Presence' },
);

export const ReserveRequestSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    crewRunId: Type.Optional(Type.String()),
  },
  { $id: 'ReserveRequest', additionalProperties: false },
);
export type ReserveRequestInput = Static<typeof ReserveRequestSchema>;

export const ReservationSchema = Type.Object(
  {
    id: Type.String(),
    path: Type.String(),
    holderActorId: Type.String(),
    crewRunId: Type.Optional(Type.String()),
    state: Type.Union([Type.Literal('held'), Type.Literal('released')]),
  },
  { $id: 'Reservation' },
);
