import * as childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const unusualPaths = ['odd space\tline\n"ü.txt', '--leading-dash.txt', 'trailing newline\n'];
const original = Array.from({ length: 12 }, (_, line) => `original line ${line}\n`).join('');
const localContent = original.replace('original line 0', 'local line 0');
const peerContent = original.replace('original line 0', 'peer line 0');
const baseFiles = Object.fromEntries(
  ['shared.txt', 'second.txt', 'stable.txt', ...unusualPaths].map((path) => [path, original]),
);

async function commit(repository: string, files: Record<string, string>, parent?: string) {
  const entries: string[] = [];
  for (const [path, content] of Object.entries(files)) {
    const blob = (
      await runGit(repository, ['hash-object', '-w', '--stdin'], { input: content })
    ).stdout.trim();
    entries.push(`100644 blob ${blob}\t${path}\0`);
  }
  const tree = (
    await runGit(repository, ['mktree', '-z'], { input: entries.join('') })
  ).stdout.trim();
  return git(repository, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Fixture');
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'postbox-peer-conflicts-'));
  roots.push(root);
  const repository = join(root, 'bare.git');
  await mkdir(repository);
  await git(repository, 'init', '--bare', '-b', 'main');
  const baseSha = await commit(repository, baseFiles);
  const localSha = await commit(
    repository,
    {
      ...baseFiles,
      ...Object.fromEntries(
        ['shared.txt', 'second.txt', ...unusualPaths].map((path) => [path, localContent]),
      ),
    },
    baseSha,
  );
  await git(repository, 'update-ref', 'refs/heads/main', baseSha);
  await git(repository, 'update-ref', 'refs/heads/postbox/run-local', localSha);

  // An existing dirty worktree makes accidental checkout/index mutations observable.
  const working = join(root, 'active-worktree');
  await git(repository, 'worktree', 'add', working, 'main');
  await writeFile(join(working, 'stable.txt'), 'staged content\n');
  await git(working, 'add', '--', 'stable.txt');
  await writeFile(join(working, 'stable.txt'), 'unstaged content\n');
  await writeFile(join(working, unusualPaths[0]!), 'dirty conflict file\n');
  await writeFile(join(working, 'untracked\tfile\n'), 'untracked content\n');

  async function peer(runId: string, changes: Record<string, string>) {
    const sha = await commit(repository, { ...baseFiles, ...changes }, baseSha);
    const ref = `refs/remotes/origin/postbox/run-${runId}`;
    await git(repository, 'update-ref', ref, sha);
    return { runId, ref };
  }
  return { root, repository, working, baseSha, localSha, peer };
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

async function state(f: Awaited<ReturnType<typeof fixture>>) {
  const index = await git(f.working, 'rev-parse', '--git-path', 'index');
  return {
    inventory: (await runGit(f.repository, ['worktree', 'list', '--porcelain', '-z'])).stdout,
    branchTips: await git(f.repository, 'show-ref', '--head'),
    index: await readFile(index),
    // Merge objects are the only permitted writes, including for a conflicted merge.
    metadata: await filesUnder(f.repository, ['objects']),
    workingFiles: await filesUnder(f.working),
    status: (await runGit(f.working, ['status', '--porcelain=v1', '-z'])).stdout,
    rootEntries: await readdir(f.root),
  };
}

describe('probePeerConflicts', () => {
  it('finds same-line conflicts in a bare repository without changing repository state', async () => {
    const f = await fixture();
    const peer = await f.peer('conflict', { 'shared.txt': peerContent });
    const peerSha = await git(f.repository, 'rev-parse', peer.ref);
    const before = await state(f);
    const execute = vi.spyOn(childProcess, 'execFile').mockClear();

    expect(await probePeerConflicts(f.repository, f.localSha, [peer])).toEqual([
      { peerRunId: 'conflict', paths: ['shared.txt'] },
    ]);
    // Both merge operands must be immutable, even when the supplied peer ref can move.
    const merges = execute.mock.calls
      .map((call) => call[1] as string[])
      .filter((args) => args.includes('merge-tree'));
    expect(merges).toHaveLength(1);
    expect(merges[0]!.slice(-2)).toEqual([f.localSha, peerSha]);
    expect(await state(f)).toEqual(before);
  });

  it('omits clean peers, including nonoverlapping edits to the same file', async () => {
    const f = await fixture();
    const clean = await f.peer('clean', {
      'shared.txt': original.replace('original line 11', 'peer line 11'),
    });
    const unchanged = { runId: 'unchanged', ref: 'refs/heads/main' };
    const identical = { runId: 'identical', ref: 'refs/heads/postbox/run-local' };
    const before = await state(f);

    expect(
      await probePeerConflicts(f.repository, f.localSha, [clean, unchanged, identical]),
    ).toEqual([]);
    expect(await state(f)).toEqual(before);
  });

  it('groups exact paths by peer run and keeps clean and missing peers out of the results', async () => {
    const f = await fixture();
    const first = await f.peer('first', { 'shared.txt': peerContent });
    const clean = await f.peer('clean', { 'new.txt': 'peer addition\n' });
    const second = await f.peer('second', {
      'shared.txt': peerContent,
      'second.txt': peerContent,
      ...Object.fromEntries(unusualPaths.map((path) => [path, peerContent])),
    });
    const missing = { runId: 'missing', ref: 'refs/remotes/origin/postbox/run-missing' };
    const before = await state(f);

    expect(
      await probePeerConflicts(f.repository, f.localSha, [first, clean, missing, second]),
    ).toEqual([
      { peerRunId: 'first', paths: ['shared.txt'] },
      { peerRunId: 'second', paths: ['shared.txt', 'second.txt', ...unusualPaths].sort() },
    ]);
    expect(await state(f)).toEqual(before);
  });

  it('skips missing or unpushed refs without falling back to a local branch or fetching', async () => {
    const f = await fixture();
    const unpushedSha = await commit(
      f.repository,
      { ...baseFiles, 'shared.txt': peerContent },
      f.baseSha,
    );
    await git(f.repository, 'update-ref', 'refs/heads/postbox/run-unpushed', unpushedSha);
    const before = await state(f);

    expect(await probePeerConflicts(f.repository, f.localSha, [])).toEqual([]);
    expect(
      await probePeerConflicts(f.repository, f.localSha, [
        { runId: 'missing', ref: 'refs/remotes/origin/postbox/run-missing' },
        { runId: 'unpushed', ref: 'refs/remotes/origin/postbox/run-unpushed' },
      ]),
    ).toEqual([]);
    expect(await state(f)).toEqual(before);
  });

  it('rejects operational Git failures instead of returning conflicts or skipping the peer', async () => {
    const f = await fixture();
    const conflict = await f.peer('conflict', { 'shared.txt': peerContent });
    const unrelated = await commit(f.repository, { 'unrelated.txt': 'unrelated root\n' });
    const ref = 'refs/remotes/origin/postbox/run-unrelated';
    await git(f.repository, 'update-ref', ref, unrelated);
    const before = await state(f);

    for (const local of ['HEAD', '--help', 'invalid']) {
      await expect(probePeerConflicts(f.repository, local, [conflict])).rejects.toThrow(
        'Invalid Git commit SHA',
      );
    }
    await expect(probePeerConflicts(f.root, f.localSha, [conflict])).rejects.toThrow(
      'git rev-parse failed',
    );
    await expect(probePeerConflicts(f.repository, 'f'.repeat(40), [conflict])).rejects.toThrow(
      'git rev-parse failed',
    );
    await expect(
      probePeerConflicts(f.repository, f.localSha, [conflict, { runId: 'unrelated', ref }]),
    ).rejects.toThrow('git merge-tree failed');
    expect(await state(f)).toEqual(before);
  });
});
