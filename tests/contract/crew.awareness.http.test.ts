import { afterEach, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { buildOpenApiDocument } from '../../src/contracts/openapi';
import {
  OverlapListSchema,
  RegistrySchema,
  StartCrewRunSchema,
  TerritoryUpdateSchema,
} from '../../src/contracts/crew';
import { makeHarness, type TestHarness } from '../helpers';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

it('documents and serves the awareness HTTP contract', async () => {
  h = await makeHarness();
  const doc = buildOpenApiDocument() as {
    paths: Record<
      string,
      Record<string, { operationId: string; responses: Record<string, unknown> }>
    >;
    components: { schemas: Record<string, unknown> };
  };
  for (const [path, method, id, status] of [
    ['/crew/runs', 'post', 'startCrewRun', '201'],
    ['/crew/runs/{id}/territory', 'put', 'updateCrewTerritory', '200'],
    ['/crew/projects/registry', 'get', 'crewRegistry', '200'],
    ['/crew/runs/{id}/overlaps', 'get', 'crewOverlaps', '200'],
  ]) {
    expect(doc.paths[path!]?.[method!]?.operationId).toBe(id);
    expect(doc.paths[path!]?.[method!]?.responses[status!]).toBeDefined();
  }
  for (const name of ['StartCrewRun', 'TerritoryUpdate', 'CrewRegistry', 'CrewOverlapList'])
    expect(doc.components.schemas[name]).toBeDefined();
  const headers = { 'x-postbox-actor': 'operator' };
  const body = {
    brief: 'first',
    workingContext: { repoPath: '/tmp/http-awareness' },
    territory: ['src'],
  };
  expect(Value.Check(StartCrewRunSchema, body)).toBe(true);
  const start = await h.app.inject({
    method: 'POST',
    url: '/v1/crew/runs',
    headers,
    payload: body,
  });
  expect(start.statusCode).toBe(201);
  expect(start.json()).toEqual({
    id: expect.any(String),
    state: 'planning',
    createdAt: expect.any(String),
    supervision: 'unbound',
    supervisionReason: 'trusted_native_origin_unavailable',
  });
  const a = start.json().id as string;
  const next = await h.app.inject({
    method: 'POST',
    url: '/v1/crew/runs',
    headers,
    payload: { ...body, brief: 'second', territory: [] },
  });
  const b = next.json().id as string;
  const planner = h.services.store.listCrewMembers(b).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, b, [
    { id: 'work', description: 'work' },
  ]);
  const updateBody = { territory: ['src/file'] };
  expect(Value.Check(TerritoryUpdateSchema, updateBody)).toBe(true);
  const update = await h.app.inject({
    method: 'PUT',
    url: `/v1/crew/runs/${b}/territory`,
    headers: { 'x-postbox-actor': planner.id },
    payload: updateBody,
  });
  expect(update.statusCode).toBe(200);
  expect(update.json()).toEqual(updateBody);
  const registry = await h.app.inject({
    method: 'GET',
    url: '/v1/crew/projects/registry?repoPath=/tmp/http-awareness',
    headers,
  });
  expect(registry.statusCode).toBe(200);
  expect(Value.Check(RegistrySchema, registry.json())).toBe(true);
  expect(registry.json()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: a, territory: ['src'] }),
      expect.objectContaining({ id: b, territory: ['src/file'] }),
    ]),
  );
  const overlap = await h.app.inject({
    method: 'GET',
    url: `/v1/crew/runs/${a}/overlaps`,
    headers,
  });
  expect(overlap.statusCode).toBe(200);
  expect(Value.Check(OverlapListSchema, overlap.json())).toBe(true);
  expect(overlap.json()).toEqual([
    expect.objectContaining({ id: b, overlaps: [{ left: 'src', right: 'src/file' }] }),
  ]);
});
