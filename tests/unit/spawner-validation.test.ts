import { describe, it, expect } from 'vitest';
import {
  canonicalizeRepoPath,
  parseRepoRoots,
  safeModel,
  safeRef,
  safeToken,
} from '../../src/services/spawner';
import { PostboxError } from '../../src/domain/errors';

describe('spawner input validation (CLI option-injection + path allowlist)', () => {
  it('rejects flag-like and malformed refs/tokens', () => {
    expect(safeRef('main', 'baseBranch')).toBe('main');
    expect(safeRef('release/1.2', 'baseBranch')).toBe('release/1.2');
    expect(() => safeRef('--new-environment', 'baseBranch')).toThrowError(PostboxError);
    expect(() => safeRef('a b', 'baseBranch')).toThrowError(PostboxError);
    expect(safeToken('anthropic/claude', 'model')).toBe('anthropic/claude');
    expect(() => safeToken('-rf', 'model')).toThrowError(PostboxError);
  });

  it('safeModel allows bracketed model ids but still rejects flags/whitespace', () => {
    // bb's context-window model ids carry brackets (safeToken rejects these).
    expect(safeModel('claude-fable-5[1m]', 'model')).toBe('claude-fable-5[1m]');
    expect(safeModel('opus[1m]', 'model')).toBe('opus[1m]');
    expect(safeModel('sonnet', 'model')).toBe('sonnet');
    expect(() => safeModel('-rf', 'model')).toThrowError(PostboxError);
    expect(() => safeModel('a b', 'model')).toThrowError(PostboxError);
    expect(() => safeModel('m;rm -rf', 'model')).toThrowError(PostboxError);
  });

  it('requires absolute paths and rejects null bytes', () => {
    expect(() => canonicalizeRepoPath('relative/path')).toThrowError(PostboxError);
    expect(() => canonicalizeRepoPath('/a/\0/b')).toThrowError(PostboxError);
    expect(canonicalizeRepoPath('/tmp/repo')).toBe('/tmp/repo');
  });

  it('enforces a configured base-directory allowlist', () => {
    const roots = parseRepoRoots('/srv/repos:/work');
    expect(canonicalizeRepoPath('/srv/repos/a', roots)).toBe('/srv/repos/a');
    expect(() => canonicalizeRepoPath('/etc/passwd', roots)).toThrowError(PostboxError);
    // Prefix-boundary: /srv/reposX must not pass as inside /srv/repos.
    expect(() => canonicalizeRepoPath('/srv/reposX/a', roots)).toThrowError(PostboxError);
  });

  it('fails closed when an allowlist is required but none is configured', () => {
    expect(() => canonicalizeRepoPath('/tmp/repo', [], true)).toThrowError(PostboxError);
    // Not required → permitted (local mode, operator-trusted).
    expect(canonicalizeRepoPath('/tmp/repo', [], false)).toBe('/tmp/repo');
  });
});
