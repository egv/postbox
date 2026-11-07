import { Type } from '@sinclair/typebox';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';

const TopicSchema = Type.Object(
  { topic: Type.String({ minLength: 1 }) },
  { $id: 'TopicArg', additionalProperties: false },
);

/** Topic subscription tools (US4). Publishing is via postbox_send with destKind:topic. */
export const topicTools: ToolDef[] = [
  {
    name: 'postbox_subscribe',
    description: 'Subscribe the calling actor to a topic (created on demand).',
    inputSchema: TopicSchema,
    handler: (services, ctx, args) => {
      services.topics.subscribe(requireCaller(ctx), args.topic as string);
      return { ok: true };
    },
  },
  {
    name: 'postbox_unsubscribe',
    description: 'Unsubscribe the calling actor from a topic.',
    inputSchema: TopicSchema,
    handler: (services, ctx, args) => {
      services.topics.unsubscribe(requireCaller(ctx), args.topic as string);
      return { ok: true };
    },
  },
];
