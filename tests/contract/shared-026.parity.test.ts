import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import {
  sharedCatalog,
  sharedDefinition,
  sharedOperations,
  sharedSchema,
} from '../../src/contracts/shared';
import { sharedTools } from '../../src/mcp/tools/shared';
import { envelope, tokens, tenant, mcpResult } from '../helpers/shared-026';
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
const currentToolNames = [
  ...catalog.tools.map((tool) => tool.name),
  'postbox_shared_qa_submit',
  'postbox_shared_question_ask',
  'postbox_shared_question_sync',
  'postbox_shared_verification_inbox',
  'postbox_shared_verification_claim',
  'postbox_shared_verification_renew',
  'postbox_shared_verification_report',
  'postbox_shared_blackboard',
  'postbox_shared_pact_propose',
  'postbox_shared_pact_respond',
  'postbox_shared_coordination_complete',
  'postbox_shared_conflict_report',
].sort();

it('keeps current catalog, schemas and MCP tools in parity without transport listeners', () => {
  expect(sharedCatalog.map((tool) => tool.name).sort()).toEqual(currentToolNames);
  expect(sharedTools.map((tool) => tool.name).sort()).toEqual(currentToolNames);
  expect(sharedOperations.map((operation) => `postbox_shared_${operation}`).sort()).toEqual(
    currentToolNames,
  );
  expect(new Set(sharedCatalog.map((tool) => tool.http.path)).size).toBe(30);
  expect(sharedCatalog.find((tool) => tool.name === 'postbox_shared_blackboard')).toMatchObject({
    http: { method: 'POST', path: '/v1/shared/blackboard' },
    deliveryPhase: '059',
  });
  for (const operation of sharedOperations) {
    const schema = sharedSchema(operation);
    const tool = sharedCatalog.find(
      (candidate) => candidate.name === `postbox_shared_${operation}`,
    )!;
    const output = sharedDefinition(tool.outputSchema.$ref.replace('#/$defs/', ''));
    expect(schema.type).toBe('object');
    if (operation === 'blackboard') expect(output.type).toBe('object');
    expect(JSON.stringify([schema, output])).not.toContain('"$ref"');
  }
});

describe.each(['memory', 'sqlite'] as const)('%s current P1+P2 transport contract', (kind) => {
  it('publishes 30 resolved pairs while retaining the 15 P1 tools and rejects wire schema errors before effects', async () => {
    const h = await e2eHarness(kind);
    try {
      const client = h.operator;
      const credentialFile = join(h.root, 'pipeline-operator-credential');
      const configPath = join(h.root, 'pipeline-operator-config.json');
      await writeFile(credentialFile, tokens.operator, { mode: 0o600 });
      await writeFile(
        configPath,
        JSON.stringify({
          ...JSON.parse(await readFile(h.ownerConfigs.a!, 'utf8')),
          credentialFile,
          coordinatorUrl: h.coordinatorUrl,
        }),
        { mode: 0o600 },
      );
      const pipelineClient = await h.bridge(configPath);
      const listed = await client.listTools();
      expect(p1).toHaveLength(15);
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        [
          ...currentToolNames,
          'postbox_pool_verification_bundle_read',
          'postbox_pool_verification_bundle_upload',
        ].sort(),
      );
      expect(catalog.tools).toHaveLength(18);
      for (const tool of sharedCatalog) {
        const operation = tool.name.replace('postbox_shared_', '');
        if (catalog.tools.some((legacy) => legacy.name === tool.name)) {
          const http = api.paths[tool.http.path]!.post!;
          expect(http.operationId).toBe('shared_' + operation);
          expect(http['x-delivery-phase']).toBe(tool.deliveryPhase);
          expect(http.responses['200']).toBeDefined();
        }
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
        const mcp = await mcpResult(
          tool.deliveryPhase === '045' || tool.deliveryPhase === '059' ? pipelineClient : client,
          operation,
          input,
        );
        expect(response.status).toBe(400);
        expect(mcp.isError).toBe(true);
        expect(body).toMatchObject({ code: 'BAD_REQUEST', correlationId: input.correlationId });
        expect(mcp.body).toMatchObject({ code: 'BAD_REQUEST', correlationId: input.correlationId });
        expect(JSON.stringify([body, mcp.body])).not.toContain('PRIVATE-PARITY-CANARY');
      }
      const sha = 'a'.repeat(40);
      const missingRun = { ...envelope('unknown-run'), runId: 'unknown-run' };
      const requests = {
        question_ask: {
          ...missingRun,
          question: 'What should the product do after expiry?',
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'Expiry behavior',
        },
        question_sync: missingRun,
        qa_submit: {
          ...missingRun,
          sessionId: 'qa-session',
          generation: 0,
          processInstanceId: 'qa-process',
          assignmentId: 'qa-assignment',
          token: 'Q'.repeat(43),
          attempt: 0,
          reviewedIntegrationSha: sha,
          headSha: sha,
          observedTreeSha: sha,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Expiry is handled', passed: true }],
          commandEvidence: [{ command: 'npm test', exitCode: 0 }],
          findings: [],
        },
      };
      for (const [operation, input] of Object.entries(requests)) {
        const tool = sharedCatalog.find(({ name }) => name === 'postbox_shared_' + operation)!;
        const http = await fetch(h.coordinatorUrl + tool.http.path, {
          method: tool.http.method,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + tokens.operator,
          },
          body: JSON.stringify(input),
        });
        expect(http.status).toBe(404);
        const mcp = await mcpResult(pipelineClient, operation, input);
        expect(mcp.isError).toBe(true);
        expect(mcp.body).toEqual(await http.json());
        expect(mcp.body).toMatchObject({ code: 'NOT_FOUND', correlationId: input.correlationId });
      }
      expect(h.store.getTenant(tenant)).toBeUndefined();
      expect(h.store.listSharedRuns(tenant)).toEqual([]);
      expect(h.identityCalls()).toBe(0);
    } finally {
      await h.close();
    }
  }, 15000);
});
