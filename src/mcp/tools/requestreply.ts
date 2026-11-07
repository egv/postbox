import { SendReplySchema, SendRequestSchema } from '../../contracts/requestreply';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';

/** Request/reply tools (US5), mirroring the HTTP operations. */
export const requestReplyTools: ToolDef[] = [
  {
    name: 'postbox_request',
    description:
      'Send a request to an actor and block up to deadlineSeconds for the correlated reply.',
    inputSchema: SendRequestSchema,
    handler: (services, ctx, args) =>
      services.requestReply.request(
        requireCaller(ctx),
        args.dest as string,
        args.body,
        typeof args.deadlineSeconds === 'number' ? args.deadlineSeconds : 30,
      ),
  },
  {
    name: 'postbox_reply',
    description: 'Reply to a request, referencing its correlationId.',
    inputSchema: SendReplySchema,
    handler: (services, ctx, args) =>
      services.requestReply.reply(
        requireCaller(ctx),
        args.correlationId as string,
        args.dest as string,
        args.body,
      ),
  },
];
