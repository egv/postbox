import { consultationSdkReads } from './consultation-sdk-reads';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { checked } from '../src/domain/consultation';
import { PreparationSchema } from '../specs/031-advisor-council/schemas';
import {
  allConsultationOperations as consultationOperations,
  isExecutionOperation,
  OrdinaryExecutionSchema,
} from '../specs/031-advisor-council/ordinary-schemas';
interface Connection {
  baseUrl: string;
  token: string;
  ordinaryAvailable?: boolean;
}
type Operation = keyof typeof consultationOperations;
const error = (code: string, message: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ code, message }) }],
  isError: true,
});
async function forward(
  cfg: Connection,
  operation: Operation,
  body: unknown,
  actor: string,
  signal?: AbortSignal,
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  else headers['x-postbox-actor'] = actor;
  const response = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/v1/consultations/${operation}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 512 * 1024) {
          await reader.cancel();
          throw new Error('oversized engine response');
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  const data: unknown = JSON.parse(text);
  if (response.ok) {
    checked(
      isExecutionOperation(operation) ? OrdinaryExecutionSchema : PreparationSchema,
      data,
      512 * 1024,
    );
  }
  return { ok: response.ok, data };
}
export function registerConsultationTools(bb: BbPluginApi, cfg: Connection): void {
  const reads = consultationSdkReads(bb);
  for (const [name, operation] of Object.entries(consultationOperations)) {
    const key = name as Operation;
    bb.agents.registerTool({
      name: `postbox_consultation_${key}`,
      description: operation.description,
      parameters: operation.schema,
      presentation: {
        label: {
          pending:
            key === 'prepare'
              ? 'Preparing consultation packet'
              : isExecutionOperation(key)
                ? 'Updating ordinary consultation'
                : 'Checking consultation preparation',
          completed: isExecutionOperation(key)
            ? 'Updated ordinary consultation'
            : 'Checked consultation preparation',
        },
      },
      async execute(input: unknown, ctx: PluginAgentToolContext) {
        if (cfg.token)
          return error(
            'FORBIDDEN',
            'Native consultation tools cannot use a shared external bearer identity; use authenticated HTTP.',
          );
        try {
          let body = checked(operation.schema, input);
          if (key === 'start') {
            const start = body as { id: string; projectId?: string; environmentId?: string };
            if (start.projectId && start.projectId !== ctx.projectId)
              return error('FORBIDDEN', 'Start project must match the calling thread.');
            if (!cfg.ordinaryAvailable)
              return error(
                'CONSULTATION_UNSUPPORTED',
                'Native consultation execution requires the configured embedded adapter; use authenticated HTTP with explicit destination for external engines.',
              );
            {
              const thread = await reads.bounded(ctx.signal, (signal) =>
                bb.sdk.threads.get({ threadId: ctx.threadId, signal }),
              );
              if (
                thread.id !== ctx.threadId ||
                thread.projectId !== ctx.projectId ||
                !thread.environmentId ||
                (start.environmentId && start.environmentId !== thread.environmentId)
              )
                return error('FORBIDDEN', 'Start environment must match the calling thread.');
              body = { ...start, projectId: thread.projectId, environmentId: thread.environmentId };
            }
          }
          const result = await forward(
            cfg,
            key,
            body,
            `postbox-consultation:${ctx.threadId}`,
            ctx.signal,
          );
          return result.ok
            ? JSON.stringify(result.data)
            : {
                content: [{ type: 'text' as const, text: JSON.stringify(result.data) }],
                isError: true,
              };
        } catch {
          return error(
            'INTERNAL',
            'Consultation response unavailable; recover by replaying the same operation key or checking progress. Do not resend with a new key.',
          );
        }
      },
    });
  }
}
export async function runConsultationCli(
  argv: string[],
  cfg: Connection,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
  const [name, encoded, flag, actor] = argv;
  if (
    argv.length !== 4 ||
    !name ||
    !Object.hasOwn(consultationOperations, name) ||
    !encoded ||
    flag !== '--actor' ||
    !actor?.trim() ||
    actor.length > 200
  )
    return {
      exitCode: 1,
      stderr: JSON.stringify({
        code: 'INVALID_BODY',
        message:
          'Usage: bb postbox consultation <prepare|get|cancel|start|progress|challenge|finish|stop|reconcile> <JSON object> --actor <local-actor>. Forwarded thread context cannot replace --actor. repoPath names the engine host.',
      }),
    };
  let body: unknown;
  try {
    if (Buffer.byteLength(encoded, 'utf8') > 32768) throw new Error();
    body = JSON.parse(encoded);
  } catch {
    return {
      exitCode: 1,
      stderr: JSON.stringify({
        code: 'INVALID_BODY',
        message: 'Expected a JSON object of at most 32KiB.',
      }),
    };
  }
  try {
    const result = await forward(cfg, name as Operation, body, actor, signal);
    return result.ok
      ? { exitCode: 0, stdout: JSON.stringify(result.data) }
      : { exitCode: 1, stderr: JSON.stringify(result.data) };
  } catch {
    return {
      exitCode: 1,
      stderr: JSON.stringify({
        code: 'INTERNAL',
        message:
          'Consultation response unavailable; recover with the same operation key or progress. Do not resend with a new key.',
      }),
    };
  }
}
