import { expect, it } from 'vitest';
import { buildOpenApiDocument } from '../../src/contracts/openapi';
import { consultationOperations } from '../../specs/031-advisor-council/schemas';
it('OpenAPI describes every consultation operation, result and typed unsupported error', () => {
  const document = buildOpenApiDocument() as {
    paths: Record<string, { post: { operationId: string; responses: Record<string, unknown> } }>;
  };
  for (const name of Object.keys(consultationOperations)) {
    const op = document.paths[`/consultations/${name}`]?.post;
    expect(op).toBeDefined();
    expect(op?.operationId).toBe(`postbox_consultation_${name}`);
    expect(op?.responses['501']).toBeDefined();
  }
});

it('OpenAPI publishes the distinct preserving config POST with the exact reused request and response', () => {
  const document = buildOpenApiDocument() as {
    paths: Record<string, { post: { requestBody: unknown; responses: unknown } }>;
  };
  const op = document.paths['/crew/projects/config/preserve']?.post;
  expect(op).toBeDefined();
  expect(JSON.stringify(op)).toContain('ProjectConfigUpsert');
  expect(JSON.stringify(op)).toContain('CrewProjectConfig');
});

it('publishes all ordinary operations with resolvable execution response references', async () => {
  const { ordinaryOperations } = await import('../../specs/031-advisor-council/ordinary-schemas');
  const document = buildOpenApiDocument() as {
    paths: Record<
      string,
      {
        post: {
          responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
        };
      }
    >;
    components: { schemas: Record<string, unknown> };
  };
  for (const name of Object.keys(ordinaryOperations)) {
    const ref =
      document.paths[`/consultations/${name}`]!.post.responses['200']!.content!['application/json']!
        .schema.$ref;
    expect(document.components.schemas[ref.split('/').at(-1)!], ref).toBeDefined();
  }
});
