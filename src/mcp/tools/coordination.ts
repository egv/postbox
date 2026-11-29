import {
  HeartbeatSchema,
  ReserveRequestSchema,
  type HeartbeatInput,
} from '../../contracts/coordination';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { PostboxError } from '../../domain/errors';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';

const ReleaseSchema = Type.Object(
  { reservationId: Type.String() },
  { $id: 'ReleaseReservation', additionalProperties: false },
);

/** Presence + reservation tools (US3), mirroring the HTTP operations. */
export const coordinationTools: ToolDef[] = [
  {
    name: 'postbox_heartbeat',
    description: 'Refresh presence and optionally report the current activity and progress.',
    inputSchema: HeartbeatSchema,
    handler: (services, ctx, args) => {
      if (!Value.Check(HeartbeatSchema, args))
        throw new PostboxError('INVALID_BODY', 'invalid heartbeat');
      const { currentActivity, ...progress } = args as HeartbeatInput;
      services.presence.heartbeat(requireCaller(ctx), currentActivity, progress);
      return { ok: true };
    },
  },
  {
    name: 'postbox_list_presence',
    description: 'List online peers and what each is currently working on.',
    inputSchema: Type.Object({}, { $id: 'ListPresence' }),
    handler: (services, ctx) => services.presence.list(ctx.tenantId),
  },
  {
    name: 'postbox_reserve',
    description: 'Reserve a file path to prevent concurrent edits (RESERVATION_CONFLICT if held).',
    inputSchema: ReserveRequestSchema,
    handler: (services, ctx, args) =>
      services.reservations.reserve(
        requireCaller(ctx),
        args.path as string,
        typeof args.crewRunId === 'string' ? args.crewRunId : undefined,
      ),
  },
  {
    name: 'postbox_release',
    description: 'Release a reservation you hold.',
    inputSchema: ReleaseSchema,
    handler: (services, ctx, args) => {
      services.reservations.release(requireCaller(ctx), args.reservationId as string);
      return { ok: true };
    },
  },
];
