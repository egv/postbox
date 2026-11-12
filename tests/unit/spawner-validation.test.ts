import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const calls = vi.hoisted(() => [] as string[][]);
vi.mock('node:child_process', () => ({
  spawn: (_bin: string, args: string[]) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('{"id":"thread"}'));
      child.emit('close', 0);
    });
    return child;
  },
}));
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

it('passes hidden native visibility for all role keys', async () => {
  const { BbCliSpawner } = await import('../../src/services/spawner');
  const spawner = new BbCliSpawner('fake');
  calls.length = 0;
  for (const role of ['planner', 'worker', 'reviewer', 'custom']) {
    await spawner.spawn({
      crewRunId: 'run',
      tenantId: 'tenant',
      role,
      memberActorId: 'member',
      brief: 'brief',
      workingContext: { repoPath: '/tmp', isolation: 'shared' },
      promptTemplate: 'prompt',
    });
  }
  expect(calls).toHaveLength(4);
  for (const args of calls)
    expect(args.slice(args.indexOf('--visibility'), args.indexOf('--visibility') + 2)).toEqual([
      '--visibility',
      'hidden',
    ]);
});

it('wakes a hidden member by its native thread id', async () => {
  const { BbCliWaker } = await import('../../src/services/waker');
  calls.length = 0;
  await new BbCliWaker('fake').wake('hidden_member', 'work available');
  expect(calls[0]).toEqual([
    'thread',
    'tell',
    '--mode',
    'auto',
    '--message-file',
    '-',
    '--',
    'hidden_member',
  ]);
});
