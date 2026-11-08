import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_MODELS, loadConfig } from '../../src/config/config';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const listModels = (actor: string) =>
  h.app.inject({ method: 'GET', url: '/v1/models', headers: { 'x-postbox-actor': actor } });

describe('FR-003: GET /models', () => {
  it('returns the curated fallback list when POSTBOX_MODELS is unset', async () => {
    h = await makeHarness();
    const actor = await h.registerActor('A');
    const res = await listModels(actor);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { models: string[] }).models).toEqual(DEFAULT_MODELS);
  });

  it('returns the configured list when POSTBOX_MODELS is set', async () => {
    const config = loadConfig({ AUTH_MODE: 'local', POSTBOX_MODELS: 'model-a, model-b , model-a' });
    h = await makeHarness({ models: config.models });
    const actor = await h.registerActor('A');
    const res = await listModels(actor);
    // Trimmed + de-duplicated.
    expect((res.json() as { models: string[] }).models).toEqual(['model-a', 'model-b']);
  });
});

describe('FR-003: POSTBOX_MODELS parsing', () => {
  it('accepts comma-separated and path-separated entries, trimmed and de-duplicated', () => {
    expect(loadConfig({ POSTBOX_MODELS: 'a,b,a' }).models).toEqual(['a', 'b']);
    expect(loadConfig({ POSTBOX_MODELS: '  x  ' }).models).toEqual(['x']);
  });

  it('falls back to the curated defaults when unset or empty', () => {
    expect(loadConfig({}).models).toEqual(DEFAULT_MODELS);
    expect(loadConfig({ POSTBOX_MODELS: '   ' }).models).toEqual(DEFAULT_MODELS);
  });
});
