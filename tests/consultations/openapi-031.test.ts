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
