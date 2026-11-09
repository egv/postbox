import { describe, it, expect, afterEach } from 'vitest';
import { makeHarness, type TestHarness } from '../helpers';
import type { ProjectSettingsView, RoleDefinitionView } from '../../src/contracts/crew';

let h: TestHarness;
afterEach(async () => {
  await h?.app.close();
});

const AUTH = { 'x-postbox-actor': 'operator' };

const get = (url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });
const put = (url: string, payload: object) =>
  h.app.inject({ method: 'PUT', url, headers: AUTH, payload });
const del = (url: string) => h.app.inject({ method: 'DELETE', url, headers: AUTH });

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

describe('009 project settings routes (FR-002/FR-004 backend)', () => {
  it('lists, reads, and upserts a project max_parallel_workers', async () => {
    h = await makeHarness(); // defaultProjectMaxWorkers = 4
    // No projects yet.
    expect((await get('/v1/crew/projects')).json()).toEqual({ projects: [] });

    // Unknown project → default row (null max, effective = global default 4).
    const unknown = (
      await get('/v1/crew/projects/settings?projectPath=/tmp/alpha')
    ).json() as ProjectSettingsView;
    expect(unknown.maxParallelWorkers).toBeNull();
    expect(unknown.effectiveMaxWorkers).toBe(4);

    // Upsert a max, then read it back with the effective value folded in.
    const put1 = await put('/v1/crew/projects/settings', {
      projectPath: '/tmp/alpha',
      maxParallelWorkers: 8,
    });
    expect(put1.statusCode).toBe(200);
    expect((put1.json() as ProjectSettingsView).maxParallelWorkers).toBe(8);
    const read = (
      await get('/v1/crew/projects/settings?projectPath=/tmp/alpha')
    ).json() as ProjectSettingsView;
    expect(read.maxParallelWorkers).toBe(8);
    expect(read.effectiveMaxWorkers).toBe(8);

    // It now appears in the known-projects list.
    const list = (await get('/v1/crew/projects')).json() as { projects: ProjectSettingsView[] };
    expect(list.projects.map((p) => p.projectPath)).toEqual(['/tmp/alpha']);
  });

  it('a missing projectPath query is a 400, not a crash', async () => {
    h = await makeHarness();
    const res = await get('/v1/crew/projects/settings');
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('INVALID_BODY');
  });

  it('rejects a non-integer max via schema validation (400)', async () => {
    h = await makeHarness();
    const res = await put('/v1/crew/projects/settings', {
      projectPath: '/tmp/alpha',
      maxParallelWorkers: 2.5,
    });
    expect(res.statusCode).toBe(400);
  });

  it('keys a project by canonical path (a trailing slash hits the same row)', async () => {
    h = await makeHarness();
    await put('/v1/crew/projects/settings', { projectPath: '/tmp/beta', maxParallelWorkers: 5 });
    const viaSlash = (
      await get('/v1/crew/projects/settings?projectPath=/tmp/beta/')
    ).json() as ProjectSettingsView;
    expect(viaSlash.maxParallelWorkers).toBe(5);
    // Only one row despite two spellings.
    const list = (await get('/v1/crew/projects')).json() as { projects: ProjectSettingsView[] };
    expect(list.projects).toHaveLength(1);
  });
});

describe('009 project-scoped role routes (FR-001/FR-004 backend)', () => {
  it('scopes role GET/PUT/DELETE by projectPath; global stays unchanged', async () => {
    h = await makeHarness();
    const PROJ = '/tmp/proj';

    // Override the built-in worker's prompt at the project scope only.
    const put1 = await put(
      `/v1/crew/roles/worker?projectPath=${PROJ}`,
      roleBody({ key: 'worker', prompt: 'project worker' }),
    );
    expect(put1.statusCode).toBe(200);
    expect((put1.json() as RoleDefinitionView).prompt).toBe('project worker');

    // Global GET is untouched.
    const globalRoles = (await get('/v1/crew/roles')).json() as { roles: RoleDefinitionView[] };
    expect(globalRoles.roles.find((r) => r.key === 'worker')?.prompt).not.toBe('project worker');

    // Project GET returns the merged/effective roles (override wins, no dupes).
    const projRoles = (await get(`/v1/crew/roles?projectPath=${PROJ}`)).json() as {
      roles: RoleDefinitionView[];
    };
    const workerRows = projRoles.roles.filter((r) => r.key === 'worker');
    expect(workerRows).toHaveLength(1);
    expect(workerRows[0]?.prompt).toBe('project worker');
    // Other roles still present from global.
    expect(projRoles.roles.map((r) => r.key)).toContain('planner');

    // Revert: DELETE at the project scope falls back to the global value.
    const delRes = await del(`/v1/crew/roles/worker?projectPath=${PROJ}`);
    expect(delRes.statusCode).toBe(204);
    const afterRevert = (await get(`/v1/crew/roles?projectPath=${PROJ}`)).json() as {
      roles: RoleDefinitionView[];
    };
    expect(afterRevert.roles.find((r) => r.key === 'worker')?.prompt).not.toBe('project worker');
  });

  it('still forbids deleting a built-in role at the global scope (403)', async () => {
    h = await makeHarness();
    const res = await del('/v1/crew/roles/worker');
    expect(res.statusCode).toBe(403);
  });
});
