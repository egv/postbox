import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const packRoot = join(repoRoot, 'verification-packs');
const sourceExtensions = new Set(['.ts', '.tsx', '.mjs']);
const pluginExclusions = new Set(['node_modules', 'vendor', 'tests', 'dist']);
const expectedExports = {
  './specguard': './specguard/index.ts',
  './android': './android/index.ts',
  './browser': './browser/index.ts',
  './go': './go/index.ts',
};

function collectSources(directory: string, excludedDirectories: ReadonlySet<string>): string[] {
  const sources: string[] = [];
  // Let filesystem errors fail the test instead of silently skipping a root or subtree.
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      if (!excludedDirectories.has(name)) {
        sources.push(...collectSources(path, excludedDirectories));
      }
    } else if (stats.isFile() && sourceExtensions.has(extname(name))) {
      sources.push(path);
    }
  }
  return sources;
}

describe('core and verification pack boundary', () => {
  it.each([
    { root: 'src', excludedDirectories: new Set<string>() },
    { root: 'bb-plugin-postbox', excludedDirectories: pluginExclusions },
  ])('$root does not reference verification packs', ({ root, excludedDirectories }) => {
    const sources = collectSources(join(repoRoot, root), excludedDirectories);
    expect(sources.length, `${root} must contain source files`).toBeGreaterThan(0);

    const violations = sources
      .filter((path) => /(?:@postbox\/)?verification-packs/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repoRoot, path));
    expect(violations, `${root} must not reference verification packs`).toEqual([]);
  });

  it('declares a private ESM package with explicit, existing pack entry points', () => {
    const manifest = JSON.parse(readFileSync(join(packRoot, 'package.json'), 'utf8')) as {
      name: string;
      private: boolean;
      type: string;
      exports: Record<string, string>;
    };
    expect(manifest.name).toBe('@postbox/verification-packs');
    expect(manifest.private).toBe(true);
    expect(manifest.type).toBe('module');
    expect(manifest.exports).toEqual(expectedExports);

    for (const [subpath, target] of Object.entries(manifest.exports)) {
      expect(statSync(join(packRoot, target)).isFile(), `${subpath} must export a file`).toBe(true);
    }
  });

  it('has a standalone TypeScript configuration covering every pack', () => {
    const config = JSON.parse(readFileSync(join(packRoot, 'tsconfig.json'), 'utf8')) as {
      extends: string;
      include: string[];
    };
    expect(config.extends).toBe('../tsconfig.json');
    expect(config.include).toEqual(['./**/*.ts']);
  });
});
