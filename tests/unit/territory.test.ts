import { describe, expect, it } from 'vitest';
import { normalizeTerritory, territoryOverlap } from '../../src/domain/territory';

describe('territory prefixes', () => {
  it('normalizes lexically and deduplicates in input order', () => {
    expect(normalizeTerritory(['./src//auth/', 'src/auth', 'src/./Auth/file.ts'])).toEqual([
      'src/auth',
      'src/Auth/file.ts',
    ]);
    expect(normalizeTerritory(undefined)).toEqual([]);
  });

  it.each([
    '',
    '.',
    '///',
    '/src',
    'C:/src',
    'C:src',
    '\\\\server\\share',
    'src\\file',
    'src/../file',
    '../src',
    'src/*',
    'src/?',
    'src/[abc]',
    'src/\0file',
  ])('rejects unsafe prefix %j', (entry) => {
    expect(() => normalizeTerritory([entry])).toThrow();
  });

  it('returns every overlapping entry pair on segment boundaries', () => {
    expect(
      territoryOverlap(['src/auth/', 'docs'], ['src/auth/login.ts', 'docs', 'src/authors']),
    ).toEqual([
      { left: 'src/auth', right: 'src/auth/login.ts' },
      { left: 'docs', right: 'docs' },
    ]);
    expect(territoryOverlap(['src/auth/login.ts'], ['src/auth'])).toEqual([
      { left: 'src/auth/login.ts', right: 'src/auth' },
    ]);
    expect(territoryOverlap(['src/auth'], ['src/authors', 'src/billing'])).toEqual([]);
    expect(territoryOverlap(undefined, ['src'])).toEqual([]);
  });
});
