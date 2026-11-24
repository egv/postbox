import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { checked } from '../src/domain/consultation';
import { PreparationSchema, consultationOperations } from '../specs/031-advisor-council/schemas';
interface Connection {
  baseUrl: string;
  token: string;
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
        if (size > 256 * 1024) {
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
    if (operation === 'start') throw new Error('unexpected start success on unsupported host');
    checked(PreparationSchema, data, 256 * 1024);
  }
  return { ok: response.ok, data };
}
export function registerConsultationTools(bb: BbPluginApi, cfg: Connection): void {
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
              : 'Checking consultation preparation',
          completed: 'Checked consultation preparation',
        },
      },
      async execute(input: unknown, ctx: PluginAgentToolContext) {
        if (cfg.token)
          return error(
            'FORBIDDEN',
            'Native consultation tools cannot use a shared external bearer identity; use authenticated HTTP.',
          );
        try {
          const result = await forward(
            cfg,
            key,
            input,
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
            'Consultation response unavailable; retry the same preparation key to recover its current record. Execution remains unsupported.',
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
          'Usage: bb postbox consultation <prepare|get|cancel|start> <JSON object> --actor <local-actor>. Forwarded thread context cannot replace --actor. repoPath names the engine host.',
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
          'Consultation response unavailable; recover with the same preparation key. Execution remains unsupported.',
      }),
    };
  }
}
