import { describe, it, expect } from 'vitest';
import accepted from '../../specs/030-crew-input-supervision/openapi.json';
import { buildOpenApiDocument } from '../../src/contracts/openapi';

describe('OpenAPI generation (T019)', () => {
  it('describes the implemented operations and shares the Error schema', () => {
    const doc = buildOpenApiDocument() as {
      paths: Record<string, Record<string, { operationId: string }>>;
      components: { schemas: Record<string, unknown> };
    };
    const operationIds = Object.values(doc.paths).flatMap((methods) =>
      Object.values(methods).map((op) => op.operationId),
    );
    expect(operationIds).toEqual(
      expect.arrayContaining(['registerActor', 'sendMessage', 'fetchInbox', 'ackMessages']),
    );
    expect(doc.components.schemas.Error).toBeDefined();
    expect(doc.components.schemas.SendMessage).toBeDefined();
  });
  it('documents attempt-checked review and idempotent retry in the HTTP source contract', () => {
    const doc = buildOpenApiDocument() as {
      paths: Record<
        string,
        { post?: { requestBody: { content: Record<string, { schema: { $ref: string } }> } } }
      >;
      components: {
        schemas: Record<
          string,
          { properties?: Record<string, unknown>; dependencies?: Record<string, string[]> }
        >;
      };
    };
    expect(
      doc.paths['/crew/runs/{id}/tasks/{taskId}/reviews']?.post?.requestBody.content[
        'application/json'
      ]?.schema.$ref,
    ).toBe('#/components/schemas/ReviewSubmission');
    expect(doc.components.schemas.ReviewSubmission?.properties?.expectedAttempt).toMatchObject({
      type: 'integer',
      minimum: 0,
    });
    expect(doc.components.schemas.RetryTask?.dependencies).toEqual({
      key: ['expectedRevision'],
      expectedRevision: ['key'],
    });
  });
  it('resolves every local schema reference used by the combined operations', () => {
    const doc = buildOpenApiDocument();
    const components = (doc.components as { schemas: Record<string, unknown> }).schemas;
    const missing: string[] = [];
    function visit(value: unknown): void {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (
          key === '$ref' &&
          typeof child === 'string' &&
          child.startsWith('#/components/schemas/')
        ) {
          const name = child.slice('#/components/schemas/'.length);
          if (!(name in components)) missing.push(name);
        } else visit(child);
      }
    }
    visit(doc);
    expect([...new Set(missing)]).toEqual([]);
  });
});

it('IR0-09 publishes the accepted 030 declarations for every changed route', () => {
  type Operation = Record<string, unknown> & { responses: Record<string, unknown> };
  const runtime = buildOpenApiDocument() as { paths: Record<string, Record<string, Operation>> };
  const mapped = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mapped);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        key === '$ref' && typeof entry === 'string'
          ? entry.replace('#/components/schemas/', '#/components/schemas/CrewInput030')
          : mapped(entry),
      ]),
    );
  };
  for (const [path, methods] of Object.entries(accepted.paths)) {
    for (const [method, contract] of Object.entries(methods)) {
      const actual = runtime.paths[path.slice(3)]?.[method];
      expect.soft(actual, `${method} ${path}`).toBeDefined();
      expect
        .soft(actual?.responses, `${method} ${path} responses`)
        .toEqual(mapped(contract.responses));
      for (const [key, value] of Object.entries(contract)) {
        if (key.startsWith('x-') || key === 'security' || key === 'parameters')
          expect.soft(actual?.[key], `${method} ${path} ${key}`).toEqual(mapped(value));
      }
    }
  }
});
