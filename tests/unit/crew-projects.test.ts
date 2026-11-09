import { describe, it, expect } from 'vitest';
import { mkdtempSync, symlinkSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryStore } from '../../src/store/memory';
import { loadConfig } from '../../src/config/config';
import { CrewProjectsService } from '../../src/services/crew-projects';
import { PostboxError } from '../../src/domain/errors';
import { DEFAULT_TENANT } from '../../src/domain/types';

function svc(env: NodeJS.ProcessEnv = {}): CrewProjectsService {
  return new CrewProjectsService(new MemoryStore(), loadConfig(env));
}

/** Run `fn`, expect a PostboxError, return it for code asserts. */
function caught(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PostboxError) return err;
    throw err;
  }
  throw new Error('expected a PostboxError to be thrown');
}

describe('CrewProjectsService (009 FR-002)', () => {
  it('returns a default (null max, canonical path) when no row exists', () => {
    const s = svc();
    const got = s.get(DEFAULT_TENANT, '/repo/alpha');
    expect(got.projectPath).toBe('/repo/alpha');
    expect(got.maxParallelWorkers).toBeNull();
  });

  it('upserts and reads back a project max, and lists known projects', () => {
    const s = svc();
    s.upsert(DEFAULT_TENANT, '/repo/alpha', 8);
    s.upsert(DEFAULT_TENANT, '/repo/beta', 2);
    expect(s.get(DEFAULT_TENANT, '/repo/alpha').maxParallelWorkers).toBe(8);
    expect(s.list(DEFAULT_TENANT).map((p) => p.projectPath)).toEqual(['/repo/alpha', '/repo/beta']);
    // Clearing back to the default is expressed as null.
    s.upsert(DEFAULT_TENANT, '/repo/alpha', null);
    expect(s.get(DEFAULT_TENANT, '/repo/alpha').maxParallelWorkers).toBeNull();
  });

  it('effectiveMaxWorkers uses the stored value, else the config default', () => {
    const s = svc({ POSTBOX_PROJECT_MAX_WORKERS: '5' });
    expect(s.effectiveMaxWorkers(s.get(DEFAULT_TENANT, '/repo/alpha'))).toBe(5); // unset → default
    s.upsert(DEFAULT_TENANT, '/repo/alpha', 9);
    expect(s.effectiveMaxWorkers(s.get(DEFAULT_TENANT, '/repo/alpha'))).toBe(9);
  });

  it('rejects a non-positive or non-integer max (INVALID_BODY)', () => {
    const s = svc();
    expect(caught(() => s.upsert(DEFAULT_TENANT, '/repo/alpha', 0)).code).toBe('INVALID_BODY');
    expect(caught(() => s.upsert(DEFAULT_TENANT, '/repo/alpha', -1)).code).toBe('INVALID_BODY');
    expect(caught(() => s.upsert(DEFAULT_TENANT, '/repo/alpha', 1.5)).code).toBe('INVALID_BODY');
  });

  it('rejects a relative path and a null byte (same rules as the spawner)', () => {
    const s = svc();
    expect(caught(() => s.get(DEFAULT_TENANT, 'relative/path')).code).toBe('INVALID_BODY');
    expect(caught(() => s.get(DEFAULT_TENANT, '/repo/a\0b')).code).toBe('INVALID_BODY');
  });

  it('keys a project by its canonical path: a symlink and a trailing slash hit one row', () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), `postbox-proj-${randomUUID()}-`)));
    const link = join(tmpdir(), `postbox-link-${randomUUID()}`);
    symlinkSync(real, link);
    try {
      const s = svc();
      // Write through the symlink...
      s.upsert(DEFAULT_TENANT, link, 7);
      // ...read through the real path and a trailing-slash spelling: same row.
      expect(s.get(DEFAULT_TENANT, real).maxParallelWorkers).toBe(7);
      expect(s.get(DEFAULT_TENANT, `${real}/`).maxParallelWorkers).toBe(7);
      // Only one project row exists despite three spellings.
      expect(s.list(DEFAULT_TENANT)).toHaveLength(1);
      expect(s.list(DEFAULT_TENANT)[0]?.projectPath).toBe(real);
    } finally {
      unlinkSync(link); // remove the symlink itself, not its target
      rmSync(real, { recursive: true, force: true });
    }
  });
});
