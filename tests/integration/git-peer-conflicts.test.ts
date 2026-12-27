import * as childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probePeerConflicts, runGit } from '../../src/adapters/git-guards';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]) {
  return (await runGit(cwd, args)).stdout.trim();
}

const original = 'first\n2\n3\n4\n5\n6\n7\n8\n9\nlast\n';
const localContent = original.replace('first', 'local');
const peerContent = original.replace('first', 'peer');
const remoteRef = (name: string) => `refs/remotes/origin/postbox/run-${name}`;

async function fixture(paths = ['shared.txt']) {
  const root = await mkdtemp(join(tmpdir(), 'postbox-peer-conflicts-'));
  roots.push(root);
  const seed = join(root, 'seed');
  const repository = join(root, 'repository.git');
  const local = join(root, 'local');
  const peer = join(root, 'peer');
  await mkdir(seed);
  await git(seed, 'init', '-b', 'main');
  for (const path of paths) await writeFile(join(seed, path), original);
  await writeFile(join(seed, 'stable.txt'), 'stable\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'Initial fixture');
  await git(root, 'clone', '--bare', seed, repository);
  const baseSha = await git(repository, 'rev-parse', 'HEAD');
  await git(repository, 'worktree', 'add', '-b', 'postbox/run-local', local, baseSha);
  await git(repository, 'worktree', 'add', '--detach', peer, baseSha);
  for (const path of paths) await writeFile(join(local, path), localContent);
  await git(local, 'add', '.');
  await git(local, 'commit', '-m', 'Local edits');
  const localSha = await git(local, 'rev-parse', 'HEAD');

  async function commitPeer(name: string, changes: Record<string, string>, published = true) {
    await git(peer, 'checkout', '-b', `postbox/run-${name}`, baseSha);
    for (const [path, content] of Object.entries(changes))
      await writeFile(join(peer, path), content);
    await git(peer, 'add', '.');
    await git(peer, 'commit', '-m', `Peer ${name}`);
    const sha = await git(peer, 'rev-parse', 'HEAD');
    // Model an already-fetched tip without any network operation.
    if (published) await git(repository, 'update-ref', remoteRef(name), sha);
    return sha;
  }

  return { root, repository, local, peer, localSha, commitPeer };
}

async function filesUnder(directory: string, excluded: string[] = []) {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (excluded.includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [nested, content] of Object.entries(await filesUnder(path)))
        files[`${entry.name}/${nested}`] = content;
    } else files[entry.name] = (await readFile(path)).toString('base64');
  }
  return files;
}

async function repositoryState(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    head: await git(f.repository, 'rev-parse', 'HEAD'),
    refs: await git(f.repository, 'show-ref', '--head'),
    registrations: (await runGit(f.repository, ['worktree', 'list', '--porcelain', '-z'])).stdout,
    // This includes HEAD, refs, reflogs, all indexes and linked-worktree metadata.
    // merge-tree is allowed to add objects, but nothing else may change.
    metadata: await filesUnder(f.repository, ['objects']),
    worktrees: await Promise.all(
      [f.local, f.peer].map(async (worktree) => ({
        head: await git(worktree, 'rev-parse', 'HEAD'),
        index: await readFile(await git(worktree, 'rev-parse', '--git-path', 'index')),
        files: await filesUnder(worktree),
      })),
    ),
  };
}

async function preservingState(
  f: Awaited<ReturnType<typeof fixture>>,
  action: () => Promise<unknown>,
) {
  for (const worktree of [f.local, f.peer]) {
    await writeFile(join(worktree, 'stable.txt'), 'staged\n');
    await git(worktree, 'add', 'stable.txt');
    await writeFile(join(worktree, 'stable.txt'), 'unstaged\n');
    await writeFile(join(worktree, 'untracked.txt'), 'untracked\0bytes\n');
  }
  const before = await repositoryState(f);
  try {
    await action();
  } finally {
    expect(await repositoryState(f)).toEqual(before);
  }
}

describe('probePeerConflicts in a real bare repository', () => {
  it('reports the resolved peer SHA and exact paths for same-line conflicts', async () => {
    const f = await fixture();
    const sha = await f.commitPeer('conflict', { 'shared.txt': peerContent });
    expect(await git(f.repository, 'rev-parse', '--is-bare-repository')).toBe('true');
    await preservingState(f, async () => {
      expect(
        await probePeerConflicts(f.repository, f.localSha, [
          { runId: 'conflict', ref: remoteRef('conflict') },
        ]),
      ).toEqual([{ runId: 'conflict', sha, conflictingPaths: ['shared.txt'] }]);
    });
  });

  it('does not report independent edits in the same file or different files', async () => {
    const f = await fixture();
    await f.commitPeer('clean', {
      'shared.txt': original.replace('last', 'peer last'),
      'peer-only.txt': 'independent file\n',
    });
    await preservingState(f, async () => {
      expect(
        await probePeerConflicts(f.repository, f.localSha, [
          { runId: 'clean', ref: remoteRef('clean') },
          { runId: 'self', ref: 'refs/heads/postbox/run-local' },
        ]),
      ).toEqual([]);
    });
  });

  it('returns each conflicting peer while skipping clean and absent peers', async () => {
    const f = await fixture();
    const first = await f.commitPeer('first', { 'shared.txt': peerContent });
    await f.commitPeer('clean', { 'peer-only.txt': 'independent file\n' });
    const second = await f.commitPeer('second', {
      'shared.txt': original.replace('first', 'second peer'),
    });
    await preservingState(f, async () => {
      expect(
        await probePeerConflicts(f.repository, f.localSha, [
          { runId: 'absent', ref: remoteRef('absent') },
          { runId: 'second', ref: remoteRef('second') },
          { runId: 'clean', ref: remoteRef('clean') },
          { runId: 'first', ref: remoteRef('first') },
        ]),
      ).toEqual([
        { runId: 'second', sha: second, conflictingPaths: ['shared.txt'] },
        { runId: 'first', sha: first, conflictingPaths: ['shared.txt'] },
      ]);
    });
  });

  it('skips an unpushed peer without fetching or falling back to its local branch', async () => {
    const f = await fixture();
    const sha = await f.commitPeer('unpushed', { 'shared.txt': peerContent }, false);
    await preservingState(f, async () => {
      const execute = vi.mocked(childProcess.execFile);
      execute.mockClear();
      expect(
        await probePeerConflicts(f.repository, f.localSha, [
          { runId: 'unpushed', ref: remoteRef('unpushed') },
        ]),
      ).toEqual([]);
      expect(await probePeerConflicts(f.repository, f.localSha, [])).toEqual([]);
      expect(execute.mock.calls.some((call) => (call[1] as string[]).includes('fetch'))).toBe(
        false,
      );
      expect(
        await probePeerConflicts(f.repository, f.localSha, [
          { runId: 'unpushed', ref: 'refs/heads/postbox/run-unpushed' },
        ]),
      ).toEqual([{ runId: 'unpushed', sha, conflictingPaths: ['shared.txt'] }]);
    });
  });

  it('preserves NUL-delimited filenames instead of trimming, splitting or unquoting them', async () => {
    const paths = [
      ' leading space.txt',
      'trailing space.txt ',
      'tab\tname.txt',
      'line\nbreak.txt',
      'quote"backslash\\name.txt',
      'ümlaut.txt',
    ];
    const f = await fixture(paths);
    const sha = await f.commitPeer(
      'paths',
      Object.fromEntries(paths.map((path) => [path, peerContent])),
    );
    await preservingState(f, async () => {
      const conflicts = await probePeerConflicts(f.repository, f.localSha, [
        { runId: 'paths', ref: remoteRef('paths') },
      ]);
      expect(conflicts).toEqual([
        { runId: 'paths', sha, conflictingPaths: expect.arrayContaining(paths) },
      ]);
      expect(conflicts[0]!.conflictingPaths).toHaveLength(paths.length);
    });
  });

  it('propagates real Git execution failures instead of reporting conflicts or missing peers', async () => {
    const f = await fixture();
    await f.commitPeer('conflict', { 'shared.txt': peerContent });
    const tree = await git(f.repository, 'rev-parse', 'HEAD^{tree}');
    const unrelated = await git(f.repository, 'commit-tree', tree, '-m', 'Unrelated root');
    await git(f.repository, 'update-ref', remoteRef('unrelated'), unrelated);
    await preservingState(f, async () => {
      await expect(
        probePeerConflicts(f.repository, f.localSha, [
          { runId: 'unrelated', ref: remoteRef('unrelated') },
        ]),
      ).rejects.toThrow('git merge-tree failed');
      await expect(
        probePeerConflicts(f.root, f.localSha, [{ runId: 'conflict', ref: remoteRef('conflict') }]),
      ).rejects.toThrow('git rev-parse failed');
      await expect(
        probePeerConflicts(f.repository, 'f'.repeat(40), [
          { runId: 'conflict', ref: remoteRef('conflict') },
        ]),
      ).rejects.toThrow('git rev-parse failed');
    });
  });

  it.each([
    ['truncated output', 'a'.repeat(40), 1, 'Git merge-tree returned incomplete output'],
    ['invalid tree', 'invalid\0', 1, 'Git merge-tree did not return a tree SHA'],
    [
      'missing conflict separator',
      'a'.repeat(40) + '\0shared.txt\0',
      1,
      'Git merge-tree did not return conflict records',
    ],
    [
      'unexpected clean records',
      'a'.repeat(40) + '\0shared.txt\0\0',
      0,
      'Git merge-tree returned unexpected clean records',
    ],
    ['command failure', '', 128, 'git merge-tree failed (128)'],
  ] as const)(
    'rejects %s instead of returning a conflict',
    async (_name, stdout, code, message) => {
      const f = await fixture();
      await f.commitPeer('conflict', { 'shared.txt': peerContent });
      const actual = await vi.importActual<typeof childProcess>('node:child_process');
      await preservingState(f, async () => {
        vi.spyOn(childProcess, 'execFile').mockImplementation(((...args: unknown[]) => {
          if (!(args[1] as string[]).includes('merge-tree'))
            return Reflect.apply(actual.execFile, actual, args);
          const callback = args.at(-1) as (error: Error | null, stdout: Buffer) => void;
          queueMicrotask(() => {
            callback(
              code ? Object.assign(new Error('Merge failed'), { code }) : null,
              Buffer.from(stdout),
            );
          });
          return { stdin: new PassThrough() };
        }) as unknown as typeof childProcess.execFile);
        await expect(
          probePeerConflicts(f.repository, f.localSha, [
            { runId: 'conflict', ref: remoteRef('conflict') },
          ]),
        ).rejects.toThrow(message);
      });
    },
  );
});
