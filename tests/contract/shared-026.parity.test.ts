import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { tokens, tenant, mcpResult } from '../helpers/shared-026';
import { e2eHarness } from '../helpers/shared-026.e2e';
const api = parse(
  readFileSync(
    new URL('../../specs/026-github-crosshost-crews/contracts/openapi.yaml', import.meta.url),
    'utf8',
  ),
) as {
  paths: Record<
    string,
    {
      post?: {
        operationId: string;
        'x-delivery-phase': string;
        responses: Record<string, unknown>;
      };
    }
  >;
};
const p1 = catalog.tools.filter((tool) => tool.deliveryPhase === 'P1');
describe.each(['memory', 'sqlite'] as const)('%s current P1+P2 transport contract', (kind) => {
  it('publishes all18 resolved pairs while retaining all15 P1 and rejects actual wire schema errors before effects', async () => {
    const h = await e2eHarness(kind);
    try {
      const client = h.operator;
      const listed = await client.listTools();
      expect(p1).toHaveLength(15);
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        catalog.tools.map((tool) => tool.name).sort(),
      );
      expect(catalog.tools).toHaveLength(18);
      for (const tool of catalog.tools) {
        const operation = tool.name.replace('postbox_shared_', '');
        const http = api.paths[tool.http.path]!.post!;
        expect(http.operationId).toBe('shared_' + operation);
        expect(http['x-delivery-phase']).toBe(tool.deliveryPhase);
        expect(http.responses['200']).toBeDefined();
        const schema = listed.tools.find((candidate) => candidate.name === tool.name)!.inputSchema;
        expect(schema.type).toBe('object');
        expect(JSON.stringify(schema)).not.toContain('"$ref"');
        const input = {
          contractVersion: '1.0',
          requestId: 'invalid-' + operation,
          correlationId: 'parity-' + operation,
          unexpected: 'PRIVATE-PARITY-CANARY',
        };
        const response = await fetch(h.coordinatorUrl + tool.http.path, {
          method: tool.http.method,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + tokens.operator,
          },
          body: JSON.stringify(input),
        });
        const body = (await response.json()) as Record<string, unknown>;
        const mcp = await mcpResult(client, operation, input);
        expect(response.status).toBe(400);
        expect(mcp.isError).toBe(true);
        expect(body).toMatchObject({ code: 'BAD_REQUEST', correlationId: input.correlationId });
        expect(mcp.body).toMatchObject({ code: 'BAD_REQUEST', correlationId: input.correlationId });
        expect(JSON.stringify([body, mcp.body])).not.toContain('PRIVATE-PARITY-CANARY');
      }
      expect(h.store.getTenant(tenant)).toBeUndefined();
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      expect(h.identityCalls()).toBe(0);
    } finally {
      await h.close();
    }
  }, 15000);
});
