import { sharedCatalog, sharedSchema } from '../../contracts/shared';
import { PostboxError } from '../../domain/errors';
import type { SharedOperation } from '../../domain/shared';
import type { ToolDef } from './registry';

export const sharedTools: ToolDef[] = sharedCatalog.map((tool) => {
  const operation = tool.name.slice('postbox_shared_'.length) as SharedOperation;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: sharedSchema(operation),
    handler(services, ctx, args) {
      if (!services.shared) throw new PostboxError('INTERNAL', 'shared service is unavailable');
      return services.shared.execute(operation, ctx.sharedBearer, args);
    },
  };
});
