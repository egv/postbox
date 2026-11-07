import { describe, it, expect } from 'vitest';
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
});
