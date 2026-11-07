import type { TSchema } from '@sinclair/typebox';
import type { AuthContext } from '../../http/auth';
import type { Services } from '../../services/container';

/**
 * A single MCP tool, defined as a thin adapter over a services function — the
 * same function the matching HTTP route calls (Principle I, transport parity).
 * inputSchema is a TypeBox schema (a JSON Schema at runtime).
 */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: TSchema;
  handler(
    services: Services,
    ctx: AuthContext,
    args: Record<string, unknown>,
  ): unknown | Promise<unknown>;
}
