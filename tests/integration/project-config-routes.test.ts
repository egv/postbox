import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeHarness, type TestHarness } from '../helpers';
import type { CrewProjectConfigView, RoleDefinitionView } from '../../src/contracts/crew';

let h: TestHarness;
const repos: string[] = [];
afterEach(async () => {
  await h?.app.close();
  for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true });
});

const AUTH = { 'x-postbox-actor': 'operator' };
const get = (url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });
const put = (url: string, payload: object) =>
  h.app.inject({ method: 'PUT', url, headers: AUTH, payload });
const del = (url: string) => h.app.inject({ method: 'DELETE', url, headers: AUTH });

/** A fresh canonical tmp repo (symlinks resolved, as the engine canonicalizes). */
function tmpRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), `postbox-route-${randomUUID()}-`)));
  repos.push(repo);
  return repo;
}

describe('010 project config routes (FR-003/FR-005)', () => {
  it('GET on a repo with no .postbox/crew.yaml returns an empty config + global roles', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    const res = await get(`/v1/crew/projects/config?repoPath=${repo}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as CrewProjectConfigView;
    expect(body.config).toEqual({});
    expect(body.maxParallelWorkers).toBeNull();
    expect(body.repoPath).toBe(repo);
    expect(body.configPath).toBe(join(repo, '.postbox', 'crew.yaml'));
    // The effective roles are exactly the seeded global roster.
    expect(body.roles.map((r) => r.key).sort()).toEqual(['planner', 'reviewer', 'worker']);
  });

  it('PUT writes .postbox/crew.yaml and a re-GET shows the merged effective config', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    const res = await put('/v1/crew/projects/config', {
      repoPath: repo,
      config: {
        maxParallelWorkers: 6,
        roles: {
          worker: { model: 'claude-sonnet-4-6', tags: ['implementation'] },
          'security-reviewer': {
            kind: 'reviewer',
            description: 'Reviews diffs for security issues',
            model: 'claude-opus-4-8',
          },
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(existsSync(join(repo, '.postbox', 'crew.yaml'))).toBe(true);

    const body = (
      await get(`/v1/crew/projects/config?repoPath=${repo}`)
    ).json() as CrewProjectConfigView;
    expect(body.maxParallelWorkers).toBe(6);
    const worker = body.roles.find((r) => r.key === 'worker');
    // Patch semantics: only the set fields override; kind inherits from global.
    expect(worker?.model).toBe('claude-sonnet-4-6');
    expect(worker?.kind).toBe('worker');
    expect(worker?.tags).toEqual(['implementation']);
    const custom = body.roles.find((r) => r.key === 'security-reviewer');
    expect(custom?.kind).toBe('reviewer');
    expect(custom?.model).toBe('claude-opus-4-8');
    // The raw file config round-trips too.
    expect(body.config.maxParallelWorkers).toBe(6);
    expect(body.config.roles?.worker?.model).toBe('claude-sonnet-4-6');
  });

  it('PUT rejects an unsafe model token (400) without writing', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    const res = await put('/v1/crew/projects/config', {
      repoPath: repo,
      config: { roles: { worker: { model: '--danger' } } },
    });
    expect(res.statusCode).toBe(400);
    expect(existsSync(join(repo, '.postbox', 'crew.yaml'))).toBe(false);
  });

  it('PUT rejects a custom coordinator role (400) and a changed built-in kind (403)', async () => {
    h = await makeHarness();
    const repo = tmpRepo();
    const bad = await put('/v1/crew/projects/config', {
      repoPath: repo,
      config: { roles: { helper: { kind: 'coordinator' } } },
    });
    expect(bad.statusCode).toBe(400);
    const builtin = await put('/v1/crew/projects/config', {
      repoPath: repo,
      config: { roles: { worker: { kind: 'reviewer' } } },
    });
    expect(builtin.statusCode).toBe(403);
  });

  it('GET without a repoPath query is a 400, not a crash', async () => {
    h = await makeHarness();
    const res = await get('/v1/crew/projects/config');
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('INVALID_BODY');
  });

  it('confines access: a relative repoPath is rejected (400)', async () => {
    h = await makeHarness();
    const res = await put('/v1/crew/projects/config', {
      repoPath: 'relative/path',
      config: { maxParallelWorkers: 2 },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('global role routes stay global-only after 010 (FR-005)', () => {
  const roleBody = (over: Partial<RoleDefinitionView> = {}): RoleDefinitionView => ({
    key: 'doc-writer',
    label: 'Doc Writer',
    kind: 'worker',
    description: 'writes docs',
    prompt: 'do the docs',
    model: null,
    tags: [],
    ...over,
  });

  it('lists, upserts a custom role, forbids deleting a built-in, deletes a custom', async () => {
    h = await makeHarness();
    const listed = (await get('/v1/crew/roles')).json() as { roles: RoleDefinitionView[] };
    expect(listed.roles.map((r) => r.key).sort()).toEqual(['planner', 'reviewer', 'worker']);

    const up = await put('/v1/crew/roles/doc-writer', roleBody());
    expect(up.statusCode).toBe(200);
    expect((up.json() as RoleDefinitionView).kind).toBe('worker');

    // A built-in cannot be deleted.
    expect((await del('/v1/crew/roles/worker')).statusCode).toBe(403);
    // The custom role can.
    expect((await del('/v1/crew/roles/doc-writer')).statusCode).toBe(204);
  });
});
