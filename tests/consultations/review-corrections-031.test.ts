import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeParityHarness, callTool, type ParityHarness } from '../contract/harness';
import { config } from './inputs';
import { selectAdvisors, validatePass1 } from '../../src/domain/consultation';
import type { Preparation } from '../../specs/031-advisor-council/schemas';
let h: ParityHarness;
let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'postbox-031-review-'));
  h = await makeParityHarness();
  h.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: config });
});
afterEach(async () => {
  await h.closeAll();
  rmSync(dir, { recursive: true, force: true });
});
const headers = { 'x-postbox-actor': 'owner' };
const request = (repoPath: string) => ({
  key: 'p',
  repoPath,
  mode: 'advisor',
  question: 'Q',
  scope: 'S',
  options: [],
  ruleOuts: [],
  sources: [{ path: 'src', identity: 'pin' }],
});
it('raw HTTP config rejects unknown/coercible consultation fields before altering exact bytes', async () => {
  const file = join(dir, '.postbox', 'crew.yaml');
  const original = readFileSync(file);
  for (const bad of [
    { ...config, unknownField: true },
    { ...config, advisors: { a: { ...config.advisors.a, label: 123 } } },
    { ...config, advisors: { a: { ...config.advisors.a, prompt: 123 } } },
  ]) {
    const response = await h.app.inject({
      method: 'PUT',
      url: '/v1/crew/projects/config',
      headers,
      payload: { repoPath: dir, config: { consultations: bad } },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(readFileSync(file)).toEqual(original);
  }
});
it('oversized final YAML cannot replace an already-readable config even when request schema is valid', async () => {
  const file = join(dir, '.postbox', 'crew.yaml');
  const original = readFileSync(file);
  const advisors = Object.fromEntries(
    Array.from({ length: 16 }, (_, i) => [
      'p' + i,
      { provider: 'codex', model: 'model', reasoningLevel: 'high', prompt: 'x'.repeat(4096) },
    ]),
  );
  const response = await h.app.inject({
    method: 'PUT',
    url: '/v1/crew/projects/config',
    headers,
    payload: { repoPath: dir, config: { consultations: { advisors } } },
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(readFileSync(file)).toEqual(original);
  expect(h.services.projectConfig.read(dir).consultations).toEqual(config);
});
it('schema-valid supplementary Unicode retains code-point lengths through HTTP, MCP and protocol', async () => {
  const question = '💡'.repeat(2050);
  const body = { ...request(dir), question };
  const http = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers,
    payload: body,
  });
  expect(http.statusCode, http.body).toBe(200);
  expect(http.json<Preparation>().request.question).toBe(question);
  const client = await h.mcpFor({ tenantId: 'default', actorId: 'owner' });
  expect(
    (await callTool<Preparation>(client, 'postbox_consultation_prepare', { ...body, key: 'mcp' }))
      .request.question,
  ).toBe(question);
  const pass = {
    recommendation: question,
    evidence: [],
    assumptions: [],
    risks: [],
    confidence: { level: 'low', reason: 'Supplied' },
    challengeClaims: [],
    ownerDecisions: [],
    changeMyMind: [],
  };
  expect(validatePass1(pass).recommendation).toBe(question);
  const unicodeConfig = {
    advisors: { a: { ...config.advisors.a, prompt: question, label: '💡'.repeat(101) } },
  };
  const saved = await h.app.inject({
    method: 'PUT',
    url: '/v1/crew/projects/config',
    headers,
    payload: { repoPath: dir, config: { consultations: unicodeConfig } },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(h.services.projectConfig.read(dir).consultations).toEqual(unicodeConfig);
});
it('HTTP early total-size rejection is the specified400, with no preparation admitted', async () => {
  const body = { ...request(dir), options: Array.from({ length: 9 }, () => 'x'.repeat(4096)) };
  const response = await h.app.inject({
    method: 'POST',
    url: '/v1/consultations/prepare',
    headers,
    payload: body,
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json().code).toBe('INVALID_BODY');
  expect(h.services.store.countPreparedConsultations('default', 'owner')).toBe(0);
});
it('valid sourced rank zero keeps its provenance', () => {
  const v = selectAdvisors({ mode: 'advisor' }, { advisors: { a: config.advisors.a } }, [
    {
      provider: 'codex',
      model: 'opus[1m]',
      reasoningLevel: 'high',
      available: true,
      availabilitySource: 'fake:availability',
      family: 'f',
      vendor: 'v',
      lineageSource: 'fake:lineage',
      reasoningRank: 0,
      reasoningSource: 'fake:rank-zero',
    },
  ]);
  expect(v.profiles[0]?.metadataSources).toContain('fake:rank-zero');
});
it('distinct HTTP/MCP preserving config operation retains current subtree instead of stale supplied profiles', async () => {
  const stale = h.services.projectConfig.read(dir);
  const edited = {
    ...config,
    advisors: { ...config.advisors, a: { ...config.advisors.a, prompt: 'Intervening edit' } },
  };
  h.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: edited });
  const payload = { repoPath: dir, config: { ...stale, maxParallelWorkers: 6 } };
  const response = await h.app.inject({
    method: 'POST',
    url: '/v1/crew/projects/config/preserve',
    headers,
    payload,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(h.services.projectConfig.read(dir)).toEqual({
    maxParallelWorkers: 6,
    consultations: edited,
  });
  const client = await h.mcpFor({ tenantId: 'default', actorId: 'owner' });
  const reply = await callTool<{ config: { consultations: unknown } }>(
    client,
    'postbox_config_preserve',
    { repoPath: dir, config: { ...stale, maxParallelWorkers: 7 } },
  );
  expect(reply.config.consultations).toEqual(edited);
});

for (const method of ['PUT', 'POST'] as const)
  it(
    method + ' resolves roles before write and keeps an invalid save from damaging readable config',
    async () => {
      const file = join(dir, '.postbox', 'crew.yaml');
      const original = readFileSync(file);
      const url =
        method === 'PUT' ? '/v1/crew/projects/config' : '/v1/crew/projects/config/preserve';
      const invalid = await h.app.inject({
        method,
        url,
        headers,
        payload: {
          repoPath: dir,
          config: { roles: { 'missing-kind': { label: 'Incomplete custom role' } } },
        },
      });
      expect(invalid.statusCode, invalid.body).toBe(400);
      expect(readFileSync(file)).toEqual(original);
      const read = await h.app.inject({
        method: 'GET',
        url: '/v1/crew/projects/config?repoPath=' + encodeURIComponent(dir),
        headers,
      });
      expect(read.statusCode, read.body).toBe(200);
      const valid = await h.app.inject({
        method,
        url,
        headers,
        payload: {
          repoPath: dir,
          config: { roles: { worker: { prompt: 'Kind-less global overlay remains valid' } } },
        },
      });
      expect(valid.statusCode, valid.body).toBe(200);
    },
  );
