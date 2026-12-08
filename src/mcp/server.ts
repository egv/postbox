import { consultationTools } from './tools/consultations';
import { inputError } from '../contracts/crew-input';
import { sharedCorrelationId } from '../contracts/shared';
import { sharedTools } from './tools/shared';
import { assertLegacyAccess } from '../services/shared-access';
import { newCorrelationId } from '../domain/ids';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { PostboxError } from '../domain/errors';
import { requireCaller, type AuthContext } from '../http/auth';
import type { Services } from '../services/container';
import { messagingTools } from './tools/messaging';
import { coordinationTools } from './tools/coordination';
import { crewTools } from './tools/crew';
import { doctorTools } from './tools/doctor';
import { preflightTools } from './tools/preflight';
import { topicTools } from './tools/topics';
import { requestReplyTools } from './tools/requestreply';
import type { ToolDef } from './tools/registry';
import { storageTools } from './tools/storage';

/** The full MCP tool set. Grows per user story. */
export const allTools: ToolDef[] = [
  ...consultationTools,
  ...storageTools,
  ...messagingTools,
  ...coordinationTools,
  ...crewTools,
  ...doctorTools,
  ...preflightTools,
  ...topicTools,
  ...requestReplyTools,
];

/**
 * Build an MCP server bound to a caller context (the agent it serves). Each tool
 * delegates to the same services function its HTTP twin calls. Errors are
 * returned as structured, machine-readable isError results (never thrown over
 * the wire).
 */
export function createMcpServer(
  services: Services,
  ctx: AuthContext,
  tools: ToolDef[] = allTools,
): Server {
  const isShared = services.config.listenerProfile === 'shared';
  if (isShared) tools = sharedTools;
  const server = new Server({ name: 'postbox', version: '0.1.0' }, { capabilities: { tools: {} } });
  const byName = new Map(tools.map((t) => [t.name, t]));

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t): Tool => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as unknown as Tool['inputSchema'],
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    const correlationId = sharedCorrelationId(args.correlationId) ?? newCorrelationId();
    const tool = byName.get(request.params.name);
    if (!tool) {
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              code: 'NOT_FOUND',
              message: 'unknown tool',
              ...(isShared ? { correlationId } : {}),
            }),
          },
        ],
        isError: true,
      };
    }
    const phase =
      tool.name === 'postbox_crew_submit_plan'
        ? 'planning'
        : tool.name === 'postbox_crew_report_outcome'
          ? 'worker'
          : tool.name === 'postbox_crew_submit_review'
            ? 'reviewer'
            : undefined;
    const control = ['postbox_crew_pause', 'postbox_crew_resume'].includes(tool.name);
    const protectedScope =
      (phase || control) &&
      ctx.actorId !== null &&
      typeof args.crewRunId === 'string' &&
      (!control || services.store.getCrewRun(ctx.tenantId, args.crewRunId)?.state === 'planning') &&
      services.crew.isProtectedOutput(
        { tenantId: ctx.tenantId, actorId: ctx.actorId },
        args.crewRunId,
        phase ?? 'planning',
        typeof args.taskId === 'string' ? args.taskId : undefined,
      );
    const protect =
      tool.name.startsWith('postbox_crew_input_') ||
      protectedScope ||
      ((phase || control) &&
        (ctx.memberProof !== undefined ||
          ctx.supervisorProof !== undefined ||
          'inputContinuationId' in args));
    try {
      if (!isShared) assertLegacyAccess(services.store, ctx.tenantId, ctx.actorId ?? undefined);
      if (tool.name === 'postbox_crew_start') {
        requireCaller(ctx);
        services.doctor.assertRunAdmissionAllowed();
      }
      const result = await tool.handler(services, ctx, args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? null) }] };
    } catch (error) {
      if (protect)
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(inputError(error, phase === 'planning')),
            },
          ],
          isError: true,
        };
      if (error instanceof PostboxError) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                code: error.code,
                message: error.message,
                ...(isShared ? { correlationId } : {}),
              }),
            },
          ],
          isError: true,
        };
      }
      if (isShared)
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ code: 'INTERNAL', message: 'internal error', correlationId }),
            },
          ],
          isError: true,
        };
      throw error;
    }
  });

  return server;
}
