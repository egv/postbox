import { consultationSdkReads } from './consultation-sdk-reads';
import { engineIsCurrent, ENGINE_NOT_READY, type GetConnection } from './lib/engine-service';
import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import {
  checked,
  PreparationSchema,
  allConsultationOperations as consultationOperations,
  isExecutionOperation,
  OrdinaryExecutionSchema,
} from './vendor/plugin-contracts.mjs';
interface Connection {
  baseUrl: string;
  token: string;
  ordinaryAvailable?: boolean;
  signal?: AbortSignal;
  assertCurrent?(): void;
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
  onAdmission?: () => void,
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  else headers['x-postbox-actor'] = actor;
  const encoded = JSON.stringify(body);
  cfg.assertCurrent?.();
  signal?.throwIfAborted();
  onAdmission?.();
  const response = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/v1/consultations/${operation}`, {
    method: 'POST',
    headers,
    body: encoded,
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
  cfg.assertCurrent?.();
  return { ok: response.ok, data };
}
export function registerConsultationTools(bb: BbPluginApi, source: Connection | GetConnection): void {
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
        const cfg = typeof source === 'function' ? source(ctx.signal) : source;
        if (!cfg) return error('ENGINE_NOT_READY', ENGINE_NOT_READY);
        if (cfg.token)
          return error(
            'FORBIDDEN',
            'Native consultation tools cannot use a shared external bearer identity; use authenticated HTTP.',
          );
        let admitted = false;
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
              const thread = await reads.bounded(cfg.signal ?? ctx.signal, (signal) =>
                bb.sdk.threads.get({ threadId: ctx.threadId, signal }),
              );
              // SDK reads may return despite cancellation. Never use those
              // facts to produce a refusal or dispatch under a dead epoch.
              cfg.assertCurrent?.();
              cfg.signal?.throwIfAborted();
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
            cfg.signal ?? ctx.signal,
            () => { admitted = true; },
          );
          cfg.assertCurrent?.();
          (cfg.signal ?? ctx.signal)?.throwIfAborted();
          return result.ok
            ? JSON.stringify(result.data)
            : {
                content: [{ type: 'text' as const, text: JSON.stringify(result.data) }],
                isError: true,
              };
        } catch {
          if ((!admitted || key === 'get') && (!engineIsCurrent(cfg) || ctx.signal?.aborted))
            return error('ENGINE_NOT_READY', ENGINE_NOT_READY);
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
  let admitted = false;
  const requestSignal = cfg.signal ?? signal;
  try {
    const result = await forward(cfg, name as Operation, body, actor, requestSignal, () => { admitted = true; });
    cfg.assertCurrent?.();
    requestSignal?.throwIfAborted();
    return result.ok
      ? { exitCode: 0, stdout: JSON.stringify(result.data) }
      : { exitCode: 1, stderr: JSON.stringify(result.data) };
  } catch {
    if ((!admitted || name === 'get') && (!engineIsCurrent(cfg) || requestSignal?.aborted))
      return { exitCode: 1, stderr: JSON.stringify({ code: 'ENGINE_NOT_READY', message: ENGINE_NOT_READY }) };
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
