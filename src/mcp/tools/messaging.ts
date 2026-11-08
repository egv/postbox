import { Type } from '@sinclair/typebox';
import { RegisterActorSchema, type RegisterActorInput } from '../../contracts/common';
import {
  AckRequestSchema,
  InboxQuerySchema,
  SendMessageSchema,
  type AckRequestInput,
  type SendMessageInput,
} from '../../contracts/messaging';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';

/** Messaging + actor-registration tools (US2), mirroring the HTTP operations. */
export const messagingTools: ToolDef[] = [
  {
    name: 'postbox_register_actor',
    description: 'Register an addressable actor (agent or human) and get its actor id.',
    inputSchema: RegisterActorSchema,
    handler: (services, ctx, args) =>
      services.actors.register(ctx.tenantId, args as unknown as RegisterActorInput),
  },
  {
    name: 'postbox_send',
    description: 'Send a direct message to an actor, or publish to a topic. Idempotent by key.',
    inputSchema: SendMessageSchema,
    handler: (services, ctx, args) => {
      const input = args as unknown as SendMessageInput;
      return services.bus.send(requireCaller(ctx), {
        destKind: input.destKind,
        dest: input.dest,
        body: input.body,
        ...(input.headers ? { headers: input.headers } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
    },
  },
  {
    name: 'postbox_receive',
    description:
      'Fetch pending messages for the calling actor. Set wait>0 to long-poll until a message arrives or the timeout elapses.',
    inputSchema: InboxQuerySchema,
    handler: async (services, ctx, args) => {
      const wait = typeof args.wait === 'number' ? args.wait : 0;
      const limit = typeof args.limit === 'number' ? args.limit : 50;
      const deliveries = await services.bus.fetch(requireCaller(ctx), wait, limit);
      return { deliveries };
    },
  },
  {
    name: 'postbox_ack',
    description: 'Acknowledge received messages by id so they are not redelivered. Idempotent.',
    inputSchema: AckRequestSchema,
    handler: (services, ctx, args) => {
      const input = args as unknown as AckRequestInput;
      return { acknowledged: services.bus.ack(requireCaller(ctx), input.messageIds) };
    },
  },
  {
    name: 'postbox_list_actors',
    description: "List the tenant's actors (feature 002 read).",
    inputSchema: Type.Object({}, { $id: 'ListActorsArgs' }),
    handler: (services, ctx) => services.actors.list(ctx.tenantId),
  },
  {
    name: 'postbox_actor_inbox',
    description: "Read a given actor's messages (all states, newest-first, bounded).",
    inputSchema: Type.Object(
      {
        actorId: Type.String(),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      },
      { $id: 'ActorInboxArgs' },
    ),
    handler: (services, ctx, args) =>
      services.bus.readActorInbox(
        requireCaller(ctx),
        args.actorId as string,
        typeof args.limit === 'number' ? args.limit : 50,
      ),
  },
];
