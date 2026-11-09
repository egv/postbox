import { describe, it, expect } from 'vitest';
import { MemoryStore } from '../../src/store/memory';
import { CrewRolesService } from '../../src/services/crew-roles';
import { PostboxError } from '../../src/domain/errors';
import { DEFAULT_TENANT, type RoleDefinition } from '../../src/domain/types';

function svc(): CrewRolesService {
  return new CrewRolesService(new MemoryStore());
}

/** Run `fn`, expect it to throw a PostboxError, and return it for code asserts. */
function caught(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PostboxError) return err;
    throw err;
  }
  throw new Error('expected a PostboxError to be thrown');
}

const custom = (over: Partial<RoleDefinition>): RoleDefinition => ({
  key: 'doc-writer',
  label: 'Doc Writer',
  kind: 'worker',
  description: 'writes docs',
  prompt: 'do the docs',
  model: null,
  tags: [],
  ...over,
});

describe('CrewRolesService CRUD guards (006 FR-002)', () => {
  it('normalizes an empty model to null (use the default model)', () => {
    const s = svc();
    const saved = s.upsert(DEFAULT_TENANT, custom({ key: 'analyzer', model: '' }));
    expect(saved.model).toBeNull();
  });

  it('seeds the three built-ins on first read', () => {
    const s = svc();
    expect(
      s
        .list(DEFAULT_TENANT)
        .map((r) => r.key)
        .sort(),
    ).toEqual(['planner', 'reviewer', 'worker']);
  });

  it('rejects deleting a built-in role (FORBIDDEN)', () => {
    const s = svc();
    expect(caught(() => s.delete(DEFAULT_TENANT, 'planner')).code).toBe('FORBIDDEN');
    expect(caught(() => s.delete(DEFAULT_TENANT, 'worker')).code).toBe('FORBIDDEN');
  });

  it('rejects deleting an unknown role (NOT_FOUND)', () => {
    const s = svc();
    expect(caught(() => s.delete(DEFAULT_TENANT, 'ghost')).code).toBe('NOT_FOUND');
  });

  it('rejects changing a built-in role kind (FORBIDDEN)', () => {
    const s = svc();
    const planner = s.get(DEFAULT_TENANT, 'planner');
    expect(caught(() => s.upsert(DEFAULT_TENANT, { ...planner, kind: 'worker' })).code).toBe(
      'FORBIDDEN',
    );
  });

  it('allows editing a built-in label/description/prompt/model (kind unchanged)', () => {
    const s = svc();
    const planner = s.get(DEFAULT_TENANT, 'planner');
    const updated = s.upsert(DEFAULT_TENANT, {
      ...planner,
      label: 'Chief',
      description: 'new desc',
      prompt: 'new prompt',
      model: 'claude-opus-4-8',
    });
    expect(updated.label).toBe('Chief');
    expect(updated.model).toBe('claude-opus-4-8');
    expect(updated.kind).toBe('coordinator');
    // Persisted.
    expect(s.get(DEFAULT_TENANT, 'planner').label).toBe('Chief');
  });

  it('rejects a coordinator-kind custom role (INVALID_BODY)', () => {
    const s = svc();
    expect(
      caught(() => s.upsert(DEFAULT_TENANT, custom({ key: 'archon', kind: 'coordinator' }))).code,
    ).toBe('INVALID_BODY');
  });

  it('accepts worker- and reviewer-kind custom roles', () => {
    const s = svc();
    const w = s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer', kind: 'worker' }));
    expect(w.kind).toBe('worker');
    const r = s.upsert(DEFAULT_TENANT, custom({ key: 'sec-reviewer', kind: 'reviewer' }));
    expect(r.kind).toBe('reviewer');
    const keys = s.list(DEFAULT_TENANT).map((x) => x.key);
    expect(keys).toContain('doc-writer');
    expect(keys).toContain('sec-reviewer');
  });

  it('validates the model token (null allowed, bad token rejected)', () => {
    const s = svc();
    const ok = s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer', model: null }));
    expect(ok.model).toBeNull();
    const pinned = s.upsert(
      DEFAULT_TENANT,
      custom({ key: 'doc-writer', model: 'claude-opus-4-8' }),
    );
    expect(pinned.model).toBe('claude-opus-4-8');
    expect(
      caught(() => s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer', model: 'bad model!' })))
        .code,
    ).toBe('INVALID_BODY');
  });

  it('rejects an unsafe role key token (INVALID_BODY)', () => {
    const s = svc();
    expect(caught(() => s.upsert(DEFAULT_TENANT, custom({ key: 'bad key' }))).code).toBe(
      'INVALID_BODY',
    );
  });

  it('persists tags and dedupes them order-preserving (007 FR-001)', () => {
    const s = svc();
    const saved = s.upsert(
      DEFAULT_TENANT,
      custom({ key: 'doc-writer', tags: ['docs', 'security', 'docs'] }),
    );
    expect(saved.tags).toEqual(['docs', 'security']);
    // Persisted on re-read.
    expect(s.get(DEFAULT_TENANT, 'doc-writer').tags).toEqual(['docs', 'security']);
  });

  it('rejects an unsafe tag token (INVALID_BODY)', () => {
    const s = svc();
    expect(
      caught(() => s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer', tags: ['bad tag!'] })))
        .code,
    ).toBe('INVALID_BODY');
  });

  it('accepts an empty tags array', () => {
    const s = svc();
    expect(s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer', tags: [] })).tags).toEqual([]);
  });

  it('deletes a custom role', () => {
    const s = svc();
    s.upsert(DEFAULT_TENANT, custom({ key: 'doc-writer' }));
    s.delete(DEFAULT_TENANT, 'doc-writer');
    expect(s.list(DEFAULT_TENANT).map((x) => x.key)).not.toContain('doc-writer');
  });

  it('get throws NOT_FOUND for an unknown role', () => {
    const s = svc();
    expect(caught(() => s.get(DEFAULT_TENANT, 'ghost')).code).toBe('NOT_FOUND');
  });
});

describe('CrewRolesService project scope (009 FR-001/FR-003)', () => {
  const PROJ = '/repo/alpha';

  it('resolveForProject with no overrides returns the global roles (back-compat)', () => {
    const s = svc();
    const global = s.list(DEFAULT_TENANT);
    expect(s.resolveForProject(DEFAULT_TENANT).map((r) => r.key)).toEqual(global.map((r) => r.key));
    expect(s.resolveForProject(DEFAULT_TENANT, PROJ).map((r) => r.key)).toEqual(
      global.map((r) => r.key),
    );
  });

  it('merges a project override over the global role (project wins per key)', () => {
    const s = svc();
    // Override the built-in worker's prompt at the project scope only.
    const worker = s.get(DEFAULT_TENANT, 'worker');
    s.upsert(DEFAULT_TENANT, { ...worker, prompt: 'alpha worker prompt' }, PROJ);

    // Global is untouched; the project-merged view sees the override.
    expect(s.get(DEFAULT_TENANT, 'worker').prompt).toBe(worker.prompt);
    const merged = s.resolveForProject(DEFAULT_TENANT, PROJ);
    expect(merged.find((r) => r.key === 'worker')?.prompt).toBe('alpha worker prompt');
    // Other roles still come from global, and no duplicate worker row appears.
    expect(merged.filter((r) => r.key === 'worker')).toHaveLength(1);
    expect(merged.map((r) => r.key)).toContain('planner');
  });

  it('adds a project-only custom role on top of the global roles', () => {
    const s = svc();
    s.upsert(DEFAULT_TENANT, custom({ key: 'alpha-doc', prompt: 'alpha only' }), PROJ);
    // Global scope does not see it; the project-merged view does.
    expect(s.list(DEFAULT_TENANT).map((r) => r.key)).not.toContain('alpha-doc');
    expect(s.resolveForProject(DEFAULT_TENANT, PROJ).map((r) => r.key)).toContain('alpha-doc');
  });

  it('reverts a project override by deleting it (falls back to global)', () => {
    const s = svc();
    const worker = s.get(DEFAULT_TENANT, 'worker');
    s.upsert(DEFAULT_TENANT, { ...worker, prompt: 'temp override' }, PROJ);
    expect(s.resolveForProject(DEFAULT_TENANT, PROJ).find((r) => r.key === 'worker')?.prompt).toBe(
      'temp override',
    );
    // Deleting a built-in override at project scope IS allowed (revert).
    s.delete(DEFAULT_TENANT, 'worker', PROJ);
    expect(s.resolveForProject(DEFAULT_TENANT, PROJ).find((r) => r.key === 'worker')?.prompt).toBe(
      worker.prompt,
    );
  });

  it('rejects reverting an override that does not exist (NOT_FOUND)', () => {
    const s = svc();
    expect(caught(() => s.delete(DEFAULT_TENANT, 'worker', PROJ)).code).toBe('NOT_FOUND');
  });

  it('still forbids deleting a built-in role at the GLOBAL scope', () => {
    const s = svc();
    expect(caught(() => s.delete(DEFAULT_TENANT, 'worker')).code).toBe('FORBIDDEN');
  });
});
