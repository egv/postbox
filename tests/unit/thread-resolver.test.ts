import { describe, it, expect } from 'vitest';
import { BbCliThreadResolver, FakeThreadResolver } from '../../src/services/thread-resolver';
import { parseRepoRoots } from '../../src/services/spawner';
import { PostboxError } from '../../src/domain/errors';

describe('ThreadResolver threadId validation (CLI option-injection)', () => {
  it('rejects a flag-like or malformed threadId before shelling bb', async () => {
    // A bbBin that would fail loudly if ever spawned — validation must reject
    // first, so the process is never launched.
    const resolver = new BbCliThreadResolver('/nonexistent/bb-should-never-run');
    await expect(resolver.resolve('--new-environment')).rejects.toThrowError(PostboxError);
    await expect(resolver.resolve('a b')).rejects.toThrowError(PostboxError);
    await expect(resolver.resolve('-rf')).rejects.toThrowError(PostboxError);
    await expect(resolver.resolve('thr_$(whoami)')).rejects.toThrowError(PostboxError);
  });

  it('accepts a well-formed thread id (FakeThreadResolver stands in for bb)', async () => {
    const resolver = new FakeThreadResolver({ thr_abc123: '/tmp/repo' });
    await expect(resolver.resolve('thr_abc123')).resolves.toEqual({ repoPath: '/tmp/repo' });
  });
});

describe('ThreadResolver path confinement (allowlist + absolute)', () => {
  it('confines the resolved repo path to the configured roots', async () => {
    const roots = parseRepoRoots('/srv/repos:/work');
    const resolver = new FakeThreadResolver(
      {
        thr_in: '/srv/repos/a',
        thr_out: '/etc/passwd',
        thr_prefix: '/srv/reposX/a',
      },
      roots,
    );
    await expect(resolver.resolve('thr_in')).resolves.toEqual({ repoPath: '/srv/repos/a' });
    // Outside the roots and a prefix-boundary near-match must both be rejected.
    await expect(resolver.resolve('thr_out')).rejects.toThrowError(PostboxError);
    await expect(resolver.resolve('thr_prefix')).rejects.toThrowError(PostboxError);
  });

  it('requires an absolute resolved path', async () => {
    const resolver = new FakeThreadResolver({ thr_rel: 'relative/path' });
    await expect(resolver.resolve('thr_rel')).rejects.toThrowError(PostboxError);
  });

  it('fails closed when an allowlist is required but none is configured', async () => {
    const resolver = new FakeThreadResolver({ thr_x: '/tmp/repo' }, [], true);
    await expect(resolver.resolve('thr_x')).rejects.toThrowError(PostboxError);
  });

  it('rejects an unknown thread', async () => {
    const resolver = new FakeThreadResolver({ thr_known: '/tmp/repo' });
    await expect(resolver.resolve('thr_missing')).rejects.toThrowError(PostboxError);
  });
});
