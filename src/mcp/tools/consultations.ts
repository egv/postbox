import { preservingConfigOperation } from '../../../specs/031-advisor-council/schemas';
import { ProjectConfigUpsertSchema } from '../../contracts/crew';
import { updateProjectConfig } from '../../services/project-settings';
import { allConsultationOperations as consultationOperations } from '../../../specs/031-advisor-council/ordinary-schemas';
import { PostboxError } from '../../domain/errors';
import { requireCaller } from '../../http/auth';
import type { ToolDef } from './registry';
export const consultationTools: ToolDef[] = Object.entries(consultationOperations).map(
  ([name, operation]) => ({
    name: `postbox_consultation_${name}`,
    description: operation.description,
    inputSchema: operation.schema,
    handler: (services, ctx, args) => {
      // The shipped stdio context trusts env labels; these do not authenticate an owner.
      if (services.config.authMode === 'multi')
        throw new PostboxError(
          'FORBIDDEN',
          'consultation MCP ownership is unsupported in multi mode; use authenticated HTTP',
        );
      return services.consultations[name as keyof typeof consultationOperations](
        requireCaller(ctx),
        args,
      );
    },
  }),
);

consultationTools.push({
  name: preservingConfigOperation.mcp,
  description: 'Save cap/roles while retaining the current consultation profiles; local MCP only.',
  inputSchema: ProjectConfigUpsertSchema,
  handler: (services, ctx, args) => {
    if (services.config.authMode === 'multi')
      throw new PostboxError(
        'FORBIDDEN',
        'config preservation MCP ownership is unsupported in multi mode; use authenticated HTTP',
      );
    return updateProjectConfig(services, requireCaller(ctx), args, true);
  },
});
