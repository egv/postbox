import { PREFLIGHT_DESCRIPTION, PreflightRequestSchema } from '../../contracts/preflight-charter';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';

export const preflightTools: ToolDef[] = ['crew_preflight', 'postbox_crew_preflight'].map(
  (name) => ({
    name,
    description: PREFLIGHT_DESCRIPTION,
    inputSchema: PreflightRequestSchema,
    handler: (services, ctx, args) => services.preflight.run(requireCaller(ctx), args),
  }),
);
